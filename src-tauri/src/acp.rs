use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::BufReader;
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
    Result, acp_reply::AcpReply, checked_executable, cli_for_workspace, detail, emit, managed_cli,
    process_job::ProcessJob, profile::Profile, required, scoped_command, workspace::Workspace,
};

type Reply = mpsc::SyncSender<Result<Value>>;

#[path = "zcode_protocol.rs"]
mod zcode;

#[derive(Clone, Copy, PartialEq)]
pub enum Agent {
    Vibe,
    OpenCode,
    Claude,
    ZCode,
}

impl Agent {
    pub fn key(self) -> &'static str {
        match self {
            Self::Vibe => "vibe",
            Self::OpenCode => "opencode",
            Self::Claude => "claude",
            Self::ZCode => "zcode",
        }
    }
}

pub struct Acp {
    window: WebviewWindow,
    pub connection: Option<String>,
    agent: Agent,
    job: Arc<ProcessJob>,
    stdin: Mutex<ChildStdin>,
    sequence: AtomicU64,
    pending: Mutex<HashMap<u64, Reply>>,
    approvals: Mutex<HashMap<String, (Value, Vec<String>)>>,
    session: Mutex<Option<SessionLease>>,
    reply: Mutex<Option<(u64, AcpReply)>>,
    zcode_turn: Mutex<Option<zcode::ZCodeTurn>>,
    zcode_plan: AtomicBool,
    claude_turn: Mutex<Option<String>>,
    children: Mutex<HashMap<String, String>>,
    active_sessions: Arc<Mutex<HashSet<String>>>,
    busy: AtomicBool,
    initialized: AtomicBool,
    pub prompt_images: AtomicBool,
    browser_auth: AtomicBool,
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

pub struct Launch {
    agent: Agent,
    executable: PathBuf,
}

impl Launch {
    pub fn prepare(
        agent: Agent,
        window: &WebviewWindow,
        workspace: &Workspace,
        data: &std::path::Path,
        jobs: &crate::process_job::CommandJobs,
        english: bool,
    ) -> Result<Self> {
        let (variable, binary) = match agent {
            Agent::Vibe => ("VSLIGHT_VIBE_ACP", "vibe-acp"),
            Agent::OpenCode => ("VSLIGHT_OPENCODE", "opencode"),
            Agent::Claude => ("VSLIGHT_CLAUDE_ACP", "claude-agent-acp"),
            Agent::ZCode => ("VSLIGHT_ZCODE", "zcode"),
        };
        let executable = if let Some(explicit) = std::env::var_os(variable) {
            checked_executable(explicit, Some(&workspace.root)).ok_or_else(|| {
                format!("{variable} désigne un programme invalide ou dans le dossier de travail.")
            })?
        } else if let Some(path) = cli_for_workspace(binary, Some(&workspace.root)) {
            path
        } else if agent == Agent::Claude {
            match local_claude_adapter()
                .and_then(|path| checked_executable(path, Some(&workspace.root)))
            {
                Some(path) => path,
                None => crate::claude_adapter::prepare(window, workspace, data, jobs, english)?,
            }
        } else {
            return Err(format!("La commande {binary} est introuvable."));
        };
        Ok(Self { agent, executable })
    }
}

impl Acp {
    pub fn start(
        Launch { agent, executable }: Launch,
        window: WebviewWindow,
        workspace: &Workspace,
        profile: &Profile,
        active_sessions: Arc<Mutex<HashSet<String>>>,
        connection: Option<String>,
        slot: crate::agent_slots::AgentSlot,
    ) -> Result<Arc<Self>> {
        let is_claude_shim =
            agent == Agent::Claude && executable.extension().is_some_and(|ext| ext == "cmd");
        let mut process = scoped_command(executable, &workspace.root);
        profile.configure(&mut process, agent.key());
        if agent == Agent::OpenCode {
            process.arg("acp");
        } else if agent == Agent::ZCode {
            process
                .args(["app-server", "--stdio"])
                .env("ZCODE_SVLIGHT_STANDALONE", "1");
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
            connection,
            agent,
            job: Arc::new(job),
            stdin: Mutex::new(child.stdin.take().ok_or("Entrée ACP indisponible.")?),
            sequence: AtomicU64::new(0),
            pending: Mutex::default(),
            approvals: Mutex::default(),
            session: Mutex::default(),
            reply: Mutex::default(),
            zcode_turn: Mutex::default(),
            zcode_plan: AtomicBool::new(false),
            claude_turn: Mutex::default(),
            children: Mutex::default(),
            active_sessions,
            busy: AtomicBool::new(false),
            initialized: AtomicBool::new(false),
            prompt_images: AtomicBool::new(false),
            browser_auth: AtomicBool::new(false),
            alive: AtomicBool::new(true),
        });
        let stdout = child.stdout.take().ok_or("Sortie ACP indisponible.")?;
        let client = owned.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            while client.alive.load(Ordering::Acquire)
                && matches!(
                    crate::process_job::read_agent_line(&mut reader, &mut line),
                    Ok(true)
                )
            {
                if let Ok(message) = serde_json::from_slice(&line) {
                    if agent == Agent::ZCode {
                        client.receive_zcode(message);
                    } else {
                        client.receive(message);
                    }
                }
            }
            let disconnected = client.alive.swap(false, Ordering::AcqRel);
            client.job.stop();
            let _ = child.wait();
            client.session.lock().unwrap().take();
            drop(slot);
            if disconnected {
                client.event("disconnected", Value::Null);
            }
            for (_, reply) in client.pending.lock().unwrap().drain() {
                let _ = reply.send(Err("Le processus de l’agent s’est arrêté.".into()));
            }
        });
        Ok(owned)
    }

    pub fn initialize(&self) -> Result<()> {
        let handshake = self.rpc("initialize", json!({
            "protocolVersion": 1, "clientCapabilities": if self.agent == Agent::Claude && self.connection.is_some() { json!({"subagents": {}}) } else { json!({}) },
            "clientInfo": { "name": "svlight", "title": "SVLight", "version": env!("CARGO_PKG_VERSION") }
        }), Some(25));
        match handshake {
            Ok(value) if value["protocolVersion"] == 1 => {
                if !self.alive.load(Ordering::Acquire) {
                    return Err("Le processus de l’agent s’est arrêté.".into());
                }
                self.prompt_images.store(
                    value["agentCapabilities"]["promptCapabilities"]["image"] == true,
                    Ordering::Release,
                );
                self.browser_auth.store(
                    value["authMethods"].as_array().is_some_and(|methods| {
                        methods.iter().any(|method| method["id"] == "browser-auth")
                    }),
                    Ordering::Release,
                );
                self.initialized.store(true, Ordering::Release);
                Ok(())
            }
            Ok(_) => {
                self.close();
                Err("Version ACP non prise en charge.".into())
            }
            Err(error) => {
                self.close();
                Err(error)
            }
        }
    }

    pub fn require_ready(&self) -> Result<()> {
        if !self.alive.load(Ordering::Acquire) {
            return Err("Le processus de l’agent s’est arrêté.".into());
        }
        if !self.initialized.load(Ordering::Acquire) {
            return Err("Attends la fin du démarrage de l’agent.".into());
        }
        Ok(())
    }

    fn event(&self, kind: &str, payload: Value) {
        if let Some(connection) = &self.connection {
            emit(
                &self.window,
                json!({ "type": format!("{}-{kind}", self.agent.key()), "payload": payload, "connection": connection }),
            );
        }
    }

    fn send(&self, message: &Value) -> Result<()> {
        if self.agent == Agent::ZCode && message.get("jsonrpc").is_some() {
            let mut wire = message.clone();
            wire.as_object_mut().unwrap().remove("jsonrpc");
            crate::process_job::write_agent_line(&self.job, &self.stdin, &wire).map_err(detail)
        } else {
            crate::process_job::write_agent_line(&self.job, &self.stdin, message).map_err(detail)
        }
    }

    fn rpc(&self, method: &str, params: Value, seconds: Option<u64>) -> Result<Value> {
        if self.agent == Agent::ZCode {
            return self.zcode_rpc(method, params);
        }
        self.wire_rpc(method, params, seconds)
    }

    fn wire_rpc(&self, method: &str, params: Value, seconds: Option<u64>) -> Result<Value> {
        let id = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = mpsc::sync_channel(1);
        {
            let mut pending = self.pending.lock().unwrap();
            if !self.alive.load(Ordering::Acquire) {
                return Err("Le processus de l’agent s’est arrêté.".into());
            }
            pending.insert(id, tx);
        }
        let tracking = method == "session/prompt";
        if tracking {
            *self.reply.lock().unwrap() = Some((id, AcpReply::default()));
        }
        let result = self
            .send(&json!({ "jsonrpc":"2.0", "id":id, "method":method, "params":params }))
            .and_then(|_| {
                if tracking
                    && self.agent == Agent::Claude
                    && let Some(turn) = self.claude_turn.lock().unwrap().as_ref()
                {
                    self.event("prompt-started", json!(turn));
                }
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
        if tracking {
            self.take_reply(id);
        }
        result
    }

    fn take_reply(&self, id: u64) -> Option<AcpReply> {
        let mut reply = self.reply.lock().unwrap();
        if reply.as_ref().is_some_and(|(request, _)| *request == id) {
            return reply.take().map(|(_, reply)| reply);
        }
        None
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
                            if update["sessionUpdate"] == "agent_message_chunk"
                                && let Some(text) = update["content"]["text"].as_str()
                                && let Some((_, reply)) = self.reply.lock().unwrap().as_mut()
                            {
                                reply.push(update["messageId"].as_str(), text);
                            }
                            self.event("text", json!({ "role": update["sessionUpdate"], "text": update["content"]["text"], "messageId": update["messageId"], "timestamp": update["timestamp"] }));
                        }
                    }
                    Some("tool_call") => self.event("activity", update["title"].clone()),
                    Some("config_option_update") => {
                        self.event("options", update["configOptions"].clone())
                    }
                    Some("available_commands_update") => {
                        self.event("commands", update["availableCommands"].clone())
                    }
                    Some("usage_update") => self.event(
                        "usage",
                        json!({
                            "id": params["sessionId"], "used": update["used"],
                            "size": update["size"], "cost": update["cost"]
                        }),
                    ),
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
                if let Some(id) = message["id"].as_u64() {
                    let reply = self.pending.lock().unwrap().remove(&id);
                    let Some(reply) = reply else { return };
                    let mut result = if message["error"].is_null() {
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
                    if let Some(captured) = self.take_reply(id) {
                        if let Ok(Value::Object(fields)) = &mut result {
                            fields.insert("vslightReply".into(), json!(captured.into_parts()));
                        }
                        self.event("prompt-finished", Value::Null);
                    }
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
        if self.agent == Agent::Vibe {
            if let Some(entry) = vibe_subagent(&root, update) {
                self.event("subagent", entry);
            }
            return false;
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
        if self.agent == Agent::ZCode {
            let decision = if option == Some("allow") {
                "allow"
            } else {
                "deny"
            };
            return self.send(&json!({"id":id, "result":{"decision":decision}}));
        }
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
            "authenticate" if self.agent == Agent::Vibe => {
                if self.browser_auth.load(Ordering::Acquire) {
                    self.exclusive(|| self.rpc("authenticate", json!({"methodId":"browser-auth"}), Some(305)))
                } else { Ok(Value::Null) }
            }
            "connect" => self.exclusive(|| {
                let settings = workspace.thread_file.with_extension(self.agent.key());
                let saved = fs::read_to_string(settings).ok().filter(|id| !id.trim().is_empty());
                match self.open(workspace, saved.as_deref()) {
                    Err(error) if self.agent == Agent::OpenCode && error.contains("session not found:") => {
                        self.open(workspace, None)
                    }
                    Err(error) if self.agent == Agent::ZCode && error.contains("Session not found:") => {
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
                let image = crate::image_preview::prompt_image(body)?;
                if (text.trim().is_empty() && image.is_none()) || text.len() > 100_000 { return Err("Message invalide.".into()); }
                let mut prompt = Vec::new();
                if !text.is_empty() { prompt.push(json!({"type":"text","text":text})); }
                if let Some((mime, data)) = image {
                    if !self.prompt_images.load(Ordering::Acquire) {
                        return Err("Cet agent ne prend pas en charge les images.".into());
                    }
                    prompt.push(json!({"type":"image","mimeType":mime,"data":data}));
                }
                let id = self.current()?;
                if body["expectedSessionId"].as_str().is_some_and(|expected| expected != id) {
                    return Err("Le fil destinataire a changé.".into());
                }
                if self.agent == Agent::Claude {
                    *self.claude_turn.lock().unwrap() = body["turnId"].as_str().map(str::to_owned);
                }
                let result = self.rpc("session/prompt", json!({
                    "sessionId":id, "prompt":prompt
                }), None);
                if self.agent == Agent::Claude {
                    self.claude_turn.lock().unwrap().take();
                }
                self.approvals.lock().unwrap().clear();
                result
            }),
            "cancel" => {
                let claude_turn = (self.agent == Agent::Claude).then(|| self.claude_turn.lock().unwrap());
                if let Some(active) = &claude_turn
                    && (active.is_none() || active.as_deref() != body["turnId"].as_str())
                {
                    return Ok(Value::Null);
                }
                let session_id = self.current()?;
                if self.agent == Agent::ZCode {
                    self.wire_rpc("session/stop", json!({"sessionId":session_id}), Some(15))?;
                    self.interrupt_zcode_delivery();
                } else {
                    self.send(&json!({"jsonrpc":"2.0", "method":"session/cancel", "params":{"sessionId":session_id}}))?;
                }
                let approvals = std::mem::take(&mut *self.approvals.lock().unwrap());
                for (_, (id, _)) in approvals {
                    let _ = self.permission(&id, None);
                }
                Ok(Value::Null)
            }
            "approve" => {
                if self.connection.as_deref() != Some(required(body, "connection")?) {
                    return Err("Cette autorisation appartient à une ancienne connexion.".into());
                }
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

fn vibe_subagent(root: &str, update: &Value) -> Option<Value> {
    let meta = &update["_meta"];
    if meta["effect_kind"] != "subagent"
        || !matches!(
            update["sessionUpdate"].as_str(),
            Some("tool_call" | "tool_call_update")
        )
    {
        return None;
    }
    let id = update["toolCallId"].as_str()?;
    let excerpt = |value: &Value| {
        value
            .as_str()
            .filter(|text| !text.is_empty())
            .map(|text| text.chars().take(2500).collect::<String>())
    };
    let result = excerpt(&meta["response"]).or_else(|| excerpt(&update["rawOutput"]["message"]));
    let text: String = if result.is_none() {
        update["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|item| item["type"] == "content" && item["content"]["type"] == "text")
            .filter_map(|item| item["content"]["text"].as_str())
            .flat_map(str::chars)
            .take(2500)
            .collect()
    } else {
        String::new()
    };
    Some(json!({
        "root": root, "id": id,
        "title": excerpt(&meta["agent"]).or_else(|| excerpt(&update["title"])),
        "description": excerpt(&meta["task"]),
        "status": update["status"],
        "result": result,
        "text": text,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracks_vibe_delegation_from_start_to_result() {
        let start = json!({
            "sessionUpdate":"tool_call", "toolCallId":"call-1", "kind":"think",
            "status":"in_progress", "_meta":{"effect_kind":"subagent","agent":"explore","task":"Lire les tests"}
        });
        let finish = json!({
            "sessionUpdate":"tool_call_update", "toolCallId":"call-1", "status":"completed",
            "_meta":{"effect_kind":"subagent","child_session_id":"child-1","response":"Tests lus"}
        });
        let active = vibe_subagent("vibe-thread", &start).unwrap();
        let completed = vibe_subagent("vibe-thread", &finish).unwrap();
        assert_eq!(active["root"], "vibe-thread");
        assert_eq!(active["title"], "explore");
        assert_eq!(active["status"], "in_progress");
        assert_eq!(completed["id"], active["id"]);
        assert_eq!(completed["status"], "completed");
        assert_eq!(completed["result"], "Tests lus");

        let mut other = start;
        other["_meta"]["effect_kind"] = json!("skill");
        assert!(vibe_subagent("vibe-thread", &other).is_none());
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
