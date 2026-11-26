use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::process::{ChildStdin, Stdio};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc,
};
use std::time::Duration;
use tauri::WebviewWindow;

use crate::{
    Result, checked_executable, cli_for_workspace, detail, emit, process_job::ProcessJob,
    profile::Profile, required, scoped_command, workspace::Workspace,
};

pub struct Codex {
    app: WebviewWindow,
    job: ProcessJob,
    input: Mutex<ChildStdin>,
    pending: Mutex<HashMap<u64, mpsc::SyncSender<Result<Value>>>>,
    approvals: Mutex<HashMap<String, Vec<String>>>,
    sequence: AtomicU64,
    pub alive: AtomicBool,
    pub busy: AtomicBool,
    thread: Mutex<Option<ThreadSelection>>,
    active_threads: Arc<Mutex<HashSet<String>>>,
    turn: Mutex<Option<String>>,
}

enum ThreadSelection {
    Writer(ThreadLease),
    Reader(String),
}

const ACTIVE_WRITER: &str =
    "Ce fil Codex est en cours d’utilisation ailleurs. Réessaie après sa fermeture.";

struct ThreadLease {
    id: String,
    active: Arc<Mutex<HashSet<String>>>,
}

impl Drop for ThreadLease {
    fn drop(&mut self) {
        self.active.lock().unwrap().remove(&self.id);
    }
}

impl Codex {
    pub fn start(
        app: WebviewWindow,
        workspace: &Workspace,
        profile: &Profile,
        active_threads: Arc<Mutex<HashSet<String>>>,
        interactive: bool,
    ) -> Result<Arc<Self>> {
        let mut launch = scoped_command(executable(Some(&workspace.root))?, &workspace.root);
        profile.configure(&mut launch, "codex");
        let mut child = launch
            .arg("app-server")
            .current_dir(&workspace.root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("Démarrage de Codex : {error}"))?;
        let job = ProcessJob::for_child(&mut child)
            .map_err(|error| format!("Isolation du processus Codex : {error}"))?;
        let input = child.stdin.take().ok_or("Entrée Codex indisponible.")?;
        let output = child.stdout.take().ok_or("Sortie Codex indisponible.")?;
        let instance = Arc::new(Self {
            app,
            job,
            input: Mutex::new(input),
            pending: Mutex::default(),
            approvals: Mutex::default(),
            sequence: AtomicU64::new(0),
            alive: AtomicBool::new(true),
            busy: AtomicBool::new(false),
            thread: Mutex::default(),
            active_threads,
            turn: Mutex::default(),
        });
        let client = instance.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(output)
                .lines()
                .map_while(std::result::Result::ok)
            {
                if !client.alive.load(Ordering::Acquire) {
                    break;
                }
                if let Ok(message) = serde_json::from_str(&line) {
                    client.receive(message);
                }
            }
            if client.alive.swap(false, Ordering::AcqRel) && interactive {
                emit(
                    &client.app,
                    json!({"type": "codex-disconnected", "text": "Le processus Codex s’est arrêté."}),
                );
            }
            client.busy.store(false, Ordering::Release);
            client.job.stop();
            let _ = child.wait();
            client.thread.lock().unwrap().take();
            for (_, sender) in client.pending.lock().unwrap().drain() {
                let _ = sender.send(Err("Le processus Codex s’est arrêté.".into()));
            }
        });

        let handshake = instance.rpc("initialize", json!({
            "clientInfo": { "name": "svlight", "title": "SVLight", "version": env!("CARGO_PKG_VERSION") }
        })).and_then(|_| instance.send(&json!({"method": "initialized"})));
        if let Err(error) = handshake {
            instance.close();
            return Err(error);
        }
        Ok(instance)
    }

    fn send(&self, message: &Value) -> Result<()> {
        let mut input = self.input.lock().unwrap();
        serde_json::to_writer(&mut *input, message).map_err(detail)?;
        input
            .write_all(b"\n")
            .and_then(|_| input.flush())
            .map_err(detail)
    }

    fn rpc(&self, method: &str, params: Value) -> Result<Value> {
        let id = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let (sender, receiver) = mpsc::sync_channel(1);
        self.pending.lock().unwrap().insert(id, sender);
        let result = self
            .send(&json!({"id": id, "method": method, "params": params}))
            .and_then(|_| {
                receiver
                    .recv_timeout(Duration::from_secs(30))
                    .map_err(|_| format!("Délai dépassé pour Codex ({method})."))?
            });
        self.pending.lock().unwrap().remove(&id);
        result
    }

    fn receive(&self, mut message: Value) {
        let method_value = message["method"].take();
        let method = method_value.as_str().unwrap_or_default();
        if method.is_empty() {
            if let Some(id) = message["id"].as_u64()
                && let Some(sender) = self.pending.lock().unwrap().remove(&id)
            {
                let result = match message["error"]["message"].as_str() {
                    Some(error) => Err(error.to_owned()),
                    None => Ok(message["result"].take()),
                };
                let _ = sender.send(result);
            }
            return;
        }

        if let Some(id) = message["params"]["threadId"].as_str()
            && self.thread_id().as_deref() != Some(id)
        {
            if !message["id"].is_null() {
                // A detached thread must not leave a permission request waiting.
                let _ = self.send(&json!({"id": message["id"], "error": {
                    "code": -32601, "message": "Fil inactif dans cette fenêtre"
                }}));
            }
            return;
        }

        if !message["id"].is_null() {
            if matches!(
                method,
                "item/commandExecution/requestApproval" | "item/fileChange/requestApproval"
            ) {
                let mut decisions = vec!["accept".into(), "decline".into(), "cancel".into()];
                if method == "item/fileChange/requestApproval"
                    || message["params"]["networkApprovalContext"].is_null()
                {
                    decisions.push("acceptForSession".into());
                }
                if let Some(offered) = message["params"]["availableDecisions"].as_array() {
                    decisions.retain(|decision| offered.iter().any(|value| value == decision));
                }
                message["params"]["vslightDecisions"] = json!(decisions);
                self.approvals
                    .lock()
                    .unwrap()
                    .insert(message["id"].to_string(), decisions);
            } else {
                let _ = self.send(&json!({"id": message["id"], "error": {
                    "code": -32601, "message": "Interaction indisponible dans SVLight"
                }}));
                emit(
                    &self.app,
                    json!({"type": "codex-error", "text": format!("Interaction indisponible : {method}")}),
                );
                return;
            }
        }

        match method {
            "turn/started" => {
                *self.turn.lock().unwrap() =
                    message["params"]["turn"]["id"].as_str().map(str::to_owned);
                message["params"]["turn"]["items"] = Value::Null;
            }
            "turn/completed" => {
                *self.turn.lock().unwrap() = None;
                self.approvals.lock().unwrap().clear();
                self.busy.store(false, Ordering::Release);
                message["params"]["turn"]["items"] = Value::Null;
            }
            "serverRequest/resolved" => {
                self.approvals
                    .lock()
                    .unwrap()
                    .remove(&message["params"]["requestId"].to_string());
            }
            "item/completed" => match message["params"]["item"]["type"].as_str() {
                Some("commandExecution") => {
                    shorten(&mut message["params"]["item"]["aggregatedOutput"], 8192)
                }
                Some("fileChange") => {
                    if let Some(changes) = message["params"]["item"]["changes"].as_array_mut() {
                        for change in changes {
                            *change = json!({ "path": change["path"] });
                        }
                    }
                }
                Some("reasoning") => {
                    let item = &mut message["params"]["item"];
                    let Some(summary) = reasoning_summary(item) else {
                        return;
                    };
                    *item = json!({"id": item["id"], "type": "reasoning", "summary": summary});
                }
                Some(
                    "agentMessage"
                    | "contextCompaction"
                    | "collabAgentToolCall"
                    | "subAgentActivity",
                ) => {}
                _ => return,
            },
            "item/started"
                if matches!(
                    message["params"]["item"]["type"].as_str(),
                    Some("collabAgentToolCall" | "subAgentActivity")
                ) => {}
            "turn/diff/updated" => shorten(&mut message["params"]["diff"], 512_000),
            "item/agentMessage/delta"
            | "item/commandExecution/requestApproval"
            | "item/fileChange/requestApproval"
            | "item/autoApprovalReview/started"
            | "item/autoApprovalReview/completed"
            | "error" => {}
            _ => return,
        }
        message["method"] = method_value;
        emit(&self.app, json!({"type": "codex", "message": message}));
    }

    pub fn prompt(&self, workspace: &Workspace, body: &Value) -> Result<Value> {
        let text = required(body, "text")?;
        if text.trim().is_empty() || text.len() > 100_000 {
            return Err("Message invalide.".into());
        }
        self.exclusive(true, || {
            if let Some(expected) = body["expectedSessionId"].as_str()
                && self
                    .thread_id()
                    .or_else(|| self.observed_thread())
                    .as_deref()
                    != Some(expected)
            {
                return Err("Le fil destinataire a changé.".into());
            }
            let id = if let Some(id) = self.thread_id() {
                id
            } else if let Some(id) = self.observed_thread().or_else(|| saved_thread(workspace)) {
                self.resume(workspace, &id, false, false)?;
                id
            } else {
                let result = self.rpc(
                    "thread/start",
                    json!({
                        "cwd": workspace.root, "model": body["model"]
                    }),
                )?;
                let id = required(&result["thread"], "id")?.to_owned();
                self.select_thread(workspace, self.lease(&id)?)?;
                id
            };
            self.rpc(
                "turn/start",
                json!({
                    "threadId": id,
                    "model": body["model"],
                    "effort": body["effort"],
                    "approvalsReviewer": match body["reviewer"].as_str() {
                        Some("auto_review") => "auto_review",
                        _ => "user",
                    },
                    "serviceTierForTurn": body["speed"].as_str().unwrap_or("default"),
                    "input": [{ "type": "text", "text": text, "text_elements": [] }]
                }),
            )?;
            Ok(json!({ "id": id }))
        })
    }

    fn exclusive(
        &self,
        keep_busy: bool,
        operation: impl FnOnce() -> Result<Value>,
    ) -> Result<Value> {
        if self.busy.swap(true, Ordering::AcqRel) {
            return Err("Attends la fin de l’opération Codex en cours.".into());
        }
        let result = operation();
        if !keep_busy || result.is_err() {
            self.busy.store(false, Ordering::Release);
        }
        result
    }

    fn thread_id(&self) -> Option<String> {
        match self.thread.lock().unwrap().as_ref() {
            Some(ThreadSelection::Writer(lease)) => Some(lease.id.clone()),
            _ => None,
        }
    }

    fn observed_thread(&self) -> Option<String> {
        match self.thread.lock().unwrap().as_ref() {
            Some(ThreadSelection::Reader(id)) => Some(id.clone()),
            _ => None,
        }
    }

    fn lease(&self, id: &str) -> Result<ThreadLease> {
        if !self.active_threads.lock().unwrap().insert(id.to_owned()) {
            return Err(ACTIVE_WRITER.into());
        }
        Ok(ThreadLease {
            id: id.to_owned(),
            active: self.active_threads.clone(),
        })
    }

    fn select_thread(&self, workspace: &Workspace, lease: ThreadLease) -> Result<()> {
        let id = lease.id.clone();
        self.replace_thread(ThreadSelection::Writer(lease))?;
        if let Err(error) = fs::write(&workspace.thread_file, id) {
            emit(
                &self.app,
                json!({"type": "codex-error", "text": format!("Reprise du fil : {error}")}),
            );
        }
        Ok(())
    }

    fn replace_thread(&self, selection: ThreadSelection) -> Result<()> {
        let mut thread = self.thread.lock().unwrap();
        if !self.alive.load(Ordering::Acquire) {
            return Err("Le processus Codex s’est arrêté.".into());
        }
        let previous = thread.replace(selection);
        drop(thread);
        self.unsubscribe(previous);
        Ok(())
    }

    fn unsubscribe(&self, thread: Option<ThreadSelection>) {
        if let Some(ThreadSelection::Writer(thread)) = thread {
            let _ = self.rpc("thread/unsubscribe", json!({"threadId": thread.id}));
        }
    }

    pub fn new_thread(&self, workspace: &Workspace) -> Result<Value> {
        self.exclusive(false, || {
            match fs::remove_file(&workspace.thread_file) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                    return Err(detail(error));
                }
                _ => {}
            }
            let previous = self.thread.lock().unwrap().take();
            self.unsubscribe(previous);
            Ok(Value::Null)
        })
    }

    fn resume(
        &self,
        workspace: &Workspace,
        id: &str,
        archived: bool,
        allow_read_only: bool,
    ) -> Result<(Value, Value, bool)> {
        let already_selected = self.thread_id().as_deref() == Some(id);
        let result = self.rpc(
            "thread/read",
            json!({"threadId": id, "includeTurns": false}),
        )?;
        let cwd = required(&result["thread"], "cwd")?;
        if dunce::canonicalize(cwd).ok().as_deref() != Some(workspace.root.as_path()) {
            return Err("Le fil Codex appartient à un autre dossier de travail.".into());
        }
        let thread = &result["thread"];
        let title = thread["name"]
            .as_str()
            .filter(|name| !name.is_empty())
            .or_else(|| thread["preview"].as_str());
        if already_selected {
            return Ok((thread["model"].clone(), json!(title), false));
        }
        let take_writer = || {
            let lease = self.lease(id)?;
            if archived {
                self.rpc("thread/unarchive", json!({"threadId": id}))?;
            }
            let resume = self.rpc(
                "thread/resume",
                json!({"threadId": id, "cwd": workspace.root, "excludeTurns": true}),
            )?;
            self.select_thread(workspace, lease)?;
            Ok::<_, String>(resume["model"].clone())
        };
        match take_writer() {
            Ok(model) => Ok((model, json!(title), false)),
            Err(error)
                if error == ACTIVE_WRITER || error.contains("already has an active writer") =>
            {
                if allow_read_only && !archived {
                    self.replace_thread(ThreadSelection::Reader(id.to_owned()))?;
                    Ok((thread["model"].clone(), json!(title), true))
                } else {
                    Err(ACTIVE_WRITER.into())
                }
            }
            Err(error) => Err(error),
        }
    }

    pub fn models(&self) -> Result<Value> {
        let mut models = Vec::new();
        let mut cursor = Value::Null;
        loop {
            let mut page = self.rpc("model/list", json!({ "limit": 100, "cursor": cursor }))?;
            if let Some(entries) = page["data"].as_array_mut() {
                models.append(entries);
            }
            let next = page["nextCursor"].take();
            if next.is_null() || next == cursor {
                break;
            }
            cursor = next;
        }
        Ok(json!(models))
    }

    pub fn account(&self) -> Result<Value> {
        let response = self.rpc("account/read", json!({ "refreshToken": false }))?;
        let account = &response["account"];
        Ok(
            json!({ "email": account["email"], "method": account["type"], "connected": !account.is_null() }),
        )
    }

    pub fn sessions(&self, workspace: &Workspace, body: &Value) -> Result<Value> {
        self.rpc(
            "thread/list",
            json!({
                "cwd": workspace.root,
            "sourceKinds": ["cli", "vscode", "appServer", "exec"],
                "currentAccountOnly": true,
                "archived": body["archived"],
                "searchTerm": body["search"],
                "cursor": body["cursor"],
                "limit": 25,
                "sortKey": "updated_at"
            }),
        )
    }

    pub fn open_session(&self, workspace: &Workspace, body: &Value) -> Result<Value> {
        self.exclusive(false, || {
            let id = required(body, "id")?;
            let (model, title, read_only) =
                self.resume(workspace, id, body["archived"] == true, true)?;
            Ok(json!({ "id": id, "model": model, "title": title, "readOnly": read_only }))
        })
    }

    pub fn history(&self, body: &Value) -> Result<Value> {
        let id = self
            .thread_id()
            .or_else(|| self.observed_thread())
            .ok_or("Ouvre d’abord un fil Codex.")?;
        let page = self.rpc(
            "thread/turns/list",
            json!({
                "threadId": id, "itemsView": "full", "limit": 8, "cursor": body["cursor"]
            }),
        )?;
        let mut messages = Vec::new();
        if let Some(turns) = page["data"].as_array() {
            for turn in turns.iter().rev() {
                let Some(items) = turn["items"].as_array() else {
                    continue;
                };
                for item in items {
                    let (role, mut text) = match item["type"].as_str() {
                        Some("userMessage") => {
                            let text = item["content"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .filter_map(|part| part["text"].as_str())
                                .collect::<Vec<_>>()
                                .join("\n");
                            ("user", Value::String(text))
                        }
                        Some("agentMessage") => ("assistant", item["text"].clone()),
                        Some("commandExecution") => ("activity", item["command"].clone()),
                        Some("reasoning") => ("activity", json!(reasoning_summary(item))),
                        Some("contextCompaction") => ("tool", json!("Contexte compacté")),
                        _ => continue,
                    };
                    shorten(&mut text, 32_000);
                    if text.as_str().is_some_and(|text| !text.is_empty()) {
                        messages.push(json!({ "id": item["id"], "role": role, "text": text }));
                    }
                }
            }
        }
        Ok(json!({ "id": id, "messages": messages, "nextCursor": page["nextCursor"] }))
    }

    pub fn compact(&self) -> Result<Value> {
        self.exclusive(true, || {
            let id = self
                .thread_id()
                .ok_or("Ouvre un fil Codex avant de compacter.")?;
            self.rpc("thread/compact/start", json!({"threadId": id}))
        })
    }

    pub fn interrupt(&self) -> Result<Value> {
        let thread = self.thread_id();
        let turn = self.turn.lock().unwrap().clone();
        match (thread, turn) {
            (Some(thread), Some(turn)) => self.rpc(
                "turn/interrupt",
                json!({"threadId": thread, "turnId": turn}),
            ),
            _ => Ok(Value::Null),
        }
    }

    pub fn approve(&self, body: &Value) -> Result<Value> {
        let decision = required(body, "decision")?;
        let key = body["id"].to_string();
        let mut approvals = self.approvals.lock().unwrap();
        if !approvals
            .get(&key)
            .is_some_and(|choices| choices.iter().any(|choice| choice == decision))
        {
            return Err("Cette demande d’autorisation n’est plus disponible.".into());
        }
        self.send(&json!({"id": body["id"], "result": {"decision": decision}}))?;
        approvals.remove(&key);
        Ok(Value::Null)
    }

    pub fn close(&self) {
        if self.alive.swap(false, Ordering::AcqRel) {
            self.job.stop();
        }
    }
}

pub fn saved_thread(workspace: &Workspace) -> Option<String> {
    fs::read_to_string(&workspace.thread_file)
        .ok()
        .map(|text| text.trim().to_owned())
        .filter(|id| !id.is_empty())
}

fn reasoning_summary(item: &Value) -> Option<String> {
    let summary = item["summary"]
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join("\n\n");
    if summary.is_empty() {
        return None;
    }
    Some(format!(
        "Résumé de réflexion\n{}",
        &summary[..summary.floor_char_boundary(8192)]
    ))
}

fn shorten(value: &mut Value, limit: usize) {
    if let Some(text) = value.as_str()
        && text.len() > limit
    {
        let end = text.floor_char_boundary(limit);
        *value = Value::String(format!("{}\n[sortie tronquée]", &text[..end]));
    }
}

pub(crate) fn executable(workspace: Option<&std::path::Path>) -> Result<std::path::PathBuf> {
    if let Some(explicit) = std::env::var_os("VSLIGHT_CODEX") {
        return checked_executable(explicit, workspace)
            .ok_or_else(|| "Chemin Codex invalide ou situé dans le dossier de travail.".into());
    }
    cli_for_workspace("codex", workspace)
        .or_else(|| checked_executable(vscode_codex()?, workspace))
        .ok_or_else(|| "Codex est introuvable. Installe sa CLI ou renseigne VSLIGHT_CODEX.".into())
}

fn vscode_codex() -> Option<std::path::PathBuf> {
    let extensions = crate::platform::home_directory()?
        .join(".vscode")
        .join("extensions");
    let architecture = crate::platform::vscode_target();
    fs::read_dir(extensions)
        .ok()?
        .filter_map(std::result::Result::ok)
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("openai.chatgpt-")
        })
        .map(|entry| {
            entry
                .path()
                .join("bin")
                .join(architecture)
                .join(crate::platform::tool_name("codex"))
        })
        .filter_map(|path| Some((path.metadata().ok()?.modified().ok()?, path)))
        .max_by_key(|(modified, _)| *modified)
        .map(|(_, path)| path)
}
