use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{ChildStdin, Stdio};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc,
};
use std::time::Duration;
use tauri::WebviewWindow;

use crate::{
    Result, checked_executable, cli_for_workspace, detail, emit, managed_cli,
    process_job::ProcessJob, profile::Profile, required, scoped_command, workspace::Workspace,
};

type Reply = mpsc::SyncSender<Result<Value>>;

#[derive(Clone, Copy, PartialEq)]
pub enum Agent {
    Vibe,
    OpenCode,
    Claude,
}

impl Agent {
    pub fn key(self) -> &'static str {
        match self {
            Self::Vibe => "vibe",
            Self::OpenCode => "opencode",
            Self::Claude => "claude",
        }
    }
}

pub struct Acp {
    window: WebviewWindow,
    interactive: bool,
    agent: Agent,
    job: ProcessJob,
    stdin: Mutex<ChildStdin>,
    sequence: AtomicU64,
    pending: Mutex<HashMap<u64, Reply>>,
    approvals: Mutex<HashMap<String, (Value, Vec<String>)>>,
    session: Mutex<Option<SessionLease>>,
    children: Mutex<HashMap<String, String>>,
    active_sessions: Arc<Mutex<HashSet<String>>>,
    busy: AtomicBool,
    pub alive: AtomicBool,
}

struct SessionLease {
    id: String,
    key: String,
    active: Arc<Mutex<HashSet<String>>>,
}

impl Drop for SessionLease {
    fn drop(&mut self) {
        self.active.lock().unwrap().remove(&self.key);
    }
}

impl Acp {
    pub fn start(
        agent: Agent,
        window: WebviewWindow,
        workspace: &Workspace,
        profile: &Profile,
        active_sessions: Arc<Mutex<HashSet<String>>>,
        interactive: bool,
    ) -> Result<Arc<Self>> {
        let (variable, binary) = match agent {
            Agent::Vibe => ("VSLIGHT_VIBE_ACP", "vibe-acp"),
            Agent::OpenCode => ("VSLIGHT_OPENCODE", "opencode"),
            Agent::Claude => ("VSLIGHT_CLAUDE_ACP", "claude-agent-acp"),
        };
        let executable = if let Some(explicit) = std::env::var_os(variable) {
            checked_executable(explicit, Some(&workspace.root))
        } else {
            cli_for_workspace(binary, Some(&workspace.root))
                .or_else(|| (agent == Agent::Claude).then(local_claude_adapter).flatten())
        }.ok_or_else(|| {
                if agent == Agent::Claude {
                    "Adaptateur Claude ACP introuvable. Lance npm run claude:install ou renseigne VSLIGHT_CLAUDE_ACP.".into()
                } else {
                    format!("La commande {binary} est introuvable.")
                }
            })?;
        let is_claude_shim =
            agent == Agent::Claude && executable.extension().is_some_and(|ext| ext == "cmd");
        let mut process = scoped_command(executable, &workspace.root);
        profile.configure(&mut process, agent.key());
        if agent == Agent::OpenCode {
            process.arg("acp");
        } else if is_claude_shim
            && std::env::var_os("CLAUDE_CODE_EXECUTABLE").is_none()
            && let Ok(claude) = managed_cli("claude", Some(&workspace.root))
        {
            process.env("CLAUDE_CODE_EXECUTABLE", claude);
        }
        let mut child = process
            .current_dir(&workspace.root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(detail)?;
        let job = ProcessJob::for_child(&mut child)
            .map_err(|error| format!("Isolation du processus ACP : {error}"))?;
        let owned = Arc::new(Self {
            window,
            interactive,
            agent,
            job,
            stdin: Mutex::new(child.stdin.take().ok_or("Entrée ACP indisponible.")?),
            sequence: AtomicU64::new(0),
            pending: Mutex::default(),
            approvals: Mutex::default(),
            session: Mutex::default(),
            children: Mutex::default(),
            active_sessions,
            busy: AtomicBool::new(false),
            alive: AtomicBool::new(true),
        });
        let stdout = child.stdout.take().ok_or("Sortie ACP indisponible.")?;
        let client = owned.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout)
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
            if client.alive.swap(false, Ordering::AcqRel) {
                client.event(
                    "disconnected",
                    json!("Le processus de l’agent s’est arrêté."),
                );
            }
            client.job.stop();
            let _ = child.wait();
            client.session.lock().unwrap().take();
            for (_, reply) in client.pending.lock().unwrap().drain() {
                let _ = reply.send(Err("Le processus de l’agent s’est arrêté.".into()));
            }
        });
        let handshake = owned.rpc("initialize", json!({
            "protocolVersion": 1, "clientCapabilities": if agent == Agent::Claude && interactive { json!({"subagents": {}}) } else { json!({}) },
            "clientInfo": { "name": "svlight", "title": "SVLight", "version": env!("CARGO_PKG_VERSION") }
        }), Some(25));
        match handshake {
            Ok(value) if value["protocolVersion"] == 1 => Ok(owned),
            Ok(_) => {
                owned.close();
                Err("Version ACP non prise en charge.".into())
            }
            Err(error) => {
                owned.close();
                Err(error)
            }
        }
    }

    fn event(&self, kind: &str, payload: Value) {
        if !self.interactive {
            return;
        }
        emit(
            &self.window,
            json!({ "type": format!("{}-{kind}", self.agent.key()), "payload": payload }),
        );
    }

    pub fn models(&self, root: &std::path::Path) -> Result<Value> {
        let session = self.rpc(
            "session/new",
            json!({ "cwd": root, "mcpServers": [] }),
            Some(35),
        )?;
        let list = session["configOptions"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|option| option["category"] == "model" || option["id"] == "model")
            .map(|option| option["options"].clone())
            .or_else(|| {
                session["models"]["availableModels"]
                    .as_array()
                    .map(|models| json!(models))
            })
            .unwrap_or_else(|| json!([]));
        Ok(list)
    }

    fn send(&self, message: &Value) -> Result<()> {
        let mut stdin = self.stdin.lock().unwrap();
        serde_json::to_writer(&mut *stdin, message).map_err(detail)?;
        stdin
            .write_all(b"\n")
            .and_then(|_| stdin.flush())
            .map_err(detail)
    }

    fn rpc(&self, method: &str, params: Value, seconds: Option<u64>) -> Result<Value> {
        let id = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = mpsc::sync_channel(1);
        {
            let mut pending = self.pending.lock().unwrap();
            if !self.alive.load(Ordering::Acquire) {
                return Err("Le processus de l’agent s’est arrêté.".into());
            }
            pending.insert(id, tx);
        }
        let result = self
            .send(&json!({ "jsonrpc":"2.0", "id":id, "method":method, "params":params }))
            .and_then(|_| {
                if let Some(seconds) = seconds {
                    rx.recv_timeout(Duration::from_secs(seconds))
                        .map_err(|error| match error {
                            mpsc::RecvTimeoutError::Timeout => format!("Délai dépassé ({method})."),
                            mpsc::RecvTimeoutError::Disconnected => {
                                "Le processus de l’agent s’est arrêté.".to_owned()
                            }
                        })?
                } else {
                    rx.recv()
                        .map_err(|_| "Le processus de l’agent s’est arrêté.")?
                }
            });
        self.pending.lock().unwrap().remove(&id);
        result
    }

    fn receive(&self, message: Value) {
        let params = &message["params"];
        if message["method"] == "session/update" && self.child_update(params) {
            return;
        }
        if let Some(incoming) = params["sessionId"].as_str()
            && self.current().is_ok_and(|active| active != incoming)
        {
            if message["method"] == "session/request_permission" {
                let _ = self.permission(&message["id"], None);
            }
            return;
        }
        match message["method"].as_str() {
            Some("session/update") => {
                let update = &params["update"];
                match update["sessionUpdate"].as_str() {
                    Some("agent_message_chunk" | "user_message_chunk") => {
                        if update["content"]["type"] == "text" {
                            self.event("text", json!({ "role": update["sessionUpdate"], "text": update["content"]["text"], "messageId": update["messageId"] }));
                        }
                    }
                    Some("tool_call") => self.event("activity", update["title"].clone()),
                    Some("config_option_update") => {
                        self.event("options", update["configOptions"].clone())
                    }
                    Some("available_commands_update") => {
                        self.event("commands", update["availableCommands"].clone())
                    }
                    _ => {}
                }
            }
            Some("session/request_permission") => {
                let id = &message["id"];
                let options: Vec<_> = params["options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|option| {
                        matches!(
                            option["kind"].as_str(),
                            Some("allow_once" | "reject_once" | "allow_always" | "reject_always")
                        ) && option["optionId"].is_string()
                    })
                    .cloned()
                    .collect();
                if options.is_empty() {
                    let _ = self.permission(id, None);
                    return;
                }
                let key = id.to_string();
                self.approvals.lock().unwrap().insert(
                    key.clone(),
                    (
                        id.clone(),
                        options
                            .iter()
                            .filter_map(|option| option["optionId"].as_str().map(str::to_owned))
                            .collect(),
                    ),
                );
                let input = &params["toolCall"]["rawInput"];
                let context = input["command"]
                    .as_str()
                    .or_else(|| input["path"].as_str())
                    .map(|text| &text[..text.floor_char_boundary(2500)]);
                self.event(
                    "permission",
                    json!({ "id": key, "title": params["toolCall"]["title"], "context": context, "options": options }),
                );
            }
            Some(_) if !message["id"].is_null() => {
                let _ = self.send(&json!({ "jsonrpc":"2.0", "id":message["id"],
                    "error": { "code":-32601, "message":"Interaction indisponible dans SVLight" }
                }));
            }
            None => {
                if let Some(id) = message["id"].as_u64()
                    && let Some(reply) = self.pending.lock().unwrap().remove(&id)
                {
                    let result = if message["error"].is_null() {
                        Ok(message["result"].clone())
                    } else {
                        let error = &message["error"];
                        let text = error["message"].as_str().unwrap_or("Erreur ACP.");
                        let context = error["data"]["details"]
                            .as_str()
                            .or_else(|| error["data"]["message"].as_str());
                        Err(context
                            .map(|context| format!("{text} · {context}"))
                            .unwrap_or_else(|| text.to_owned()))
                    };
                    let _ = reply.send(result);
                }
            }
            _ => {}
        }
    }

    fn child_update(&self, params: &Value) -> bool {
        let Some(parent) = params["sessionId"].as_str() else {
            return false;
        };
        let update = &params["update"];
        let kind = update["sessionUpdate"].as_str().unwrap_or_default();
        let mut children = self.children.lock().unwrap();
        let active = self.current().ok();
        let root = children
            .get(parent)
            .cloned()
            .unwrap_or_else(|| parent.to_owned());
        if active.as_deref().is_some_and(|id| id != root) {
            return false;
        }
        let limit = |value: &Value| {
            value
                .as_str()
                .map(|text| text.chars().take(2500).collect::<String>())
        };
        let meta = &update["_meta"]["opencode/child-session"];
        if self.agent == Agent::OpenCode
            && let Some(id) = meta["id"].as_str()
        {
            let text = if matches!(kind, "user_message_chunk" | "agent_message_chunk") {
                limit(&update["content"]["text"])
            } else {
                None
            };
            self.event(
                "subagent",
                json!({"root":root, "id":id, "title":limit(&meta["title"]), "text":text}),
            );
            return true;
        }
        if self.agent != Agent::Claude {
            return false;
        }
        if kind == "subagent_update"
            && let Some(child) = update["sessionId"].as_str()
        {
            if children.len() < 128 || children.contains_key(child) {
                children.insert(child.to_owned(), root.clone());
                let status = update["state"]
                    .as_str()
                    .or_else(|| update["state"]["status"].as_str())
                    .or_else(|| update["status"].as_str());
                self.event(
                    "subagent",
                    json!({"root":root,"id":child,"title":limit(&update["title"]),
                    "description":limit(&update["description"]), "status":status}),
                );
            }
            return true;
        }
        if children.contains_key(parent) {
            if matches!(kind, "user_message_chunk" | "agent_message_chunk") {
                self.event(
                    "subagent",
                    json!({"root":root, "id":parent, "text":limit(&update["content"]["text"])}),
                );
            }
            return true;
        }
        false
    }

    fn permission(&self, id: &Value, option: Option<&str>) -> Result<()> {
        let outcome = if let Some(option) = option {
            json!({"outcome":"selected", "optionId":option})
        } else {
            json!({"outcome":"cancelled"})
        };
        self.send(&json!({"jsonrpc":"2.0", "id":id, "result":{"outcome":outcome}}))
    }

    fn exclusive(&self, action: impl FnOnce() -> Result<Value>) -> Result<Value> {
        if self.busy.swap(true, Ordering::AcqRel) {
            return Err("Attends la fin de l’opération de l’agent.".into());
        }
        let result = action();
        self.busy.store(false, Ordering::Release);
        result
    }

    fn current(&self) -> Result<String> {
        self.session
            .lock()
            .unwrap()
            .as_ref()
            .map(|lease| lease.id.clone())
            .ok_or("Ouvre une session de l’agent.".into())
    }

    fn open(&self, workspace: &Workspace, id: Option<&str>) -> Result<Value> {
        let settings = workspace.thread_file.with_extension(self.agent.key());
        let current_id = self.current().ok();
        let mut lease = id
            .filter(|id| Some(*id) != current_id.as_deref())
            .map(|id| self.reserve(id))
            .transpose()?;
        let current = self.session.lock().unwrap().take();
        if let Some(previous) = current {
            if let Err(error) =
                self.rpc("session/close", json!({"sessionId":previous.id}), Some(10))
            {
                *self.session.lock().unwrap() = Some(previous);
                return Err(error);
            }
            if id == Some(previous.id.as_str()) {
                lease = Some(previous);
            }
        }
        self.children.lock().unwrap().clear();
        let mut params = json!({ "cwd": workspace.root, "mcpServers":[] });
        let method = if let Some(id) = id {
            params["sessionId"] = json!(id);
            "session/load"
        } else {
            "session/new"
        };
        let mut response = self.rpc(method, params, Some(40))?;
        let id = id
            .or_else(|| response["sessionId"].as_str())
            .ok_or("Identifiant de session ACP manquant.")?
            .to_owned();
        let mut session = self.session.lock().unwrap();
        if self.alive.load(Ordering::Acquire) {
            *session = Some(lease.map_or_else(|| self.reserve(&id), Ok)?);
            let _ = fs::write(settings, &id);
        }
        response["sessionId"] = json!(id);
        response["vslightNew"] = json!(method == "session/new");
        Ok(response)
    }

    fn reserve(&self, id: &str) -> Result<SessionLease> {
        let key = format!("{}:{id}", self.agent.key());
        if !self.active_sessions.lock().unwrap().insert(key.clone()) {
            return Err("Cette session est déjà ouverte dans une autre fenêtre.".into());
        }
        Ok(SessionLease {
            id: id.to_owned(),
            key,
            active: self.active_sessions.clone(),
        })
    }

    pub fn request(&self, workspace: &Workspace, route: &str, body: &Value) -> Result<Value> {
        match route {
            "connect" => self.exclusive(|| {
                let settings = workspace.thread_file.with_extension(self.agent.key());
                let saved = fs::read_to_string(settings).ok().filter(|id| !id.trim().is_empty());
                match self.open(workspace, saved.as_deref()) {
                    Err(error) if self.agent == Agent::OpenCode && error.contains("session not found:") => {
                        self.open(workspace, None)
                    }
                    result => result,
                }
            }),
            "new" => self.exclusive(|| self.open(workspace, None)),
            "load" => self.exclusive(|| self.open(workspace, Some(required(body, "id")?))),
            "list" => {
                let mut params = json!({"cwd": workspace.root});
                if body["cursor"].is_string() {
                    params["cursor"] = body["cursor"].clone();
                }
                self.rpc("session/list", params, Some(20))
            }
            "config" => self.exclusive(|| self.rpc("session/set_config_option", json!({
                "sessionId":self.current()?, "configId":required(body,"id")?, "value":required(body,"value")?
            }), Some(20))),
            "prompt" => self.exclusive(|| {
                let text = required(body,"text")?;
                if text.trim().is_empty() || text.len() > 100_000 { return Err("Message invalide.".into()); }
                let id = self.current()?;
                if body["expectedSessionId"].as_str().is_some_and(|expected| expected != id) {
                    return Err("Le fil destinataire a changé.".into());
                }
                self.rpc("session/prompt", json!({
                    "sessionId":id, "prompt":[{"type":"text","text":text}]
                }), None)
            }),
            "cancel" => {
                self.send(&json!({"jsonrpc":"2.0", "method":"session/cancel", "params":{"sessionId":self.current()?}}))?;
                for (_, (id, _)) in self.approvals.lock().unwrap().drain() {
                    let _ = self.permission(&id, None);
                }
                Ok(Value::Null)
            }
            "approve" => {
                let key = required(body,"id")?;
                let option = body["option"].as_str();
                let mut approvals = self.approvals.lock().unwrap();
                let (id, options) = approvals.get(key).ok_or("Cette demande n’est plus disponible.")?;
                if option.is_some_and(|option| !options.iter().any(|value| value == option)) {
                    return Err("Option d’autorisation invalide.".into());
                }
                self.permission(id, option)?;
                approvals.remove(key);
                Ok(Value::Null)
            }
            _ => Err("Action ACP inconnue.".into())
        }
    }

    pub fn close(&self) {
        if self.alive.swap(false, Ordering::AcqRel) {
            self.job.stop();
        }
    }
}

fn local_claude_adapter() -> Option<PathBuf> {
    let executable = std::env::current_exe().ok()?;
    let adjacent = executable.with_file_name(crate::platform::tool_name("claude-agent-acp"));
    if adjacent.is_file() {
        return Some(adjacent);
    }
    executable.ancestors().skip(1).find_map(|directory| {
        ["tools/claude-acp", ".vslight-state/claude-acp"]
            .into_iter()
            .map(|folder| {
                directory
                    .join(folder)
                    .join("node_modules/.bin")
                    .join(crate::platform::npm_launcher("claude-agent-acp"))
            })
            .find(|path| path.is_file())
    })
}
