#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod acp;
mod agent_worktree;
mod codex;
mod editor_action;
mod file_watch;
mod git_conflicts;
mod git_review;
mod git_workflow;
mod image_preview;
mod ipc;
mod local_history;
mod lsp;
mod notebook;
mod platform;
mod process_job;
mod profile;
mod project_replace;
mod project_tasks;
mod runtime_routes;
mod terminal;
mod turn_review;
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
    atomic::{AtomicU64, Ordering},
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
    workspace: Option<Workspace>,
    initial_reference: Option<Value>,
    initial_agent: Option<String>,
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
    acp: HashMap<&'static str, Arc<Acp>>,
    closed: bool,
}

impl WindowState {
    fn stop(&mut self) {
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
    data: PathBuf,
    next_window: AtomicU64,
    windows: Mutex<HashMap<String, Arc<Mutex<WindowState>>>>,
    active_threads: Arc<Mutex<HashSet<String>>>,
    active_acp_sessions: Arc<Mutex<HashSet<String>>>,
    turn_activity: turn_review::TurnActivity,
    editor_writes: Mutex<()>,
    worktree_windows: Mutex<()>,
}

impl Desktop {
    fn workspace_info(&self, workspace: &Workspace) -> Value {
        let mut info = workspace.info();
        info["trusted"] = Value::Bool(workspace.trusted(&self.data));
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

    fn create_window(
        &self,
        app: &AppHandle,
        initial: Option<Workspace>,
        reference: Option<Value>,
        profile: Profile,
        initial_agent: Option<String>,
    ) -> Result<()> {
        let index = self.next_window.fetch_add(1, Ordering::Relaxed);
        let label = if index == 0 {
            "main".into()
        } else {
            format!("workspace-{index}")
        };
        let title = window_title(initial.as_ref(), &label);
        let state = WindowState {
            workspace: initial.map(|workspace| workspace.for_window(&label)),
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
            .on_navigation(|url| {
                matches!(
                    (url.scheme(), url.host_str()),
                    ("http", Some("tauri.localhost")) | ("tauri", Some("localhost"))
                )
            })
            .devtools(cfg!(debug_assertions));
        if let Err(error) = builder.build() {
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
                state.stop();
                if let Err(error) = window.destroy() {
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
                self.create_window(window.app_handle(), workspace, None, profile, None)?;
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
                let workspace = workspace.for_window(window.label());
                let mut state = window_state.lock().unwrap();
                if state.closed {
                    return Err("Fenêtre fermée.".into());
                }
                remember_workspace(&self.data, &workspace.root).map_err(detail)?;
                state.stop();
                let info = self.workspace_info(&workspace);
                state.file_watch = None;
                let _ = window.set_title(&window_title(Some(&workspace), window.label()));
                state.workspace = Some(workspace);
                return Ok(info);
            }
            _ => {}
        }

        let mut state = window_state.lock().unwrap();
        if state.closed {
            return Err("Fenêtre fermée.".into());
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
            if profile.id != state.profile.id {
                state.stop();
                state.profile = profile;
            }
            return Ok(Value::Null);
        }
        let profile = state.profile.clone();
        let mut workspace = state
            .workspace
            .clone()
            .ok_or("Ouvre d’abord un dossier de travail.")?;
        if route == "workspace/trust" {
            drop(state);
            return self.change_trust(&window, &workspace, body["trusted"] == true);
        }
        let trusted = workspace.trusted(&self.data);
        ipc::authorize(route, trusted)?;
        if route == "file/open-reference" {
            drop(state);
            let file = workspace
                .reference_path(required(body, "name")?, body["from"].as_str(), trusted)
                .map_err(|error| {
                    if trusted {
                        error
                    } else {
                        "Le fichier du lien est indisponible dans ce dossier.".into()
                    }
                })?;
            if let Ok(name) = workspace.reference_name(&file) {
                return Ok(serde_json::json!({ "name": name }));
            }
            let approved = window
                .dialog()
                .message(format!(
                    "Ouvrir ce fichier hors du dossier courant dans une nouvelle fenêtre ?\n\n{}",
                    file.display()
                ))
                .title("Ouvrir le fichier")
                .buttons(MessageDialogButtons::OkCancel)
                .blocking_show();
            if approved {
                let parent = file.parent().ok_or("Dossier du fichier introuvable.")?;
                let destination = Workspace::open(parent, &self.data)?;
                let name = destination.reference_name(&file)?;
                let reference = serde_json::json!({
                    "name": name, "line": body["line"].as_u64(), "column": body["column"].as_u64()
                });
                self.create_window(
                    window.app_handle(),
                    Some(destination),
                    Some(reference),
                    Profile::default(),
                    None,
                )?;
            }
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
            if !workspace.git_enabled {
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
        if !profile.id.is_empty() {
            workspace = workspace.for_window(&format!("{}.profile-{}", window.label(), profile.id));
        }
        if ipc::workspace_operation(route) {
            if matches!(
                route,
                "save" | "files/create" | "history/restore" | "replace/apply"
            ) {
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
    tauri::async_runtime::spawn_blocking(move || desktop.request(window, &route, &params, &body))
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

fn cli_for_workspace(name: &str, workspace: Option<&Path>) -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mut directories: Vec<_> = std::env::split_paths(&path)
        .filter(|path| path.is_absolute())
        .collect();
    directories.extend(platform::cli_directories());
    let names = platform::cli_names(name);
    directories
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
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data = std::env::var_os("VSLIGHT_DATA_DIR")
                .map(PathBuf::from)
                .unwrap_or(app.path().app_local_data_dir()?);
            fs::create_dir_all(&data)?;
            let path = std::env::args_os()
                .skip(1)
                .find(|arg| !arg.to_string_lossy().starts_with('-'))
                .map(PathBuf::from)
                .or_else(|| {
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
            let desktop = Arc::new(Desktop {
                data,
                next_window: AtomicU64::new(0),
                windows: Mutex::default(),
                active_threads: Arc::default(),
                active_acp_sessions: Arc::default(),
                turn_activity: Default::default(),
                editor_writes: Mutex::default(),
                worktree_windows: Mutex::default(),
            });
            app.manage(desktop.clone());
            desktop
                .create_window(app.handle(), initial, None, Profile::default(), None)
                .map_err(std::io::Error::other)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                let desktop = window.state::<Arc<Desktop>>();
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
