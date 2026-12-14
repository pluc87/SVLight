use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, BufRead, BufReader};
use std::process::{ChildStdin, Stdio};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc,
};
use std::time::{Duration, Instant};
use tauri::WebviewWindow;

use crate::{
    Result, checked_executable, cli_for_workspace, detail, emit, process_job::ProcessJob,
    profile::Profile, required, scoped_command, workspace::Workspace,
};

pub struct Codex {
    app: WebviewWindow,
    pub connection: Option<String>,
    job: Arc<ProcessJob>,
    input: Mutex<ChildStdin>,
    pending: Mutex<HashMap<u64, mpsc::SyncSender<Result<Value>>>>,
    approvals: Mutex<HashMap<String, Vec<String>>>,
    editor_threads: Mutex<HashMap<String, EditorThread>>,
    sequence: AtomicU64,
    initialized: AtomicBool,
    pub alive: AtomicBool,
    pub busy: AtomicBool,
    thread: Mutex<Option<ThreadSelection>>,
    active_threads: Arc<Mutex<HashSet<String>>>,
    turn: Mutex<Option<String>>,
}

struct EditorThread {
    answer: Option<String>,
    turn: Option<String>,
    result: mpsc::SyncSender<Result<String>>,
}

enum ThreadSelection {
    Writer(ThreadLease),
    Reader(String),
}

const ACTIVE_WRITER: &str =
    "Ce fil Codex est en cours d’utilisation ailleurs. Réessaie après sa fermeture.";
const OVERSIZED_REPLY: &str = "Réponse Codex trop volumineuse.";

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
        connection: Option<String>,
        slot: crate::agent_slots::AgentSlot,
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
            connection,
            job: Arc::new(job),
            input: Mutex::new(input),
            pending: Mutex::default(),
            approvals: Mutex::default(),
            editor_threads: Mutex::default(),
            sequence: AtomicU64::new(0),
            initialized: AtomicBool::new(false),
            alive: AtomicBool::new(true),
            busy: AtomicBool::new(false),
            thread: Mutex::default(),
            active_threads,
            turn: Mutex::default(),
        });
        let client = instance.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(output);
            let mut line = Vec::new();
            let mut reason = None;
            while client.alive.load(Ordering::Acquire) {
                match crate::process_job::read_agent_line(&mut reader, &mut line) {
                    Ok(false) => break,
                    Ok(true) => {
                        if let Ok(message) = serde_json::from_slice(&line) {
                            client.receive(message);
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                        let id = large_reply_id(&line);
                        let complete = line.last() == Some(&b'\n');
                        line = Vec::new();
                        if !complete && let Err(error) = reader.skip_until(b'\n') {
                            reason = Some(detail(error));
                            break;
                        }
                        if let Some(id) = id {
                            if let Some(sender) = client.pending.lock().unwrap().remove(&id) {
                                let _ = sender.send(Err(OVERSIZED_REPLY.into()));
                            }
                            continue;
                        }
                        reason = Some(OVERSIZED_REPLY.into());
                        break;
                    }
                    Err(error) => {
                        reason = Some(detail(error));
                        break;
                    }
                }
                if line.capacity() > 1024 * 1024 {
                    line = Vec::new();
                }
            }
            let disconnected = client.alive.swap(false, Ordering::AcqRel);
            client.busy.store(false, Ordering::Release);
            let exit_code = child
                .try_wait()
                .ok()
                .flatten()
                .and_then(|status| status.code());
            client.job.stop();
            let _ = child.wait();
            client.thread.lock().unwrap().take();
            drop(slot);
            client.editor_threads.lock().unwrap().clear();
            let failure = match (reason, exit_code) {
                (Some(reason), _) => format!("Le canal Codex a été fermé. {reason}"),
                (None, Some(code)) => format!("Le processus Codex s’est arrêté (code {code})."),
                (None, None) => "Le processus Codex s’est arrêté.".into(),
            };
            if disconnected {
                client.event(json!({"type": "codex-disconnected", "text": failure}));
            }
            for (_, sender) in client.pending.lock().unwrap().drain() {
                let _ = sender.send(Err(failure.clone()));
            }
        });

        Ok(instance)
    }

    pub fn initialize(&self) -> Result<()> {
        let handshake = self.rpc("initialize", json!({
            "clientInfo": { "name": "svlight", "title": "SVLight", "version": env!("CARGO_PKG_VERSION") }
        })).and_then(|_| self.send(&json!({"method": "initialized"})));
        if let Err(error) = handshake {
            self.close();
            return Err(error);
        }
        if !self.alive.load(Ordering::Acquire) {
            return Err("Le processus Codex s’est arrêté.".into());
        }
        self.initialized.store(true, Ordering::Release);
        Ok(())
    }

    pub fn require_ready(&self) -> Result<()> {
        if !self.alive.load(Ordering::Acquire) {
            return Err("Le processus Codex s’est arrêté.".into());
        }
        if !self.initialized.load(Ordering::Acquire) {
            return Err("Attends la fin du démarrage de Codex.".into());
        }
        Ok(())
    }

    fn event(&self, mut event: Value) {
        if let Some(connection) = &self.connection {
            event["connection"] = json!(connection);
            emit(&self.app, event);
        }
    }

    fn send(&self, message: &Value) -> Result<()> {
        crate::process_job::write_agent_line(&self.job, &self.input, message).map_err(detail)
    }

    fn rpc(&self, method: &str, params: Value) -> Result<Value> {
        let id = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let (sender, receiver) = mpsc::sync_channel(1);
        {
            let mut pending = self.pending.lock().unwrap();
            if !self.alive.load(Ordering::Acquire) {
                return Err("Le processus Codex s’est arrêté.".into());
            }
            pending.insert(id, sender);
        }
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
        let Some(fields) = message.as_object_mut() else {
            return;
        };
        let method_value = fields.remove("method").unwrap_or_default();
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

        if let Some(thread) = message["params"]["threadId"].as_str()
            && self.editor_event(thread, method, &message)
        {
            return;
        }
        let turn_event = matches!(method, "turn/started" | "turn/completed");
        if turn_event && !message["params"]["turn"].is_object() {
            self.event(json!({"type": "codex-error", "text": "Codex a renvoyé un état de tour illisible."}));
            self.job.stop();
            return;
        }
        if !message["params"].is_object() {
            if !message["id"].is_null() {
                let _ = self.send(&json!({"id": message["id"], "error": {
                    "code": -32602, "message": "Paramètres Codex invalides"
                }}));
            }
            return;
        }
        let thread = self.thread_id();
        if turn_event && message["params"]["threadId"].is_null() {
            let turn = message["params"]["turn"]["id"].as_str();
            if thread.is_none()
                || turn.is_none()
                || (method == "turn/completed" && self.turn.lock().unwrap().as_deref() != turn)
            {
                return;
            }
            message["params"]["threadId"] = json!(thread);
        }
        if let Some(id) = message["params"]["threadId"].as_str()
            && thread.as_deref() != Some(id)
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
                if decisions.is_empty() {
                    let reason = "Aucune option proposée par Codex n’est prise en charge.";
                    let _ = self.send(&json!({"id": message["id"], "error": {
                        "code": -32602, "message": reason
                    }}));
                    self.event(json!({"type": "codex-error", "text": reason}));
                    return;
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
                self.event(json!({"type": "codex-error", "text": format!("Interaction indisponible : {method}")}));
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
        self.event(json!({"type": "codex", "message": message}));
    }

    fn editor_event(&self, thread: &str, method: &str, message: &Value) -> bool {
        let mut runs = self.editor_threads.lock().unwrap();
        let Some(run) = runs.get_mut(thread) else {
            return false;
        };
        let params = &message["params"];
        if !message["id"].is_null() {
            drop(runs);
            let _ = self.send(&json!({"id":message["id"],"error":{"code":-32601,
                "message":"Cette action de l’éditeur ne demande aucune autorisation."}}));
            return true;
        }
        match method {
            "turn/started" => run.turn = params["turn"]["id"].as_str().map(str::to_owned),
            "item/completed" if params["item"]["type"] == "agentMessage" => {
                run.answer = params["item"]["text"]
                    .as_str()
                    .filter(|text| text.len() <= 400_000)
                    .map(str::to_owned);
            }
            "turn/completed" => {
                let result = if params["turn"]["status"] == "completed" {
                    run.answer
                        .take()
                        .ok_or_else(|| "Codex n’a pas renvoyé de réponse exploitable.".into())
                } else {
                    Err(params["turn"]["error"]["message"]
                        .as_str()
                        .unwrap_or("L’action Codex a été interrompue.")
                        .into())
                };
                let _ = run.result.try_send(result);
            }
            _ => {}
        }
        true
    }

    pub fn editor_action(
        &self,
        scratch: &std::path::Path,
        request: &Value,
        action: &crate::editor_action::EditorAction,
    ) -> Result<Value> {
        self.require_ready()?;
        let (prompt, model) = crate::editor_action::validate(request)?;
        if action.cancelled() {
            return Err("Action annulée.".into());
        }
        let model = (!model.is_empty()).then_some(model);
        let result = self.rpc(
            "thread/start",
            json!({
                "cwd":scratch, "ephemeral":true, "model":model,
                "sandbox":"read-only", "approvalPolicy":"never"
            }),
        )?;
        let thread = required(&result["thread"], "id")?.to_owned();
        let (send, receive) = mpsc::sync_channel(1);
        self.editor_threads.lock().unwrap().insert(
            thread.clone(),
            EditorThread {
                answer: None,
                turn: None,
                result: send,
            },
        );
        let outcome = (|| {
            if action.cancelled() {
                return Err("Action annulée.".into());
            }
            let result = self.rpc("turn/start", json!({
                "threadId":thread, "cwd":scratch, "model":model, "approvalPolicy":"never",
                "effort":request["effort"],
                "sandboxPolicy":{"type":"readOnly","networkAccess":false},
                "outputSchema":serde_json::from_str::<Value>(crate::editor_action::SCHEMA).map_err(detail)?,
                "input":[{"type":"text","text":prompt,"text_elements":[]}]
            }))?;
            if let Some(run) = self.editor_threads.lock().unwrap().get_mut(&thread)
                && run.turn.is_none()
            {
                run.turn = result["turn"]["id"].as_str().map(str::to_owned);
            }
            let deadline = Instant::now() + Duration::from_secs(120);
            loop {
                if action.cancelled() || Instant::now() >= deadline {
                    return Err(if action.cancelled() {
                        "Action annulée."
                    } else {
                        "Délai dépassé pour l’action Codex."
                    }
                    .into());
                }
                match receive.recv_timeout(Duration::from_millis(100)) {
                    Ok(result) => {
                        return result.and_then(|text| crate::editor_action::decode_answer(&text));
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        return Err("Le processus Codex s’est arrêté.".into());
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                }
            }
        })();
        let run = self.editor_threads.lock().unwrap().remove(&thread);
        if outcome.is_err()
            && let Some(turn) = run.and_then(|run| run.turn)
        {
            let _ = self.rpc("turn/interrupt", json!({"threadId":thread,"turnId":turn}));
        }
        let _ = self.rpc("thread/unsubscribe", json!({"threadId":thread}));
        outcome.map(|text| json!({"text":text}))
    }

    pub fn prompt(&self, workspace: &Workspace, body: &Value) -> Result<Value> {
        let text = required(body, "text")?;
        let image = crate::image_preview::prompt_image(body)?;
        if (text.trim().is_empty() && image.is_none()) || text.len() > 100_000 {
            return Err("Message invalide.".into());
        }
        let mut input = Vec::new();
        if !text.is_empty() {
            input.push(json!({"type":"text", "text":text, "text_elements":[]}));
        }
        if image.is_some() {
            input.push(json!({"type":"image", "url":body["image"]}));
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
                self.start_thread(workspace, &body["model"])?
            };
            let (policy, reviewer, sandbox) = match body["reviewer"].as_str().unwrap_or("user") {
                "user" => ("on-request", "user", "workspaceWrite"),
                "auto_review" => ("on-request", "auto_review", "workspaceWrite"),
                "read-only" => ("never", "user", "readOnly"),
                "workspace-write" => ("never", "user", "workspaceWrite"),
                _ => return Err("Mode d’autorisation Codex inconnu.".into()),
            };
            let result = self.rpc(
                "turn/start",
                json!({
                    "threadId": id,
                    "cwd": workspace.root,
                    "model": body["model"],
                    "effort": body["effort"],
                    "approvalPolicy": policy,
                    "approvalsReviewer": reviewer,
                    "sandboxPolicy": {"type": sandbox, "networkAccess": false},
                    "serviceTierForTurn": body["speed"].as_str().unwrap_or("default"),
                    "input": input
                }),
            )?;
            Ok(json!({ "id": id, "turnId": result["turn"]["id"] }))
        })
    }

    pub fn steer(&self, body: &Value) -> Result<Value> {
        let text = required(body, "text")?;
        if text.trim().is_empty() || text.len() > 100_000 {
            return Err("Message invalide.".into());
        }
        let expected = required(body, "turnId")?;
        let thread = self.thread_id().ok_or("Aucun fil Codex en écriture.")?;
        if self.turn.lock().unwrap().as_deref() != Some(expected) {
            return Err("Ce tour Codex est terminé. Renvoie l’instruction dans le fil.".into());
        }
        self.rpc(
            "turn/steer",
            json!({
                "threadId": thread,
                "expectedTurnId": expected,
                "input": [{"type":"text","text":text,"text_elements":[]}]
            }),
        )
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
            self.event(json!({"type": "codex-error", "text": format!("Reprise du fil : {error}")}));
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

    fn start_thread(&self, workspace: &Workspace, model: &Value) -> Result<String> {
        let result = self.rpc(
            "thread/start",
            json!({"cwd": workspace.root, "model": model}),
        )?;
        let id = required(&result["thread"], "id")?.to_owned();
        self.select_thread(workspace, self.lease(&id)?)?;
        Ok(id)
    }

    pub fn prepare_thread(&self, workspace: &Workspace, body: &Value) -> Result<Value> {
        self.exclusive(false, || {
            if self.thread_id().is_some()
                || self.observed_thread().is_some()
                || saved_thread(workspace).is_some()
            {
                return Err("Cet onglet Codex est déjà associé à un fil.".into());
            }
            let id = self.start_thread(workspace, &Value::Null)?;
            let title: String = body["title"]
                .as_str()
                .unwrap_or_default()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(140)
                .collect();
            if !title.is_empty() {
                // Naming a prepared thread persists its rollout before the first prompt.
                let _ = self.rpc("thread/name/set", json!({"threadId": id, "name": title}));
            }
            Ok(json!({"id": id}))
        })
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
        let mut cursor = None;
        let mut seen = HashSet::new();
        for _ in 0..20 {
            let mut page = self.rpc("model/list", json!({ "limit": 100, "cursor": cursor }))?;
            if let Some(entries) = page["data"].as_array_mut() {
                models.extend(entries.drain(..).take(100));
            }
            let Some(next) = page["nextCursor"].as_str().filter(|next| !next.is_empty()) else {
                break;
            };
            if !seen.insert(next.to_owned()) {
                break;
            }
            cursor = Some(next.to_owned());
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

    pub fn usage(&self) -> Result<Value> {
        let data = self.rpc("account/rateLimits/read", json!({}))?;
        Ok(json!({"limits":data["rateLimits"],"buckets":data["rateLimitsByLimitId"]}))
    }

    pub fn sessions(&self, workspace: &Workspace, body: &Value) -> Result<Value> {
        let external_exec = body["worktree"].is_string() && body["externalExec"] == true;
        if body["archived"] != true
            && let Some(id) = body["search"].as_str().filter(|id| {
                id.len() == 36
                    && id.bytes().enumerate().all(|(index, byte)| {
                        if matches!(index, 8 | 13 | 18 | 23) {
                            byte == b'-'
                        } else {
                            byte.is_ascii_hexdigit()
                        }
                    })
            })
        {
            let response = self.rpc("thread/read", json!({"threadId":id, "includeTurns":false}))?;
            let thread = &response["thread"];
            if thread["cwd"]
                .as_str()
                .and_then(|cwd| dunce::canonicalize(cwd).ok())
                .as_deref()
                == Some(workspace.root.as_path())
            {
                return Ok(json!({"data":[thread], "nextCursor":null}));
            }
            return Ok(json!({"data":[], "nextCursor":null}));
        }
        self.rpc(
            "thread/list",
            json!({
                "cwd": workspace.root,
                "sourceKinds": if external_exec { &["exec"][..] } else { &["cli", "vscode", "appServer", "exec"][..] },
                "currentAccountOnly": !external_exec,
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
        let request = |limit, items_view| {
            self.rpc(
                "thread/turns/list",
                json!({
                    "threadId": id, "itemsView": items_view, "limit": limit, "cursor": body["cursor"]
                }),
            )
        };
        let (page, condensed) = match request(8, "summary") {
            Err(error) if error == OVERSIZED_REPLY => match request(1, "summary") {
                Err(error) if error == OVERSIZED_REPLY => (request(1, "notLoaded")?, true),
                result => (result?, false),
            },
            result => (result?, false),
        };
        let turns = page["data"].as_array().map_or(&[][..], Vec::as_slice);
        let messages = Self::history_messages(turns.iter().rev());
        Ok(
            json!({ "id": id, "messages": messages, "nextCursor": page["nextCursor"], "condensed": condensed }),
        )
    }

    fn history_messages<'a>(turns: impl Iterator<Item = &'a Value>) -> Vec<Value> {
        let mut messages = Vec::new();
        for turn in turns {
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
                let image = role == "user"
                    && item["content"].as_array().is_some_and(|parts| {
                        parts.iter().any(|part| {
                            matches!(
                                part["type"].as_str(),
                                Some("image" | "localImage" | "local_image")
                            )
                        })
                    });
                shorten(&mut text, 32_000);
                if image || text.as_str().is_some_and(|text| !text.is_empty()) {
                    let timestamp = item
                        .get("createdAt")
                        .filter(|value| !value.is_null())
                        .unwrap_or_else(|| {
                            if role == "user" {
                                &turn["startedAt"]
                            } else {
                                &turn["completedAt"]
                            }
                        });
                    messages.push(json!({ "id": item["id"], "turnId": turn["id"], "role": role, "text": text, "timestamp": timestamp, "image":image }));
                }
            }
        }
        messages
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
        if self.connection.as_deref() != Some(required(body, "connection")?) {
            return Err("Cette autorisation appartient à une ancienne connexion.".into());
        }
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

// The app-server serializes reply envelopes as {"id":N,"result":…} or
// {"id":N,"error":…}. A server request may also have an id and carries "method".
fn large_reply_id(line: &[u8]) -> Option<u64> {
    let prefix = line.get(..line.len().min(96))?.strip_prefix(b"{\"id\":")?;
    let comma = prefix.iter().position(|byte| *byte == b',')?;
    let field = &prefix[comma + 1..];
    if !field.starts_with(b"\"result\":") && !field.starts_with(b"\"error\":") {
        return None;
    }
    std::str::from_utf8(&prefix[..comma]).ok()?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::large_reply_id;

    #[test]
    fn identifies_large_replies_without_confusing_server_requests() {
        assert_eq!(large_reply_id(br#"{"id":63,"result":{"data":["#), Some(63));
        assert_eq!(large_reply_id(br#"{"id":7,"error":{"message":"#), Some(7));
        assert_eq!(
            large_reply_id(br#"{"id":63,"method":"item/fileChange/requestApproval""#),
            None
        );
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
