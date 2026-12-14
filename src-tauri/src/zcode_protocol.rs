use super::{Acp, Ordering, Result, Value, json, mpsc};

#[path = "zcode_delivery.rs"]
mod delivery;
use delivery::Event;
pub(super) use delivery::ZCodeTurn;

// session/setMode exposes these values; session settings only report the current mode.
const ZCODE_MODES: [(&str, &str); 5] = [
    ("plan", "Plan"),
    ("build", "Demander avant modification"),
    ("edit", "Édition automatique"),
    ("guarded", "Autonome, avec confirmation si risqué"),
    ("yolo", "Accès complet (YOLO)"),
];

fn supports_mode(value: &str) -> bool {
    ZCODE_MODES.iter().any(|(id, _)| *id == value)
}

fn workspace(params: &Value) -> Result<Value> {
    let path = params["cwd"].as_str().ok_or("Dossier ZCode manquant.")?;
    Ok(json!({"workspacePath":path, "workspaceKey":format!("local:{path}")}))
}

fn model_identity(selection: &Value) -> Option<Value> {
    Some(json!({
        "providerId": selection["providerId"].as_str()?,
        "modelId": selection["modelId"].as_str()?,
    }))
}

fn options(settings: &Value) -> Value {
    let modes: Vec<_> = ZCODE_MODES
        .iter()
        .map(|(id, name)| json!({"value":id, "name":name}))
        .collect();
    let mut configs = vec![json!({
        "id":"mode", "category":"mode", "name":"Mode", "type":"select",
        "currentValue":settings["mode"]["current"],
        "options":modes
    })];
    let model = &settings["model"];
    let models: Vec<_> = model["available"]
        .as_array()
        .into_iter()
        .flatten()
        .take(150)
        .filter(|item| item["disabledReason"].is_null())
        .filter_map(|item| {
            Some(json!({"value":model_identity(&item["ref"])?.to_string(), "name":item["label"]}))
        })
        .collect();
    if !models.is_empty() {
        configs.push(json!({
            "id":"model", "category":"model", "name":"Modèle", "type":"select",
            "currentValue":model_identity(&model["current"]).map(|identity| identity.to_string()), "options":models
        }));
    }
    let thought = &settings["thoughtLevel"];
    if thought["enabled"] == true
        && let Some(levels) = thought["available"].as_array()
    {
        configs.push(json!({
            "id":"thought", "category":"thought_level", "name":"Intensité", "type":"select",
            "currentValue":thought["current"].as_str().or_else(|| thought["defaultLevel"].as_str()).unwrap_or(""),
            "options":levels.iter().take(20).map(|item| json!({"value":item["value"], "name":item["label"]})).collect::<Vec<_>>()
        }));
    }
    json!(configs)
}

impl Acp {
    pub(super) fn zcode_rpc(&self, method: &str, params: Value) -> Result<Value> {
        match method {
            "initialize" => {
                let capabilities = self.wire_rpc("runtime/capabilities", json!({}), Some(25))?;
                if capabilities["sessionWorkspaceRouting"] != true {
                    return Err(
                        "Cette version du protocole ZCode n’est pas prise en charge.".into(),
                    );
                }
                Ok(
                    json!({"protocolVersion":1,"agentCapabilities":{"promptCapabilities":{"image":true}}}),
                )
            }
            "session/new" | "session/load" => self.open_zcode(method, &params),
            "session/list" => {
                let result = self.wire_rpc(
                    "session/list",
                    json!({"workspace":workspace(&params)?, "limit":80}),
                    Some(20),
                )?;
                let sessions: Vec<_> = result["sessions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|item| {
                        item["sessionId"].is_string() && item["parentSessionId"].is_null()
                    })
                    .map(|item| {
                        json!({"sessionId":item["sessionId"], "title":item["title"],
                        "updatedAt":item["updatedAt"]})
                    })
                    .collect();
                Ok(json!({"sessions":sessions}))
            }
            "session/close" => self.wire_rpc(method, params, Some(15)),
            "session/set_config_option" => self.configure_zcode(&params),
            "session/prompt" => self.prompt_zcode(&params),
            _ => Err("Action ZCode indisponible.".into()),
        }
    }

    fn open_zcode(&self, method: &str, params: &Value) -> Result<Value> {
        self.zcode_plan.store(false, Ordering::Release);
        let workspace = workspace(params)?;
        let resumed = method == "session/load";
        let mut state = if resumed {
            let id = &params["sessionId"];
            self.wire_rpc(
                "session/lifecycle/ensureReady",
                json!({"workspace":workspace, "sessionId":id}),
                Some(40),
            )?;
            self.wire_rpc(
                "session/read",
                json!({"sessionId":id, "messageLimit":40, "contentProfile":"index"}),
                Some(20),
            )?
        } else {
            self.wire_rpc(
                "session/create",
                json!({"workspace":workspace, "mode":"guarded", "persistence":"deferred"}),
                Some(40),
            )?
        };
        let id = state["session"]["sessionId"]
            .as_str()
            .ok_or("Identifiant de session ZCode manquant.")?
            .to_owned();
        if state["session"]["workspace"]["workspacePath"] != workspace["workspacePath"] {
            let _ = self.wire_rpc("session/close", json!({"sessionId":id}), Some(10));
            return Err("Ce fil ZCode appartient à un autre dossier.".into());
        }
        let mode = &state["settings"]["mode"]["current"];
        if !mode.as_str().is_some_and(supports_mode) {
            self.wire_rpc(
                "session/setMode",
                json!({"sessionId":id, "mode":"guarded"}),
                Some(15),
            )?;
            state["settings"]["mode"]["current"] = json!("guarded");
        }
        let model = &state["settings"]["model"];
        if !model["current"].is_object() {
            let available = model["available"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|item| item["ref"].is_object() && item["disabledReason"].is_null());
            let selection = available
                .clone()
                .find(|item| model_identity(&item["ref"]) == model_identity(&model["lastUsed"]))
                .or_else(|| available.into_iter().next());
            if let Some(selection) = selection {
                self.wire_rpc(
                    "session/setModel",
                    json!({
                        "sessionId":id, "model":selection["ref"], "persistAsWorkspaceLastUsed":false
                    }),
                    Some(20),
                )?;
                state = self.wire_rpc(
                    "session/read",
                    json!({
                        "sessionId":id, "messageLimit":40, "contentProfile":"index"
                    }),
                    Some(20),
                )?;
            }
        }
        self.wire_rpc(
            "session/subscribe",
            json!({"sessionId":id, "deliveryKind":"desktop-continuous"}),
            Some(15),
        )?;
        if resumed && let Some(messages) = state["messages"].as_array() {
            for row in &messages[messages.len().saturating_sub(40)..] {
                let role = match row["info"]["role"].as_str() {
                    Some("user") if row["info"]["synthetic"] != true => "user_message_chunk",
                    Some("assistant") => "agent_message_chunk",
                    _ => continue,
                };
                if matches!(
                    row["info"]["semantics"]["uiVisibility"].as_str(),
                    Some("hidden" | "debug")
                ) {
                    continue;
                }
                for part in row["parts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|part| {
                        part["type"] == "text"
                            && part["ignored"] != true
                            && part["synthetic"] != true
                    })
                {
                    let info = &row["info"];
                    let timestamp = info
                        .get("createdAt")
                        .or_else(|| info["time"].get("created"));
                    self.zcode_text(&id, role, &info["messageId"], &part["text"], timestamp);
                }
            }
        }
        Ok(json!({"sessionId":id, "configOptions":options(&state["settings"])}))
    }

    fn configure_zcode(&self, params: &Value) -> Result<Value> {
        let id = &params["sessionId"];
        let value = params["value"].as_str().ok_or("Option ZCode invalide.")?;
        let (method, body) = match params["configId"].as_str() {
            Some("mode") if supports_mode(value) => {
                ("session/setMode", json!({"sessionId":id, "mode":value}))
            }
            Some("model") => {
                let model: Value =
                    serde_json::from_str(value).map_err(|_| "Modèle ZCode invalide.")?;
                ("session/setModel", json!({"sessionId":id, "model":model}))
            }
            Some("thought") => (
                "session/setThoughtLevel",
                json!({"sessionId":id, "thoughtLevel":value}),
            ),
            _ => return Err("Option ZCode invalide.".into()),
        };
        self.wire_rpc(method, body, Some(20))?;
        if method == "session/setMode" {
            self.zcode_plan.store(value == "plan", Ordering::Release);
        }
        let mut state = self.wire_rpc(
            "session/read",
            json!({"sessionId":id, "messageLimit":1, "contentProfile":"index"}),
            Some(20),
        )?;
        // Legacy session/read returns the underlying permission mode even while Plan is enabled.
        if self.zcode_plan.load(Ordering::Acquire) {
            state["settings"]["mode"]["current"] = json!("plan");
        }
        Ok(json!({"configOptions":options(&state["settings"])}))
    }

    fn prompt_zcode(&self, params: &Value) -> Result<Value> {
        let parts = params["prompt"]
            .as_array()
            .ok_or("Message ZCode invalide.")?;
        let content = parts
            .iter()
            .find_map(|part| part["text"].as_str())
            .unwrap_or_default();
        let session = params["sessionId"]
            .as_str()
            .ok_or("Session ZCode manquante.")?;
        let mut request = json!({"sessionId":session, "content":content});
        if let Some(image) = parts.iter().find(|part| part["type"] == "image") {
            request["attachments"] = json!([{
                "kind":"image", "mimeType":image["mimeType"], "dataBase64":image["data"]
            }]);
        }
        if self.zcode_plan.load(Ordering::Acquire) {
            self.wire_rpc(
                "session/setMode",
                json!({"sessionId":params["sessionId"], "mode":"plan"}),
                Some(15),
            )?;
        }
        let id = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let timestamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(crate::detail)?
            .as_nanos();
        let query = format!("svlight-{}-{timestamp:x}-{id:x}", std::process::id());
        request["queryId"] = json!(query);
        let (send, receive) = mpsc::sync_channel(1);
        {
            let mut pending = self.pending.lock().unwrap();
            if !self.alive.load(Ordering::Acquire) {
                return Err("Le processus ZCode s’est arrêté.".into());
            }
            pending.insert(id, send);
        }
        *self.zcode_turn.lock().unwrap() = Some(ZCodeTurn::new(id, session, query));
        let result = self
            .wire_rpc("session/send", request, Some(30))
            .and_then(|ack| {
                if !ZCodeTurn::acknowledge(session, &ack) {
                    return Err("ZCode n’a pas confirmé la soumission à ce fil.".into());
                }
                receive
                    .recv()
                    .map_err(|_| "Le processus ZCode s’est arrêté.")?
            });
        self.pending.lock().unwrap().remove(&id);
        let mut tracking = self.zcode_turn.lock().unwrap();
        if tracking.as_ref().is_some_and(|turn| turn.request == id) {
            tracking.take();
        }
        result
    }

    pub(super) fn interrupt_zcode_delivery(&self) {
        let Some(turn) = self.zcode_turn.lock().unwrap().take() else {
            return;
        };
        if let Some(waiter) = self.pending.lock().unwrap().remove(&turn.request) {
            let _ = waiter.send(Ok(json!({"stopReason":"cancelled"})));
        }
    }

    fn zcode_text(
        &self,
        session: &str,
        role: &str,
        message_id: &Value,
        content: &Value,
        timestamp: Option<&Value>,
    ) {
        if let Some(text) = content.as_str().filter(|text| !text.is_empty()) {
            self.receive(json!({"method":"session/update", "params":{"sessionId":session, "update":{
                "sessionUpdate":role,"messageId":message_id,"timestamp":timestamp,"content":{"type":"text","text":&text[..text.floor_char_boundary(64_000)]}
            }}}));
        }
    }

    pub(super) fn receive_zcode(&self, message: Value) {
        let params = &message["params"];
        match message["method"].as_str() {
            None => self.receive(message),
            Some("session/event") => {
                let Some(session) = params["sessionId"].as_str() else {
                    return;
                };
                if self.current().ok().as_deref() != Some(session) {
                    return;
                }
                self.observe_zcode_delivery(session, params);
            }
            Some("session/requestRuntimePreferences") => {
                let _ = self.send(&json!({"id":message["id"],"result":{
                    "nativeSearchEnhancementsEnabled":false,"agentAlwaysBackgroundEnabled":false,
                    "askUserQuestionAutoResolutionEnabled":false
                }}));
            }
            Some("session/readReplyLanguage") => {
                let _ = self.send(&json!({"id":message["id"],"result":{"language":null}}));
            }
            Some("interaction/requestPermission") => self.request_zcode_permission(&message),
            Some(_) if !message["id"].is_null() => self.receive(message),
            _ => {}
        }
    }

    fn request_zcode_permission(&self, message: &Value) {
        let params = &message["params"];
        if !params["sessionId"]
            .as_str()
            .is_some_and(|session| self.current().ok().as_deref() == Some(session))
            || !params["options"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|option| {
                    option["response"]["decision"] == "allow"
                        && option["response"]["permissionUpdates"].is_null()
                        && option["response"]["modifiedInput"].is_null()
                })
        {
            let _ = self.permission(&message["id"], None);
            return;
        }
        let input = params["input"].to_string();
        self.receive(json!({"id":message["id"],"method":"session/request_permission","params":{
            "sessionId":params["sessionId"],"toolCall":{"title":params["toolName"],"rawInput":{"command":&input[..input.floor_char_boundary(2500)]}},
            "options":[{"kind":"allow_once","optionId":"allow"},{"kind":"reject_once","optionId":"deny"}]
        }}));
    }

    fn observe_zcode_delivery(&self, session: &str, params: &Value) {
        let mut tracking = self.zcode_turn.lock().unwrap();
        let Some(turn) = tracking.as_mut() else {
            return;
        };
        let payload = &params["payload"];
        match turn.observe(params) {
            Event::Ignore | Event::Started => {}
            Event::Progress => {
                let delta = params["type"] == "model.streaming" && payload["kind"] == "text_delta";
                let scheduled = params["type"] == "tool.updated" && payload["kind"] == "scheduled";
                if delta && let Some(text) = payload["delta"].as_str() {
                    turn.reply
                        .push(payload["assistantMessageId"].as_str(), text);
                    drop(tracking);
                    self.zcode_text(
                        session,
                        "agent_message_chunk",
                        &payload["assistantMessageId"],
                        &payload["delta"],
                        payload.get("timestamp"),
                    );
                } else if scheduled {
                    drop(tracking);
                    self.event("activity", payload["toolName"].clone());
                }
            }
            Event::Finished => {
                let turn = tracking.take().expect("le tour est suivi");
                drop(tracking);
                self.finish_zcode(turn, params);
            }
        }
    }

    fn finish_zcode(&self, turn: ZCodeTurn, params: &Value) {
        let payload = &params["payload"];
        let mut parts = turn.reply.into_parts();
        let result = match (params["type"].as_str(), payload["resultType"].as_str()) {
            (Some("turn.completed"), Some("success")) => {
                if parts.is_empty()
                    && let Some(text) = payload["response"].as_str().filter(|text| !text.is_empty())
                {
                    let text = &text[..text.floor_char_boundary(96_000)];
                    self.event("text", json!({"role":"agent_message_chunk","text":text}));
                    parts.push(text.to_owned());
                }
                Ok(json!({
                    "stopReason":"end_turn",
                    "vslightReply":parts,
                    "vslightZCode":{"sessionId":params["sessionId"], "turnId":params["turnId"]}
                }))
            }
            (Some("turn.completed"), Some("cancelled")) => Ok(json!({"stopReason":"cancelled"})),
            _ if payload["error"]["message"].as_str().is_some_and(|message| {
                message.contains("project_token_login_failed")
                    || message.contains("project_token_login_required")
            }) => Ok(json!({"loginRequired":true})),
            _ => Err(match payload["error"]["message"].as_str() {
                Some("Select a model before continuing") =>
                    "ZCode n’a aucun modèle actif. Connecte ton compte Z.ai dans Compte et profil, puis relance le chat.",
                Some(message) => message,
                None => "Le tour ZCode a échoué.",
            }.to_owned()),
        };
        self.event("prompt-finished", Value::Null);
        if let Some(reply) = self.pending.lock().unwrap().remove(&turn.request) {
            let _ = reply.send(result);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_all_switchable_modes_and_keeps_the_current_value() {
        let expected = ["plan", "build", "edit", "guarded", "yolo"];
        for mode in expected {
            let configs = options(&json!({"mode":{"current":mode}}));
            assert_eq!(configs[0]["currentValue"], mode);
            let candidates = configs[0]["options"].as_array().unwrap();
            assert_eq!(
                candidates
                    .iter()
                    .map(|option| option["value"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                expected
            );
            assert!(supports_mode(mode));
        }
        assert!(!supports_mode("auto"));
    }

    #[test]
    fn selected_zcode_model_matches_the_catalog_independently_of_reasoning() {
        let settings = json!({"model":{
            "current":{"providerId":"zai","modelId":"glm","options":{"reasoningLevel":"max"}},
            "available":[{"ref":{"providerId":"zai","modelId":"glm"},"label":"GLM"}]
        }});
        let configs = options(&settings);
        assert_eq!(
            configs[1]["currentValue"],
            configs[1]["options"][0]["value"]
        );
    }
}
