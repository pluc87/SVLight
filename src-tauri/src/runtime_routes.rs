use super::{
    Desktop, Result, WindowState,
    acp::{Acp, Agent},
    codex::{self, Codex},
    detail,
    editor_action::{EditorAction, EditorRun},
    process_job::CommandJobs,
    profile::Profile,
    required,
    terminal::{self, Terminal},
    workspace::Workspace,
};
use serde_json::Value;
use std::sync::{Arc, Mutex, MutexGuard, atomic::Ordering};
use tauri::WebviewWindow;

pub(super) struct RuntimeRequest<'a> {
    pub window: WebviewWindow,
    pub route: &'a str,
    pub body: &'a Value,
    pub workspace: Workspace,
    pub profile: Profile,
    pub window_state: &'a Arc<Mutex<WindowState>>,
}

impl Desktop {
    fn agent_slot(&self, state: &mut WindowState) -> Result<crate::agent_slots::AgentSlot> {
        state
            .agent_reservation
            .take()
            .map_or_else(|| state.agent_slots.reserve(), Ok)
    }

    fn same_runtime(
        &self,
        state: &WindowState,
        jobs: &Arc<CommandJobs>,
        workspace: &Workspace,
    ) -> bool {
        !state.closed && Arc::ptr_eq(jobs, &state.git_jobs) && workspace.trusted(&self.data)
    }

    pub(super) fn runtime_request(
        &self,
        request: RuntimeRequest<'_>,
        mut state: MutexGuard<'_, WindowState>,
    ) -> Result<Value> {
        let RuntimeRequest {
            window,
            route,
            body,
            workspace,
            profile,
            window_state,
        } = request;
        if let Some((name, action)) = route.split_once('/')
            && let Some(agent) = match name {
                "vibe" => Some(Agent::Vibe),
                "opencode" => Some(Agent::OpenCode),
                "claude" => Some(Agent::Claude),
                "zcode" => Some(Agent::ZCode),
                _ => None,
            }
        {
            return match action {
                "start" => {
                    let _guard = crate::cli_upgrade::gate(name)?
                        .try_read()
                        .map_err(|_| "Attends la fin de la mise à jour de cette CLI.")?;
                    if state.terminals.values().any(|(kind, terminal)| {
                        kind == name && terminal.alive.load(Ordering::Acquire)
                    }) {
                        return Err(
                            "Arrête le terminal de cet agent avant d’ouvrir sa conversation."
                                .into(),
                        );
                    }
                    if let Some(client) = state
                        .acp
                        .get(name)
                        .filter(|client| client.alive.load(Ordering::Acquire))
                    {
                        client.require_ready()?;
                        return Ok(serde_json::json!({ "connection": client.connection,
                            "images":client.prompt_images.load(Ordering::Acquire) }));
                    }
                    let slot = self.agent_slot(&mut state)?;
                    let jobs = state.git_jobs.clone();
                    drop(state);
                    let connection = required(body, "connection")?.to_owned();
                    let launch = crate::acp::Launch::prepare(
                        agent,
                        &window,
                        &workspace,
                        &self.data,
                        &jobs,
                        body["language"] == "en",
                    )?;
                    if !self.same_runtime(&window_state.lock().unwrap(), &jobs, &workspace) {
                        return Err("La fenêtre ou le dossier a changé.".into());
                    }
                    let client = Acp::start(
                        launch,
                        window,
                        &workspace,
                        &profile,
                        self.active_acp_sessions.clone(),
                        Some(connection),
                        slot,
                    )?;
                    let mut state = window_state.lock().unwrap();
                    if !self.same_runtime(&state, &jobs, &workspace)
                        || state
                            .acp
                            .get(name)
                            .is_some_and(|other| other.alive.load(Ordering::Acquire))
                        || state.terminals.values().any(|(kind, terminal)| {
                            kind == name && terminal.alive.load(Ordering::Acquire)
                        })
                    {
                        drop(state);
                        client.close();
                        return Err("L’agent ou le dossier a changé pendant le démarrage.".into());
                    }
                    state.acp.insert(agent.key(), client.clone());
                    drop(state);
                    client.initialize()?;
                    Ok(serde_json::json!({ "connection": client.connection,
                        "images":client.prompt_images.load(Ordering::Acquire) }))
                }
                "stop" => {
                    if let Some(client) = state.acp.remove(name) {
                        client.close();
                    }
                    Ok(Value::Null)
                }
                _ => {
                    let client = state
                        .acp
                        .get(name)
                        .cloned()
                        .ok_or("Démarre l’agent dans cette fenêtre.")?;
                    drop(state);
                    client.require_ready()?;
                    client.request(&workspace, action, body)
                }
            };
        }
        match route {
            "editor/models" => {
                let tool = body["agent"].as_str().unwrap_or("codex");
                if tool != "codex" {
                    return if matches!(tool, "claude" | "vibe" | "opencode") {
                        Ok(serde_json::json!([]))
                    } else {
                        Err("Agent inconnu.".into())
                    };
                }
                let existing = state
                    .codex
                    .clone()
                    .filter(|client| client.alive.load(Ordering::Acquire));
                drop(state);
                if let Some(client) = existing {
                    client.require_ready()?;
                    return client.models();
                }
                Ok(serde_json::json!([]))
            }
            "profile/login" => {
                let agent = required(body, "agent")?;
                if agent == "zcode" {
                    if state.zcode_login {
                        return Err("Une connexion Z.ai est déjà en cours.".into());
                    }
                    if state.cli_running(agent) {
                        return Err(
                            "Arrête ZCode dans cette fenêtre avant de reconnecter le compte."
                                .into(),
                        );
                    }
                    state.zcode_login = true;
                    let jobs = state.git_jobs.clone();
                    drop(state);
                    let result = profile.zcode_login(&workspace.root, &self.data, &jobs, || {
                        crate::emit(&window, serde_json::json!({"type":"zcode-login-browser"}));
                    });
                    let mut state = window_state.lock().unwrap();
                    if Arc::ptr_eq(&jobs, &state.git_jobs) {
                        state.zcode_login = false;
                    }
                    return result.map(|()| Value::Null);
                }
                if (agent == "codex"
                    && state
                        .codex
                        .as_ref()
                        .is_some_and(|client| client.alive.load(Ordering::Acquire)))
                    || state
                        .acp
                        .get(agent)
                        .is_some_and(|client| client.alive.load(Ordering::Acquire))
                {
                    return Err("Arrête cet agent avant de changer sa connexion.".into());
                }
                drop(state);
                profile.login(&self.data, agent)?;
                Ok(Value::Null)
            }
            "profile/identity" => match required(body, "agent")? {
                "codex" => {
                    let client = state
                        .codex
                        .clone()
                        .filter(|client| client.alive.load(Ordering::Acquire));
                    drop(state);
                    client.map_or(Ok(Value::Null), |client| {
                        client.require_ready()?;
                        client.account()
                    })
                }
                "claude" => {
                    drop(state);
                    profile.claude_account(&self.data)
                }
                "opencode" => {
                    drop(state);
                    profile.opencode_account(&self.data)
                }
                "vibe" => Ok(serde_json::json!({ "method": "Connexion gérée par Vibe" })),
                "zcode" => {
                    drop(state);
                    profile.zcode_account()
                }
                _ => Err("Agent inconnu.".into()),
            },
            "profile/version" => {
                let agent = required(body, "agent")?;
                let jobs = state.git_jobs.clone();
                drop(state);
                profile.version(&workspace.root, &self.data, &jobs, agent)
            }
            "profile/latest-version" => {
                let agent = required(body, "agent")?;
                let jobs = state.git_jobs.clone();
                drop(state);
                crate::cli_releases::latest(&workspace.root, &self.data, &jobs, agent)
                    .map(|release| serde_json::json!({ "version": release.version }))
            }
            "profile/upgrade" => {
                let agent = required(body, "agent")?;
                let jobs = state.git_jobs.clone();
                drop(state);
                let _guard = crate::cli_upgrade::gate(agent)?
                    .try_write()
                    .map_err(|_| "Cette CLI démarre ou se met déjà à jour.")?;
                let windows: Vec<_> = self.windows.lock().unwrap().values().cloned().collect();
                if windows
                    .iter()
                    .any(|window| window.lock().unwrap().cli_running(agent))
                {
                    return Err(
                        "Arrête cet agent et ses terminaux dans SVLight avant la mise à jour."
                            .into(),
                    );
                }
                crate::cli_upgrade::install(&profile, &workspace.root, &self.data, &jobs, agent)
            }
            "terminal/elevated" => {
                drop(state);
                terminal::elevated_shell(&workspace.root)?;
                Ok(Value::Null)
            }
            "editor/act" => {
                let id = body["requestId"].as_str().unwrap_or("default");
                if id.is_empty()
                    || id.len() > 64
                    || !id
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                {
                    return Err("Identifiant d’action invalide.".into());
                }
                if state.editor_actions.len() >= 2 || state.editor_actions.contains_key(id) {
                    return Err("Deux réponses maximum sont calculées en parallèle.".into());
                }
                let shared = body["agent"].as_str().unwrap_or("codex") == "codex";
                enum Run {
                    Shared(Arc<Codex>),
                    Isolated(EditorRun),
                }
                let (run, action) = if shared {
                    let client = state
                        .codex
                        .clone()
                        .ok_or("Démarre Codex pour utiliser les actions IA.")?;
                    client.require_ready()?;
                    (Run::Shared(client), Arc::new(EditorAction::shared()))
                } else {
                    let run = EditorRun::start(&workspace.root, &self.data, &profile, body)?;
                    let action = run.action.clone();
                    (Run::Isolated(run), action)
                };
                state.editor_actions.insert(id.to_owned(), action.clone());
                drop(state);
                let result = match run {
                    Run::Shared(client) => tempfile::tempdir_in(&self.data)
                        .map_err(detail)
                        .and_then(|scratch| client.editor_action(scratch.path(), body, &action)),
                    Run::Isolated(run) => run.result(),
                };
                let mut state = window_state.lock().unwrap();
                if state
                    .editor_actions
                    .get(id)
                    .is_some_and(|active| Arc::ptr_eq(active, &action))
                {
                    state.editor_actions.remove(id);
                }
                result
            }
            "editor/cancel" => {
                if let Some(action) = state
                    .editor_actions
                    .remove(body["requestId"].as_str().unwrap_or("default"))
                {
                    action.stop();
                }
                Ok(Value::Null)
            }
            "codex/start" => {
                let _guard = crate::cli_upgrade::gate("codex")?
                    .try_read()
                    .map_err(|_| "Attends la fin de la mise à jour de cette CLI.")?;
                let client = if let Some(client) = state
                    .codex
                    .as_ref()
                    .filter(|client| client.alive.load(Ordering::Acquire))
                {
                    client.require_ready()?;
                    let client = client.clone();
                    drop(state);
                    client
                } else {
                    let slot = self.agent_slot(&mut state)?;
                    let jobs = state.git_jobs.clone();
                    drop(state);
                    let client = Codex::start(
                        window,
                        &workspace,
                        &profile,
                        self.active_threads.clone(),
                        Some(required(body, "connection")?.to_owned()),
                        slot,
                    )?;
                    let mut state = window_state.lock().unwrap();
                    if !self.same_runtime(&state, &jobs, &workspace)
                        || state
                            .codex
                            .as_ref()
                            .is_some_and(|other| other.alive.load(Ordering::Acquire))
                    {
                        drop(state);
                        client.close();
                        return Err("Codex ou le dossier a changé pendant le démarrage.".into());
                    }
                    state.codex = Some(client.clone());
                    drop(state);
                    client.initialize()?;
                    client
                };
                Ok(serde_json::json!({
                    "saved": codex::saved_thread(&workspace),
                    "connection": client.connection,
                }))
            }
            "codex/stop" => {
                if let Some(codex) = state.codex.take() {
                    codex.close();
                }
                Ok(Value::Null)
            }
            "codex/worktrees" => {
                let jobs = state.git_jobs.clone();
                drop(state);
                if !workspace.git_enabled {
                    return Ok(serde_json::json!([]));
                }
                crate::agent_worktree::project_worktrees(&workspace.root, &jobs)
                    .map(|paths| serde_json::json!(paths))
            }
            "codex/prompt"
            | "codex/steer"
            | "codex/interrupt"
            | "codex/approve"
            | "codex/models"
            | "codex/sessions"
            | "codex/open"
            | "codex/history"
            | "codex/compact"
            | "codex/new"
            | "codex/prepare-thread"
            | "codex/usage" => {
                let codex = state
                    .codex
                    .clone()
                    .ok_or("Démarre Codex dans cette fenêtre.")?;
                let jobs = state.git_jobs.clone();
                drop(state);
                codex.require_ready()?;
                match route {
                    "codex/prompt" => codex.prompt(&workspace, body),
                    "codex/steer" => codex.steer(body),
                    "codex/interrupt" => codex.interrupt(),
                    "codex/models" => codex.models(),
                    "codex/sessions" => {
                        let mut workspace = workspace;
                        if let Some(path) = body["worktree"].as_str() {
                            workspace.root = crate::agent_worktree::project_worktree(
                                &workspace.root,
                                &jobs,
                                path,
                            )?;
                        }
                        codex.sessions(&workspace, body)
                    }
                    "codex/open" => codex.open_session(&workspace, body),
                    "codex/history" => codex.history(body),
                    "codex/compact" => codex.compact(),
                    "codex/usage" => codex.usage(),
                    "codex/new" => codex.new_thread(&workspace),
                    "codex/prepare-thread" => codex.prepare_thread(&workspace, body),
                    _ => codex.approve(body),
                }
            }
            "terminal/start" => {
                let id = required(body, "id")?.to_owned();
                let kind = required(body, "kind")?;
                let _guard = if kind == "shell" {
                    None
                } else {
                    Some(
                        crate::cli_upgrade::gate(kind)?
                            .try_read()
                            .map_err(|_| "Attends la fin de la mise à jour de cette CLI.")?,
                    )
                };
                if !matches!(kind, "shell" | "zcode") && !profile.id.is_empty() {
                    return Err("Utilise le panneau de conversation avec un profil isolé.".into());
                }
                if id.len() != 36 || !id.bytes().all(|ch| ch.is_ascii_hexdigit() || ch == b'-') {
                    return Err("Identifiant de terminal invalide.".into());
                }
                let jobs = state.git_jobs.clone();
                drop(state);
                let cwd = match body["cwd"].as_str() {
                    Some(name) if kind == "shell" => workspace.local_path(name)?,
                    Some(_) => {
                        return Err("Le dossier du terminal d’agent est fixé à la racine.".into());
                    }
                    None => workspace.root.clone(),
                };
                if !cwd.is_dir() {
                    return Err("Le chemin du terminal doit être un dossier.".into());
                }
                let mut program = Terminal::prepare(&workspace.root, &profile, body, &jobs)?;
                program.cwd(cwd);
                let mut state = window_state.lock().unwrap();
                if !self.same_runtime(&state, &jobs, &workspace) {
                    return Err(
                        "Le dossier ou le profil a changé pendant l’ouverture du terminal.".into(),
                    );
                }
                state
                    .terminals
                    .retain(|_, (_, terminal)| terminal.alive.load(Ordering::Acquire));
                if state
                    .acp
                    .get(kind)
                    .is_some_and(|agent| agent.alive.load(Ordering::Acquire))
                {
                    return Err(
                        "Arrête la conversation de cet agent avant de lancer son terminal.".into(),
                    );
                }
                if state.terminals.len() >= 12
                    || (kind != "shell" && state.terminals.values().any(|(live, _)| live == kind))
                    || state.terminals.contains_key(&id)
                {
                    return Err("Impossible d’ouvrir ce terminal.".into());
                }
                let weak = Arc::downgrade(window_state);
                let closed_id = id.clone();
                let terminal = Terminal::start(window, id.clone(), body, program, move || {
                    if let Some(window) = weak.upgrade() {
                        window.lock().unwrap().terminals.remove(&closed_id);
                    }
                })?;
                state
                    .terminals
                    .insert(id, (kind.into(), Arc::new(terminal)));
                Ok(Value::Null)
            }
            "terminal/close" => {
                if let Some((_, terminal)) = state.terminals.remove(required(body, "id")?) {
                    drop(state);
                    terminal.close();
                }
                Ok(Value::Null)
            }
            "terminal/input" | "terminal/resize" => {
                let terminal = state
                    .terminals
                    .get(required(body, "id")?)
                    .map(|(_, terminal)| terminal.clone());
                drop(state);
                if let Some(terminal) =
                    terminal.filter(|terminal| terminal.alive.load(Ordering::Acquire))
                {
                    if route == "terminal/input" {
                        terminal.input(required(body, "text")?)?;
                    } else {
                        terminal.resize(body)?;
                    }
                }
                Ok(Value::Null)
            }
            _ => Err("Action inconnue.".into()),
        }
    }
}
