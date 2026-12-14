#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod acp;
mod acp_reply;
mod agent_slots;
mod agent_worktree;
#[cfg(windows)]
mod app_updates;
mod claude_adapter;
mod cli_releases;
mod cli_upgrade;
mod codex;
mod conversation_checkpoint;
mod editor_action;
mod file_encoding;
mod file_watch;
mod git_conflicts;
mod git_review;
mod git_workflow;
mod image_preview;
mod ipc;
mod local_history;
mod lsp;
mod lsp_rename;
mod notebook;
mod platform;
mod process_job;
mod profile;
mod project_replace;
mod project_tasks;
mod runtime_routes;
mod skill_library;
mod terminal;
mod thread_exchange_store;
mod turn_review;
#[cfg(any(windows, test))]
mod update_coordinator;
mod workspace;

use acp::Acp;
use codex::Codex;
use editor_action::EditorAction;
use profile::Profile;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
use tauri::{
    AppHandle, Emitter, EventTarget, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use terminal::Terminal;
use workspace::Workspace;

type Result<T> = std::result::Result<T, String>;

#[derive(Default)]
struct WindowState {
    agent_slots: agent_slots::AgentSlots,
    checkpoint_id: String,
    migrate_checkpoint: bool,
    workspace: Option<Workspace>,
    initial_reference: Option<Value>,
    initial_agent: Option<String>,
    agent_reservation: Option<agent_slots::AgentSlot>,
    agent_tabs: HashMap<u64, AgentTab>,
    task_running: Option<(String, Arc<process_job::CommandJobs>)>,
    file_watch: Option<file_watch::FileWatch>,
    turn_reviews: Arc<Mutex<turn_review::TurnReviews>>,
    git_jobs: Arc<process_job::CommandJobs>,
    terminals: HashMap<String, (String, Arc<Terminal>)>,
    notebooks: HashMap<String, Arc<notebook::Notebook>>,
    language_servers: HashMap<String, Arc<lsp::LanguageServer>>,
    codex: Option<Arc<Codex>>,
    editor_actions: HashMap<String, Arc<EditorAction>>,
    profile: Profile,
    zcode_login: bool,
    acp: HashMap<&'static str, Arc<Acp>>,
    closed: bool,
}

struct AgentTab {
    agent: String,
    state: Arc<Mutex<WindowState>>,
}

impl WindowState {
    fn cli_running(&self, agent: &str) -> bool {
        (agent == "zcode" && self.zcode_login)
            || (agent == "codex"
                && self
                    .codex
                    .as_ref()
                    .is_some_and(|client| client.alive.load(Ordering::Acquire)))
            || self
                .acp
                .get(agent)
                .is_some_and(|client| client.alive.load(Ordering::Acquire))
            || self
                .terminals
                .values()
                .any(|(kind, process)| kind == agent && process.alive.load(Ordering::Acquire))
            || self
                .agent_tabs
                .values()
                .any(|tab| tab.agent == agent && tab.state.lock().unwrap().cli_running(agent))
    }

    fn stop(&mut self) {
        self.agent_reservation = None;
        self.zcode_login = false;
        for (_, tab) in self.agent_tabs.drain() {
            let mut state = tab.state.lock().unwrap();
            state.closed = true;
            state.stop();
        }
        std::mem::take(&mut self.git_jobs).stop();
        if let Some((_, task)) = self.task_running.take() {
            task.stop();
        }
        self.turn_reviews = Default::default();
        for (_, notebook) in self.notebooks.drain() {
            notebook.close();
        }
        for (_, server) in self.language_servers.drain() {
            server.close();
        }
        for (_, action) in self.editor_actions.drain() {
            action.stop();
        }
        for (_, (_, terminal)) in self.terminals.drain() {
            terminal.close();
        }
        if let Some(codex) = self.codex.take() {
            codex.close();
        }
        for (_, agent) in self.acp.drain() {
            agent.close();
        }
    }
}

struct Desktop {
    #[cfg(windows)]
    updates: Option<app_updates::Updates>,
    restore_projects: AtomicBool,
    restore_other_projects: bool,
    data: PathBuf,
    next_window: AtomicU64,
    next_checkpoint: AtomicU64,
    next_agent_tab: AtomicU64,
    agent_tab_scope: u128,
    windows: Mutex<HashMap<String, Arc<Mutex<WindowState>>>>,
    active_threads: Arc<Mutex<HashSet<String>>>,
    active_acp_sessions: Arc<Mutex<HashSet<String>>>,
    turn_activity: turn_review::TurnActivity,
    editor_writes: Mutex<()>,
    worktree_windows: Mutex<()>,
    checkpoint_windows: Mutex<()>,
}

enum ConversationWindow {
    Fresh,
    Restore(Option<String>),
}

impl Desktop {
    fn workspace_info(&self, workspace: &Workspace) -> Value {
        let mut info = workspace.info();
        info["trusted"] = Value::Bool(workspace.trusted(&self.data));
        #[cfg(windows)]
        {
            info["updateChannel"] = Value::Bool(self.updates.is_some());
        }
        info
    }

    fn change_trust(
        &self,
        window: &WebviewWindow,
        workspace: &Workspace,
        trusted: bool,
    ) -> Result<Value> {
        let marker = workspace.trust_file(&self.data);
        if trusted {
            let approved = window
                .dialog()
                .message(format!(
                    "Autoriser les agents, Git et le terminal dans ce dossier ?\n\n{}",
                    workspace.root.display()
                ))
                .title("Dossier de confiance")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancel)
                .blocking_show();
            if !approved {
                return Ok(Value::Bool(false));
            }
            fs::create_dir_all(marker.parent().ok_or("Dossier de confiance invalide.")?)
                .map_err(detail)?;
            fs::write(&marker, b"trusted-workspace-v1").map_err(detail)?;
        } else {
            match fs::remove_file(&marker) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(detail(error)),
            }
        }
        let windows: Vec<_> = self
            .windows
            .lock()
            .unwrap()
            .iter()
            .map(|(label, state)| (label.clone(), state.clone()))
            .collect();
        for (label, entry) in windows {
            let mut state = entry.lock().unwrap();
            if !trusted {
                let removed: Vec<_> = state
                    .agent_tabs
                    .extract_if(|_, tab| {
                        tab.state
                            .lock()
                            .unwrap()
                            .workspace
                            .as_ref()
                            .is_some_and(|current| current.root == workspace.root)
                    })
                    .collect();
                for (id, tab) in removed {
                    let mut tab = tab.state.lock().unwrap();
                    tab.closed = true;
                    tab.stop();
                    if let Some(target) = window.app_handle().get_webview_window(&label) {
                        emit(
                            &target,
                            serde_json::json!({"type": "agent-tab-closed", "id": id}),
                        );
                    }
                }
            }
            if state
                .workspace
                .as_ref()
                .is_none_or(|current| current.root != workspace.root)
            {
                continue;
            }
            if !trusted {
                state.stop();
                state.file_watch = None;
            }
            if let Some(target) = window.app_handle().get_webview_window(&label) {
                emit(
                    &target,
                    serde_json::json!({ "type": "workspace-trust", "trusted": trusted }),
                );
            }
        }
        Ok(Value::Bool(trusted))
    }

    fn open_conversation_windows(&self, root: &Path, profile: &str) -> (HashSet<String>, bool) {
        let windows: Vec<_> = self.windows.lock().unwrap().values().cloned().collect();
        let mut open = HashSet::new();
        let mut migrating = false;
        for state in windows {
            let state = state.lock().unwrap();
            if !state.closed
                && state.profile.id == profile
                && state
                    .workspace
                    .as_ref()
                    .is_some_and(|workspace| workspace.root == root)
            {
                open.insert(state.checkpoint_id.clone());
                migrating |= state.migrate_checkpoint;
            }
        }
        (open, migrating)
    }

    fn checkpoint_for_workspace(
        &self,
        workspace: &Workspace,
        profile: &Profile,
    ) -> ConversationWindow {
        if !workspace.trusted(&self.data) {
            return ConversationWindow::Fresh;
        }
        let (open, migrating) = self.open_conversation_windows(&workspace.root, &profile.id);
        match conversation_checkpoint::restorable_windows(&self.data, &workspace.root, &profile.id)
        {
            Ok(Some(ids)) => ids
                .into_iter()
                .find(|id| !open.contains(id))
                .map_or(ConversationWindow::Fresh, |id| {
                    ConversationWindow::Restore(Some(id))
                }),
            Ok(None) if !migrating => ConversationWindow::Restore(None),
            Ok(None) | Err(_) => ConversationWindow::Fresh,
        }
    }

    fn checkpoint_id(&self, checkpoint: ConversationWindow) -> (String, bool) {
        match checkpoint {
            ConversationWindow::Restore(Some(id)) => (id, false),
            other => (
                format!(
                    "w-{:x}-{:x}",
                    self.agent_tab_scope,
                    self.next_checkpoint.fetch_add(1, Ordering::Relaxed)
                ),
                matches!(other, ConversationWindow::Restore(None)),
            ),
        }
    }

    fn workspace_for_checkpoint(
        workspace: Workspace,
        checkpoint: &str,
        profile: &Profile,
    ) -> Workspace {
        workspace.for_window(&format!("{checkpoint}.profile-{}", profile.id))
    }

    fn restore_workspace_windows(&self, app: &AppHandle, workspace: &Workspace, requested: bool) {
        let remembered = Profile::remembered(&self.data, &workspace.profile_file(&self.data))
            .unwrap_or_default();
        let mut ids: Vec<String> =
            serde_json::from_value(Profile::list(&self.data)).unwrap_or_default();
        ids.insert(0, String::new());
        for id in ids {
            let (open, migrating) = self.open_conversation_windows(&workspace.root, &id);
            let checkpoints =
                match conversation_checkpoint::restorable_windows(&self.data, &workspace.root, &id)
                {
                    Ok(Some(windows)) => windows
                        .into_iter()
                        .filter(|window| !open.contains(window))
                        .map(Some)
                        .collect::<Vec<_>>(),
                    Ok(None)
                        if id == remembered.id
                            && open.is_empty()
                            && !migrating
                            && (requested
                                || conversation_checkpoint::load(
                                    &self.data,
                                    &workspace.root,
                                    &id,
                                )
                                .ok()
                                .flatten()
                                .is_some_and(|records| !records.is_empty())) =>
                    {
                        vec![None]
                    }
                    Ok(None) => continue,
                    Err(error) => {
                        eprintln!("Restauration SVLight : {error}");
                        continue;
                    }
                };
            let checkpoints =
                if checkpoints.is_empty() && requested && id == remembered.id && open.is_empty() {
                    vec![None]
                } else {
                    checkpoints
                };
            if checkpoints.is_empty() {
                continue;
            }
            let Ok(profile) = Profile::select(&self.data, &id, false) else {
                continue;
            };
            for checkpoint in checkpoints {
                if let Err(error) = self.create_window(
                    app,
                    Some(workspace.clone()),
                    None,
                    profile.clone(),
                    None,
                    ConversationWindow::Restore(checkpoint),
                ) {
                    eprintln!("Restauration SVLight : {error}");
                }
            }
        }
    }

    fn create_window(
        &self,
        app: &AppHandle,
        initial: Option<Workspace>,
        reference: Option<Value>,
        profile: Profile,
        initial_agent: Option<String>,
        checkpoint: ConversationWindow,
    ) -> Result<()> {
        let index = self.next_window.fetch_add(1, Ordering::Relaxed);
        let label = if index == 0 {
            "main".into()
        } else {
            format!("workspace-{index}")
        };
        let title = window_title(initial.as_ref(), &label);
        #[cfg(windows)]
        if self.updates.as_ref().is_some_and(|u| !u.register(&label)) {
            return Err("Fermeture de SVLight en cours.".into());
        }
        let (checkpoint_id, migrate_checkpoint) = self.checkpoint_id(checkpoint);
        let state = WindowState {
            workspace: initial.map(|workspace| {
                Self::workspace_for_checkpoint(workspace, &checkpoint_id, &profile)
            }),
            checkpoint_id,
            migrate_checkpoint,
            initial_reference: reference,
            initial_agent,
            profile,
            ..Default::default()
        };
        self.windows
            .lock()
            .unwrap()
            .insert(label.clone(), Arc::new(Mutex::new(state)));
        let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
            .title(title)
            .decorations(false)
            .shadow(true)
            .inner_size(1400.0, 900.0)
            .min_inner_size(730.0, 480.0)
            .data_directory(self.data.join("webview"))
            .enable_clipboard_access()
            .disable_drag_drop_handler()
            .on_navigation(|url| {
                matches!(
                    (url.scheme(), url.host_str()),
                    ("http", Some("tauri.localhost")) | ("tauri", Some("localhost"))
                )
            })
            .devtools(cfg!(debug_assertions));
        #[cfg(windows)]
        let builder = builder.visible(!app_updates::is_probe());
        if let Err(error) = builder.build() {
            #[cfg(windows)]
            if let Some(u) = &self.updates {
                u.closed(&label, false);
            }
            self.windows.lock().unwrap().remove(&label);
            return Err(detail(error));
        }
        Ok(())
    }

    fn request(
        &self,
        window: WebviewWindow,
        route: &str,
        params: &Value,
        body: &Value,
    ) -> Result<Value> {
        let window_state = self
            .windows
            .lock()
            .unwrap()
            .get(window.label())
            .cloned()
            .ok_or("Fenêtre fermée.")?;
        match route {
            "skills/list" => return Ok(skill_library::list(&self.data.join("skills"))),
            "skills/read" => {
                return skill_library::open(&self.data.join("skills"), required(body, "id")?);
            }
            "skills/import" => {
                let path = window
                    .dialog()
                    .file()
                    .add_filter("SKILL.md", &["md"])
                    .blocking_pick_file();
                return match path {
                    Some(path) => skill_library::import(
                        &self.data.join("skills"),
                        &path.into_path().map_err(detail)?,
                    ),
                    None => Ok(Value::Null),
                };
            }
            "agent/install" => {
                terminal::open_install_page(required(body, "agent")?)?;
                return Ok(Value::Null);
            }
            "window/close" => {
                let mut state = window_state.lock().unwrap();
                if state.closed {
                    return Ok(Value::Null);
                }
                state.closed = true;
                #[cfg(windows)]
                let ready = body["checkpointed"] == true
                    && state.task_running.is_none()
                    && state.editor_actions.is_empty()
                    && !state.zcode_login;
                state.stop();
                #[cfg(windows)]
                if let Some(u) = &self.updates {
                    u.closed(window.label(), ready);
                }
                if let Err(error) = window.destroy() {
                    #[cfg(windows)]
                    if let Some(u) = &self.updates {
                        u.cancel_close(window.label());
                    }
                    state.closed = false;
                    return Err(detail(error));
                }
                drop(state);
                self.windows.lock().unwrap().remove(window.label());
                return Ok(Value::Null);
            }
            "window/new" => {
                let state = window_state.lock().unwrap();
                let workspace = state.workspace.clone();
                let profile = state.profile.clone();
                drop(state);
                self.create_window(
                    window.app_handle(),
                    workspace,
                    None,
                    profile,
                    None,
                    ConversationWindow::Fresh,
                )?;
                return Ok(Value::Null);
            }
            "workspace/recent" => {
                let current = window_state.lock().unwrap().workspace.clone();
                let recent: Vec<_> = recent_workspaces(&self.data)
                    .into_iter()
                    .filter(|path| {
                        current
                            .as_ref()
                            .is_none_or(|workspace| workspace.root != *path)
                    })
                    .map(|path| {
                        let name = path
                            .file_name()
                            .unwrap_or(path.as_os_str())
                            .to_string_lossy()
                            .into_owned();
                        serde_json::json!({ "path": path, "name": name })
                    })
                    .collect();
                return Ok(Value::from(recent));
            }
            "workspace/restore" => {
                let current = window_state.lock().unwrap().workspace.clone();
                let trusted = current
                    .as_ref()
                    .is_some_and(|workspace| workspace.trusted(&self.data));
                ipc::authorize(route, trusted)?;
                if window.label() != "main" || !self.restore_projects.swap(false, Ordering::AcqRel)
                {
                    return Ok(Value::Null);
                }
                let paths = body["paths"]
                    .as_array()
                    .ok_or("Liste de dossiers invalide.")?;
                let _checkpoint = self.checkpoint_windows.lock().unwrap();
                if let Some(workspace) = current.as_ref() {
                    self.restore_workspace_windows(window.app_handle(), workspace, false);
                }
                if !self.restore_other_projects {
                    return Ok(Value::Null);
                }
                for path in recent_workspaces(&self.data) {
                    let Some(workspace) =
                        Workspace::open(&path, &self.data).ok().filter(|workspace| {
                            workspace.trusted(&self.data)
                                && current
                                    .as_ref()
                                    .is_none_or(|current| current.root != workspace.root)
                        })
                    else {
                        continue;
                    };
                    let requested = paths.iter().take(RECENT_WORKSPACES).any(|value| {
                        value
                            .as_str()
                            .is_some_and(|requested| path.as_os_str() == requested)
                    });
                    if requested || body["onlyListed"] != true {
                        self.restore_workspace_windows(window.app_handle(), &workspace, requested);
                    }
                }
                return Ok(Value::Null);
            }
            "workspace/open" => {
                let path = if let Some(requested) = body["path"].as_str() {
                    // Only reopen a folder the user already chose, never an arbitrary path from the page.
                    recent_workspaces(&self.data)
                        .into_iter()
                        .find(|path| path.as_os_str() == requested)
                        .ok_or("Ce dossier ne fait plus partie des dossiers récents.")?
                } else {
                    let selected = window.dialog().file().blocking_pick_folder();
                    let Some(selected) = selected else {
                        return Ok(Value::Null);
                    };
                    selected.into_path().map_err(detail)?
                };
                let mut workspace = Workspace::open(&path, &self.data)?;
                let jobs = window_state.lock().unwrap().git_jobs.clone();
                if let Some(repository) = workspace.parent_repository(&self.data, &jobs)
                    && window.dialog().message(format!(
                        "Ouvrir la racine de ce dépôt Git ?\n\n{}\n\nAnnuler garde le dossier sélectionné.",
                        repository.root.display()
                    ))
                    .title("Dossier dans un dépôt Git")
                    .buttons(MessageDialogButtons::OkCancel)
                    .blocking_show()
                {
                    workspace = repository;
                }
                let _checkpoint = self.checkpoint_windows.lock().unwrap();
                let profile = workspace
                    .trusted(&self.data)
                    .then(|| Profile::remembered(&self.data, &workspace.profile_file(&self.data)))
                    .flatten()
                    .unwrap_or_default();
                let mut state = window_state.lock().unwrap();
                let same_scope = state.profile.id == profile.id
                    && state
                        .workspace
                        .as_ref()
                        .is_some_and(|current| current.root == workspace.root);
                if !same_scope {
                    drop(state);
                    let checkpoint = self.checkpoint_for_workspace(&workspace, &profile);
                    state = window_state.lock().unwrap();
                    (state.checkpoint_id, state.migrate_checkpoint) =
                        self.checkpoint_id(checkpoint);
                }
                if state.closed {
                    return Err("Fenêtre fermée.".into());
                }
                remember_workspace(&self.data, &workspace.root).map_err(detail)?;
                state.stop();
                state.profile = profile;
                let workspace =
                    Self::workspace_for_checkpoint(workspace, &state.checkpoint_id, &state.profile);
                let info = self.workspace_info(&workspace);
                state.file_watch = None;
                let _ = window.set_title(&window_title(Some(&workspace), window.label()));
                state.workspace = Some(workspace);
                return Ok(info);
            }
            _ => {}
        }

        let _checkpoint =
            (route == "profile/select").then(|| self.checkpoint_windows.lock().unwrap());
        let mut state = window_state.lock().unwrap();
        if state.closed {
            return Err("Fenêtre fermée.".into());
        }
        if route == "debug/memory" {
            ipc::authorize(route, false)?;
            drop(state);
            return Ok(serde_json::json!(platform::private_bytes()));
        }
        if route == "updates/ready" {
            ipc::authorize(route, false)?;
            drop(state);
            #[cfg(windows)]
            if app_updates::is_probe() {
                app_updates::acknowledge(&self.data).map_err(detail)?;
                return Ok(Value::Bool(true));
            }
            return Ok(Value::Bool(false));
        }
        if route == "info" {
            let reference = state.initial_reference.take();
            let agent = state.initial_agent.take();
            let mut info = state
                .workspace
                .as_ref()
                .map_or(Value::Null, |workspace| self.workspace_info(workspace));
            if let Some(reference) = reference {
                info["initialReference"] = reference;
            }
            if let Some(agent) = agent {
                info["initialAgent"] = Value::String(agent);
            }
            if info.is_object() {
                info["checkpointWindow"] = Value::String(state.checkpoint_id.clone());
                info["startupId"] = Value::String(self.agent_tab_scope.to_string());
                info["restoreProjects"] = Value::Bool(
                    self.restore_other_projects && self.restore_projects.load(Ordering::Acquire),
                );
            }
            return Ok(info);
        }
        if route == "profile/list" {
            return Ok(
                serde_json::json!({ "active": state.profile.id, "names": Profile::list(&self.data) }),
            );
        }
        if matches!(route, "profile/shortcuts/read" | "profile/shortcuts/save") {
            ipc::authorize(route, false)?;
            let profile = state.profile.clone();
            drop(state);
            return profile.shortcuts(
                &self.data,
                (route == "profile/shortcuts/save").then_some(&body["bindings"]),
            );
        }
        if route == "profile/select" {
            let trusted = state
                .workspace
                .as_ref()
                .is_none_or(|workspace| workspace.trusted(&self.data));
            ipc::authorize(route, trusted)?;
            let profile =
                Profile::select(&self.data, required(body, "id")?, body["create"] == true)?;
            if let Some(workspace) = &state.workspace {
                profile.remember(&workspace.profile_file(&self.data))?;
            }
            if profile.id != state.profile.id {
                let workspace = state.workspace.clone();
                drop(state);
                let checkpoint = workspace
                    .as_ref()
                    .map_or(ConversationWindow::Fresh, |workspace| {
                        self.checkpoint_for_workspace(workspace, &profile)
                    });
                state = window_state.lock().unwrap();
                if state.closed {
                    return Err("Fenêtre fermée.".into());
                }
                state.stop();
                state.profile = profile;
                (state.checkpoint_id, state.migrate_checkpoint) = self.checkpoint_id(checkpoint);
                state.workspace = workspace.map(|workspace| {
                    Self::workspace_for_checkpoint(workspace, &state.checkpoint_id, &state.profile)
                });
            }
            return Ok(Value::Null);
        }
        let profile = state.profile.clone();
        let workspace = state
            .workspace
            .clone()
            .ok_or("Ouvre d’abord un dossier de travail.")?;
        if route == "workspace/trust" {
            drop(state);
            return self.change_trust(&window, &workspace, body["trusted"] == true);
        }
        let trusted = workspace.trusted(&self.data);
        ipc::authorize(route, trusted)?;
        #[cfg(windows)]
        if route.starts_with("updates/") {
            drop(state);
            let Some(service) = &self.updates else {
                return Ok(Value::Null);
            };
            let status = service.request(route, body)?;
            let targets: Vec<_> = self.windows.lock().unwrap().keys().cloned().collect();
            for label in targets {
                if let Some(target) = window.app_handle().get_webview_window(&label) {
                    emit(
                        &target,
                        serde_json::json!({"type":"update-status","status":status}),
                    );
                }
            }
            return Ok(status);
        }
        if route == "threads/store" {
            drop(state);
            return thread_exchange_store::request(&self.data, &workspace.root, &profile.id, body);
        }
        if matches!(route, "conversations/load" | "conversations/save") {
            let scope = serde_json::from_str::<Value>(required(body, "scope")?).map_err(detail)?;
            if scope != serde_json::json!([workspace.root, profile.id]) {
                return Err("Le dossier ou le profil de la fenêtre a changé.".into());
            }
            let checkpoint = state.checkpoint_id.clone();
            let migrate = state.migrate_checkpoint;
            if route == "conversations/save"
                && state.codex.is_none()
                && body["forgotten"]["agent"] == "codex"
                && let Some(id) = body["forgotten"]["id"].as_str()
                && codex::saved_thread(&workspace).as_deref() == Some(id)
                && let Err(error) = fs::remove_file(&workspace.thread_file)
                && error.kind() != std::io::ErrorKind::NotFound
            {
                return Err(detail(error));
            }
            drop(state);
            if route == "conversations/load" {
                let records = conversation_checkpoint::load_window(
                    &self.data,
                    &workspace.root,
                    &profile.id,
                    &checkpoint,
                    migrate,
                    serde_json::from_value(body["legacyRecords"].clone()).ok(),
                    serde_json::from_value(body["layoutRecords"].clone()).ok(),
                )?;
                if migrate && records.is_some() {
                    let mut state = window_state.lock().unwrap();
                    if state.checkpoint_id == checkpoint {
                        state.migrate_checkpoint = false;
                    }
                }
                return serde_json::to_value(records).map_err(detail);
            }
            let records: Vec<conversation_checkpoint::Conversation> =
                serde_json::from_value(body["records"].clone()).map_err(detail)?;
            if !migrate
                && !records.is_empty()
                && self
                    .open_conversation_windows(&workspace.root, &profile.id)
                    .1
                && conversation_checkpoint::restorable_windows(
                    &self.data,
                    &workspace.root,
                    &profile.id,
                )?
                .is_none()
            {
                return Err("La reprise des fils de ce dossier est encore en cours.".into());
            }
            conversation_checkpoint::save_window(
                &self.data,
                &workspace.root,
                &profile.id,
                &checkpoint,
                records,
            )?;
            return Ok(Value::Null);
        }
        if route == "agent/tab/open" {
            let name = required(body, "agent")?;
            if !matches!(name, "codex" | "vibe" | "claude" | "opencode" | "zcode") {
                return Err("Cet agent ne propose pas de conversation graphique.".into());
            }
            let tab_workspace = if let Some(path) = body["worktree"].as_str() {
                if name != "codex" {
                    return Err(
                        "L’ouverture d’un fil dans un autre worktree est réservée à Codex.".into(),
                    );
                }
                let jobs = state.git_jobs.clone();
                drop(state);
                let target = agent_worktree::project_worktree(&workspace.root, &jobs, path)?;
                let target = Workspace::open(&target, &self.data)?;
                if !target.trusted(&self.data)
                    && self.change_trust(&window, &target, true)? != Value::Bool(true)
                {
                    return Err("Le worktree reste en mode restreint.".into());
                }
                state = window_state.lock().unwrap();
                if state.closed
                    || !Arc::ptr_eq(&jobs, &state.git_jobs)
                    || !workspace.trusted(&self.data)
                    || !target.trusted(&self.data)
                {
                    return Err("Le dossier a changé pendant l’ouverture de l’onglet.".into());
                }
                Some(target)
            } else {
                None
            };
            if state.agent_tabs.len() >= agent_slots::LIMIT {
                return Err(
                    "10 onglets d’agent sont déjà ouverts. Ferme un onglet pour libérer une place."
                        .into(),
                );
            }
            let slot = state.agent_slots.reserve()?;
            let id = self.next_agent_tab.fetch_add(1, Ordering::Relaxed);
            let tab = AgentTab {
                agent: name.to_owned(),
                state: Arc::new(Mutex::new(WindowState {
                    agent_reservation: Some(slot),
                    agent_slots: state.agent_slots.clone(),
                    workspace: tab_workspace,
                    ..Default::default()
                })),
            };
            state.agent_tabs.insert(id, tab);
            return Ok(serde_json::json!(id));
        }
        if matches!(route, "agent/tab/close" | "agent/tab/request") {
            let id = body["id"].as_u64().ok_or("Onglet d’agent invalide.")?;
            if route == "agent/tab/close" {
                let tab = state.agent_tabs.remove(&id);
                drop(state);
                if let Some(tab) = tab {
                    let mut tab_state = tab.state.lock().unwrap();
                    tab_state.closed = true;
                    tab_state.stop();
                }
                return Ok(Value::Null);
            }
            let tab = state.agent_tabs.get(&id).ok_or("Onglet d’agent fermé.")?;
            let inner = required(body, "route")?;
            if !inner
                .split_once('/')
                .is_some_and(|(agent, _)| agent == tab.agent)
            {
                return Err("Action indisponible dans cet onglet.".into());
            }
            ipc::authorize(inner, trusted)?;
            let tab_state = tab.state.clone();
            drop(state);
            let state = tab_state.lock().unwrap();
            let runtime_workspace = state.workspace.as_ref().unwrap_or(&workspace);
            if state.closed
                || !workspace.trusted(&self.data)
                || !runtime_workspace.trusted(&self.data)
            {
                return Err("Onglet d’agent fermé ou dossier restreint.".into());
            }
            // A lane has its own resumption cursor. The provider's canonical
            // history and account remain shared with the other tabs.
            let workspace = runtime_workspace.clone().for_window(&format!(
                "{}.tab-{}-{id}.profile-{}",
                window.label(),
                self.agent_tab_scope,
                profile.id
            ));
            return self.runtime_request(
                runtime_routes::RuntimeRequest {
                    window,
                    route: inner,
                    body: &body["body"],
                    workspace,
                    profile,
                    window_state: &tab_state,
                },
                state,
            );
        }
        if matches!(
            route,
            "file/open-reference" | "shell/executable-reference" | "shell/open-reference"
        ) {
            drop(state);
            let name = required(body, "name")?;
            let from = body["from"].as_str();
            let file = workspace
                .reference_path(name, from, trusted)
                .map_err(|error| {
                    if trusted {
                        error
                    } else {
                        "Le fichier du lien est indisponible dans ce dossier.".into()
                    }
                })?;
            let executable = platform::is_executable_link(&file);
            let external = route == "shell/open-reference";
            if external || route == "shell/executable-reference" {
                if !external && !executable {
                    return Err("Le lien ne désigne plus un exécutable Windows.".into());
                }
                if !external
                    && file
                        .to_str()
                        .is_none_or(|path| body["expectedPath"].as_str() != Some(path))
                {
                    return Err("Le lien a changé depuis son ouverture.".into());
                }
                let action = if external {
                    "launch"
                } else {
                    required(body, "action")?
                };
                match action {
                    "reveal" => platform::reveal(&file, &workspace.root)?,
                    "launch" => {
                        let english = body["language"] == "en";
                        let question = match (english, executable) {
                            (true, true) => "Run this program?",
                            (true, false) => {
                                "Open this file with the default application? This may run code."
                            }
                            (false, true) => "Lancer ce programme ?",
                            (false, false) => {
                                "Ouvrir ce fichier avec l’application par défaut ? Cette action peut exécuter du code."
                            }
                        };
                        let confirmed = window
                            .dialog()
                            .message(format!("{question}\n\n{}", file.display()))
                            .title(if english {
                                "Open outside SVLight"
                            } else {
                                "Ouvrir hors de SVLight"
                            })
                            .kind(MessageDialogKind::Warning)
                            .buttons(MessageDialogButtons::OkCancelCustom(
                                match (english, executable) {
                                    (true, true) => "Run",
                                    (true, false) => "Open",
                                    (false, true) => "Lancer",
                                    (false, false) => "Ouvrir",
                                }
                                .into(),
                                if english { "Cancel" } else { "Annuler" }.into(),
                            ))
                            .blocking_show();
                        if !confirmed {
                            return Ok(Value::Null);
                        }
                        let state = window_state.lock().unwrap();
                        if state.closed
                            || state
                                .workspace
                                .as_ref()
                                .is_none_or(|current| current.root != workspace.root)
                            || !workspace.trusted(&self.data)
                        {
                            return Err(
                                "Le dossier de travail a changé ou n’est plus fiable.".into()
                            );
                        }
                        drop(state);
                        if workspace.reference_path(name, from, true)? != file {
                            return Err("Le lien a changé depuis la confirmation.".into());
                        }
                        platform::open_external_file(&file)?;
                    }
                    _ => return Err("Action inconnue pour ce programme.".into()),
                }
                return Ok(Value::Null);
            }
            if executable {
                return Ok(serde_json::json!({
                    "executable": true,
                    "fileName": file.file_name().and_then(|part| part.to_str()),
                    "directory": file.parent().and_then(Path::to_str),
                    "path": file.to_str(),
                }));
            }
            if let Ok(name) = workspace.reference_name(&file) {
                return Ok(serde_json::json!({ "name": name }));
            }
            let approved = window
                .dialog()
                .message(format!(
                    "Ouvrir ce fichier hors du dossier courant en lecture seule ?\n\n{}",
                    file.display()
                ))
                .title("Ouvrir le fichier")
                .buttons(MessageDialogButtons::OkCancel)
                .blocking_show();
            if approved {
                let state = window_state.lock().unwrap();
                if state.closed
                    || state
                        .workspace
                        .as_ref()
                        .is_none_or(|current| current.root != workspace.root)
                    || !workspace.trusted(&self.data)
                {
                    return Err("Le dossier de travail a changé ou n’est plus fiable.".into());
                }
                drop(state);
                if workspace.reference_path(name, from, true)? != file {
                    return Err("Le lien a changé depuis la confirmation.".into());
                }
                let parent = file.parent().ok_or("Dossier du fichier introuvable.")?;
                let destination = Workspace::open(parent, &self.data)?;
                let name = destination.reference_name(&file)?;
                let (text, _) = destination.read(&name)?;
                return Ok(
                    serde_json::json!({"external": { "path": file, "title": name, "text": text }}),
                );
            }
            return Ok(Value::Null);
        }
        if route == "shell/open-url" {
            drop(state);
            let address = required(body, "url")?;
            let invalid = || "Seuls les liens Web HTTP et HTTPS peuvent être ouverts.".to_owned();
            if address.len() > 16_384
                || address.chars().any(|c| c.is_control() || c.is_whitespace())
            {
                return Err(invalid());
            }
            let url = tauri::Url::parse(address).map_err(|_| invalid())?;
            if !matches!(url.scheme(), "http" | "https")
                || !url.has_host()
                || !url.username().is_empty()
                || url.password().is_some()
            {
                return Err(invalid());
            }
            platform::open_url(url.as_str())
                .map_err(|_| "Impossible d’ouvrir le lien dans le navigateur.")?;
            return Ok(Value::Null);
        }
        if route == "shell/reveal" {
            drop(state);
            let path = workspace.local_path(required(body, "name")?)?;
            platform::reveal(&path, &workspace.root)?;
            return Ok(Value::Null);
        }
        if route == "files/quick" {
            drop(state);
            return workspace.quick_files(trusted);
        }
        if route == "tasks/list" {
            let jobs = state.git_jobs.clone();
            drop(state);
            return project_tasks::request(&workspace, route, body, &jobs);
        }
        if matches!(route, "tasks/run" | "tasks/cancel") {
            let id = required(body, "requestId")?;
            if id.is_empty() || id.len() > 64 {
                return Err("Identifiant de tâche invalide.".into());
            }
            if route == "tasks/cancel" {
                if state
                    .task_running
                    .as_ref()
                    .is_some_and(|(current, _)| current == id)
                    && let Some((_, jobs)) = state.task_running.take()
                {
                    drop(state);
                    jobs.stop();
                    return Ok(Value::Bool(true));
                }
                return Ok(Value::Bool(false));
            }
            if state.task_running.is_some() {
                return Err("Une tâche est déjà en cours.".into());
            }
            let jobs = Arc::new(process_job::CommandJobs::default());
            state.task_running = Some((id.into(), jobs.clone()));
            drop(state);
            let result = project_tasks::request(&workspace, route, body, &jobs);
            let mut state = window_state.lock().unwrap();
            if state
                .task_running
                .as_ref()
                .is_some_and(|(_, current)| Arc::ptr_eq(current, &jobs))
            {
                state.task_running.take();
                return result;
            }
            return Ok(serde_json::json!({"cancelled":true}));
        }
        if route.starts_with("git/") {
            let jobs = state.git_jobs.clone();
            drop(state);
            if !workspace.git_enabled
                && !matches!(
                    route,
                    "git/repositories" | "git/commits" | "git/pull-requests" | "git/review"
                )
            {
                return Err("Ce dossier ne contient pas de dépôt Git.".into());
            }
            return match route {
                "git/worktree/create" | "git/worktree/open" => {
                    let _worktree = self.worktree_windows.lock().unwrap();
                    let destination =
                        agent_worktree::open(&workspace, &self.data, &jobs, route, body)?;
                    if !workspace.trusted(&self.data) {
                        return Err("Le dossier source n’est plus fiable.".into());
                    }
                    let agent = if route == "git/worktree/create" {
                        let trusted = destination.trusted(&self.data)
                            || self.change_trust(&window, &destination, true)? == Value::Bool(true);
                        trusted.then(|| body["agent"].as_str().unwrap_or_default().to_owned())
                    } else {
                        None
                    };
                    self.create_window(
                        window.app_handle(),
                        Some(destination),
                        None,
                        profile,
                        agent,
                        ConversationWindow::Fresh,
                    )?;
                    Ok(Value::Null)
                }
                "git/worktree/remove" => {
                    let _worktree = self.worktree_windows.lock().unwrap();
                    agent_worktree::remove(&workspace, &self.data, &jobs, body, |root| {
                        let windows: Vec<_> =
                            self.windows.lock().unwrap().values().cloned().collect();
                        windows.iter().any(|window| {
                            let window = window.lock().unwrap();
                            !window.closed
                                && window
                                    .workspace
                                    .as_ref()
                                    .is_some_and(|workspace| workspace.root == root)
                        })
                    })
                }
                "git/worktree/list" | "git/worktree/review" | "git/worktree/merge" => {
                    agent_worktree::request(&workspace, &self.data, &jobs, route, body)
                }
                "git/conflicts" | "git/conflict" | "git/conflict/resolve" => {
                    let _write = self.editor_writes.lock().unwrap();
                    if route == "git/conflict/resolve" {
                        self.turn_activity.editor_saved(&workspace.root);
                    }
                    git_conflicts::request(&workspace, route, body, &jobs)
                }
                _ => git_workflow::request(&workspace, route, body, &jobs),
            };
        }
        if route.starts_with("review-turn/") {
            let reviews = state.turn_reviews.clone();
            let jobs = state.git_jobs.clone();
            drop(state);
            let mut reviews = reviews.lock().unwrap();
            ipc::authorize(route, workspace.trusted(&self.data))?;
            return reviews.request(&workspace, route, body, &jobs, &self.turn_activity);
        }
        if route.starts_with("notebook/") {
            if route == "notebook/diff" {
                drop(state);
                return notebook::diff(&workspace, body);
            }
            let name = required(body, "name")?;
            if !name.to_ascii_lowercase().ends_with(".ipynb") {
                return Err("Chemin de notebook invalide.".into());
            }
            if route == "notebook/environment" {
                drop(state);
                let path = workspace.local_path(name)?;
                let cwd = path.parent().ok_or("Dossier du notebook indisponible.")?;
                let environments: Vec<_> = notebook::project_environments(cwd, &workspace.root)
                    .map(|(name, path)| serde_json::json!({"name":name,"path":path}))
                    .collect();
                return Ok(
                    serde_json::json!({"available":!environments.is_empty(),"environments":environments}),
                );
            }
            if route == "notebook/stop" {
                if let Some(kernel) = state.notebooks.remove(name) {
                    kernel.close();
                }
                return Ok(Value::Null);
            }
            state
                .notebooks
                .retain(|_, client| client.alive.load(Ordering::Acquire));
            let environment = body["environment"]
                .as_str()
                .or((body["project"] == true).then_some("project"));
            if route == "notebook/run" && !state.notebooks.contains_key(name) {
                if state.notebooks.len() >= 3 {
                    return Err(
                        "Arrête un noyau avant d’en lancer un autre dans cette fenêtre.".into(),
                    );
                }
                let path = workspace.local_path(name)?;
                let cwd = path.parent().ok_or("Dossier du notebook indisponible.")?;
                let client = notebook::Notebook::start(
                    window,
                    cwd,
                    &workspace.root,
                    name.to_owned(),
                    required(body, "kernel")?,
                    environment,
                )?;
                state.notebooks.insert(name.to_owned(), client);
            }
            let client = state
                .notebooks
                .get(name)
                .cloned()
                .ok_or("Le noyau est arrêté.")?;
            drop(state);
            if route == "notebook/interrupt" {
                return client.interrupt();
            }
            if client.kernel != required(body, "kernel")?
                || client.environment.as_deref() != environment
            {
                return Err("Le noyau du document a changé. Arrête le noyau actif avant de relancer une cellule.".into());
            }
            return client.run(body);
        }
        if route == "lsp/rename-preview" {
            let name = required(body, "from")?;
            let server = lsp::language_for(name)
                .and_then(|(language, _)| state.language_servers.get(language))
                .cloned();
            drop(state);
            return match server {
                Some(server) => server.rename_preview(&workspace, name, required(body, "name")?),
                None => Ok(serde_json::json!([])),
            };
        }
        if route.starts_with("lsp/") {
            if route == "lsp/environment" {
                drop(state);
                let environments: Vec<_> =
                    notebook::project_environments(&workspace.root, &workspace.root)
                        .map(|(name, path)| serde_json::json!({"name":name,"path":path}))
                        .collect();
                return Ok(serde_json::json!(environments));
            }
            let language = required(body, "language")?;
            state
                .language_servers
                .retain(|_, server| server.alive.load(Ordering::Acquire));
            if route == "lsp/stop" {
                if let Some(server) = state.language_servers.remove(language) {
                    server.close();
                }
                return Ok(Value::Null);
            }
            if route == "lsp/start" {
                if state.language_servers.contains_key(language) {
                    return Ok(Value::Null);
                }
                let server = lsp::LanguageServer::spawn(
                    window,
                    &workspace,
                    language,
                    body["environment"].as_str(),
                )?;
                state
                    .language_servers
                    .insert(language.to_owned(), server.clone());
                drop(state);
                let result = server.initialize();
                if result.is_err() {
                    server.close();
                }
                return result;
            }
            let server = state
                .language_servers
                .get(language)
                .cloned()
                .ok_or("Active d’abord le serveur LSP.")?;
            drop(state);
            return server.request(&workspace, route, body);
        }
        if route == "files/watch" {
            if state.file_watch.is_none() {
                state.file_watch = Some(file_watch::FileWatch::new(window)?);
            }
            return state.file_watch.as_mut().unwrap().replace(&workspace, body);
        }
        if route == "search" && !trusted {
            return workspace.search_restricted(body);
        }
        if ipc::workspace_operation(route) {
            if matches!(
                route,
                "save" | "files/create" | "files/rename" | "history/restore" | "replace/apply"
            ) {
                drop(state);
                let _write = self.editor_writes.lock().unwrap();
                let result = workspace.request(route, params, body);
                if result.is_ok() {
                    self.turn_activity.editor_saved(&workspace.root);
                }
                return result;
            }
            drop(state);
            return workspace.request(route, params, body);
        }
        self.runtime_request(
            runtime_routes::RuntimeRequest {
                window,
                route,
                body,
                workspace,
                profile,
                window_state: &window_state,
            },
            state,
        )
    }
}

#[tauri::command]
async fn desktop_request(
    window: WebviewWindow,
    desktop: tauri::State<'_, Arc<Desktop>>,
    route: String,
    params: Value,
    body: Value,
) -> Result<Value> {
    let desktop = desktop.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        let _activity = desktop
            .updates
            .as_ref()
            .and_then(|u| u.activity(window.label(), &route));
        desktop.request(window, &route, &params, &body)
    })
    .await
    .map_err(detail)?
}

fn command(program: impl AsRef<OsStr>) -> Command {
    platform::background(program)
}

fn managed_cli(name: &str, workspace: Option<&Path>) -> Result<PathBuf> {
    let variable = match name {
        "claude" => "VSLIGHT_CLAUDE",
        "vibe" => "VSLIGHT_VIBE",
        "opencode" => "VSLIGHT_OPENCODE",
        "zcode" => "VSLIGHT_ZCODE",
        _ => return Err("Agent inconnu.".into()),
    };
    if let Some(path) = std::env::var_os(variable) {
        return checked_executable(path, workspace).ok_or_else(|| {
            format!("{variable} désigne un chemin invalide ou situé dans le dossier de travail.")
        });
    }
    cli_for_workspace(name, workspace).ok_or_else(|| format!("CLI {name} introuvable."))
}

fn checked_executable(path: impl AsRef<Path>, workspace: Option<&Path>) -> Option<PathBuf> {
    let path = dunce::canonicalize(path).ok()?;
    (platform::executable(&path) && workspace.is_none_or(|root| platform::outside(&path, root)))
        .then_some(path)
}

fn cli_directories() -> Vec<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mut directories: Vec<_> = std::env::split_paths(&path)
        .filter(|path| path.is_absolute())
        .collect();
    directories.extend(platform::cli_directories());
    directories
}

fn cli_for_workspace(name: &str, workspace: Option<&Path>) -> Option<PathBuf> {
    let names = platform::cli_names(name);
    cli_directories()
        .into_iter()
        .find_map(|directory| {
            names
                .iter()
                .find_map(|pattern| checked_executable(directory.join(pattern), workspace))
        })
        .or_else(|| {
            let path = (name == "claude").then(claude_extension_binary).flatten()?;
            checked_executable(path, workspace)
        })
}

fn scoped_path(workspace: &Path) -> std::ffi::OsString {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::join_paths(std::env::split_paths(&path).filter_map(|directory| {
        if !directory.is_absolute() {
            return None;
        }
        let directory = dunce::canonicalize(directory).ok()?;
        platform::outside(&directory, workspace).then_some(directory)
    }))
    .unwrap_or_default()
}

fn scoped_command(program: impl AsRef<OsStr>, workspace: &Path) -> Command {
    let mut process = command(program);
    process.env("PATH", scoped_path(workspace));
    platform::apply_execution_policy(&mut process);
    process
}

fn claude_extension_binary() -> Option<PathBuf> {
    let extensions = platform::home_directory()?
        .join(".vscode")
        .join("extensions");
    fs::read_dir(extensions)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let version = name.to_str()?.strip_prefix("anthropic.claude-code-")?;
            let version = version
                .split('-')
                .next()?
                .split('.')
                .map(str::parse::<u32>)
                .collect::<std::result::Result<Vec<_>, _>>()
                .ok()?;
            let executable = entry
                .path()
                .join("resources")
                .join("native-binary")
                .join(platform::tool_name("claude"));
            executable.is_file().then_some((version, executable))
        })
        .max()
        .map(|(_, executable)| executable)
}

fn window_title(workspace: Option<&Workspace>, label: &str) -> String {
    let mut title = "SVLight".to_owned();
    if let Some(workspace) = workspace {
        title.push_str(" · ");
        title.push_str(
            &workspace
                .root
                .file_name()
                .unwrap_or(workspace.root.as_os_str())
                .to_string_lossy(),
        );
    }
    if let Some(index) = label
        .strip_prefix("workspace-")
        .and_then(|value| value.parse::<u64>().ok())
    {
        title.push_str(&format!(" ({})", index + 1));
    }
    title
}

const RECENT_WORKSPACES: usize = 8;

fn recent_workspaces(data: &Path) -> Vec<PathBuf> {
    fs::read(data.join("recent-workspaces.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<PathBuf>>(&bytes).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|path| path.is_dir())
        .take(RECENT_WORKSPACES)
        .collect()
}

fn remember_workspace(data: &Path, root: &Path) -> std::io::Result<()> {
    fs::write(
        data.join("last-workspace"),
        root.to_string_lossy().as_bytes(),
    )?;
    let mut recent = recent_workspaces(data);
    recent.retain(|path| path != root);
    recent.insert(0, root.to_path_buf());
    recent.truncate(RECENT_WORKSPACES);
    fs::write(
        data.join("recent-workspaces.json"),
        serde_json::to_vec(&recent).map_err(std::io::Error::other)?,
    )
}

#[cfg(test)]
#[test]
fn recent_workspaces_are_unique_newest_first_and_bounded() {
    let fixture = tempfile::tempdir().unwrap();
    let folders: Vec<_> = (0..10)
        .map(|index| {
            let path = dunce::canonicalize(fixture.path())
                .unwrap()
                .join(index.to_string());
            fs::create_dir(&path).unwrap();
            path
        })
        .collect();
    for path in folders.iter().chain([&folders[3]]) {
        remember_workspace(fixture.path(), path).unwrap();
    }
    let recent = recent_workspaces(fixture.path());
    assert_eq!(recent.len(), RECENT_WORKSPACES);
    assert_eq!(recent[0], folders[3]);
    assert_eq!(recent[1], folders[9]);
    assert_eq!(recent.iter().filter(|path| **path == folders[3]).count(), 1);
}

fn emit(window: &WebviewWindow, event: Value) {
    let _ = window.emit_to(
        EventTarget::webview_window(window.label()),
        "vslight-event",
        event,
    );
}

fn required<'a>(body: &'a Value, name: &str) -> Result<&'a str> {
    body[name]
        .as_str()
        .ok_or_else(|| format!("Paramètre invalide : {name}"))
}

fn detail(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn main() {
    #[cfg(windows)]
    let updates = app_updates::bootstrap().expect("Initialisation de la maintenance SVLight");
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let data = std::env::var_os("VSLIGHT_DATA_DIR")
                .map(PathBuf::from)
                .unwrap_or(app.path().app_local_data_dir()?);
            fs::create_dir_all(&data)?;
            let explicit_path = std::env::args_os()
                .skip(1)
                .find(|arg| !arg.to_string_lossy().starts_with('-'))
                .map(PathBuf::from);
            let restore_projects = explicit_path.is_none();
            let path = explicit_path.or_else(|| {
                fs::read_to_string(data.join("last-workspace"))
                    .ok()
                    .map(PathBuf::from)
            });
            let initial = path
                .as_deref()
                .and_then(|path: &Path| Workspace::open(path, &data).ok());
            if let Some(workspace) = &initial {
                let _ = remember_workspace(&data, &workspace.root);
            }
            let profile = initial
                .as_ref()
                .filter(|workspace| workspace.trusted(&data))
                .and_then(|workspace| Profile::remembered(&data, &workspace.profile_file(&data)))
                .unwrap_or_default();
            let desktop = Arc::new(Desktop {
                #[cfg(windows)]
                updates,
                restore_projects: AtomicBool::new(true),
                restore_other_projects: restore_projects,
                data,
                next_window: AtomicU64::new(0),
                next_checkpoint: AtomicU64::new(0),
                next_agent_tab: AtomicU64::new(1),
                agent_tab_scope: std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos(),
                windows: Mutex::default(),
                active_threads: Arc::default(),
                active_acp_sessions: Arc::default(),
                turn_activity: Default::default(),
                editor_writes: Mutex::default(),
                worktree_windows: Mutex::default(),
                checkpoint_windows: Mutex::default(),
            });
            app.manage(desktop.clone());
            let checkpoint = initial
                .as_ref()
                .map_or(ConversationWindow::Fresh, |workspace| {
                    desktop.checkpoint_for_workspace(workspace, &profile)
                });
            desktop
                .create_window(app.handle(), initial, None, profile, None, checkpoint)
                .map_err(std::io::Error::other)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Focused(focused) = event {
                platform::set_webview_focus(window, *focused);
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                let desktop = window.state::<Arc<Desktop>>();
                #[cfg(windows)]
                if let Some(u) = &desktop.updates {
                    u.closed(window.label(), false);
                }
                let state = desktop.windows.lock().unwrap().remove(window.label());
                if let Some(state) = state {
                    // Process cleanup must not block WebView2's event loop.
                    std::thread::spawn(move || {
                        let mut state = state.lock().unwrap();
                        state.closed = true;
                        state.stop();
                    });
                }
            }
        })
        .invoke_handler(tauri::generate_handler![desktop_request])
        .build(tauri::generate_context!());
    let app = result.expect("Initialisation de SVLight");
    app.run(|app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            let desktop = app.state::<Arc<Desktop>>();
            let mut windows = desktop.windows.lock().unwrap();
            for (_, state) in windows.drain() {
                state.lock().unwrap().stop();
            }
            #[cfg(windows)]
            if let Some(u) = &desktop.updates
                && let Err(e) = u.finish()
            {
                eprintln!("Mise à jour reportée : {e}");
            }
        }
    });
}

#[cfg(test)]
mod executable_tests {
    use super::*;

    #[test]
    fn only_executables_outside_the_workspace_can_be_selected() {
        let fixture = tempfile::tempdir().unwrap();
        let inside = fixture.path().join("repo");
        let sibling = fixture.path().join("repo-shell");
        fs::create_dir(&inside).unwrap();
        fs::create_dir(&sibling).unwrap();
        let untrusted = inside.join(platform::tool_name("agent"));
        let installed = sibling.join(platform::tool_name("agent"));
        fs::write(&untrusted, "fixture, never executed").unwrap();
        fs::write(&installed, "fixture, never executed").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for path in [&installed, &untrusted] {
                fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
            }
        }
        let root = dunce::canonicalize(inside).unwrap();
        assert!(checked_executable(untrusted, Some(&root)).is_none());
        assert!(checked_executable(installed, Some(&root)).is_some());
    }
}
