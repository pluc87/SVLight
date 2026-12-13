use serde_json::{Value, json};
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, Stdio};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tempfile::TempDir;

use crate::{
    Result, detail, managed_cli, process_job::ProcessJob, profile::Profile, required,
    scoped_command,
};

pub const SCHEMA: &str = r#"{"type":"object","properties":{"text":{"type":"string"}},"required":["text"],"additionalProperties":false}"#;
const MAX_OUTPUT: u64 = 3 * 1024 * 1024;
const OPENCODE_POLICY: &str = r#"{"permissions":[{"action":"*","resource":"*","effect":"deny"}],"policies":[{"action":"tool.use","resource":"*","effect":"deny"}]}"#;

pub struct EditorAction {
    job: Option<ProcessJob>,
    cancelled: AtomicBool,
}

impl EditorAction {
    pub fn shared() -> Self {
        Self {
            job: None,
            cancelled: AtomicBool::new(false),
        }
    }

    pub fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub fn stop(&self) {
        self.cancelled.store(true, Ordering::Release);
        if let Some(job) = &self.job {
            job.stop();
        }
    }
}

pub fn validate(body: &Value) -> Result<(&str, &str)> {
    let prompt = required(body, "prompt")?;
    if prompt.trim().is_empty() || prompt.len() > 100_000 {
        return Err("Le contexte de cette action dépasse la taille autorisée.".into());
    }
    let model = required(body, "model")?;
    if model.len() > 140
        || model.starts_with('-')
        || !model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._/:#".contains(&byte))
    {
        return Err("Identifiant de modèle invalide.".into());
    }
    if let Some(effort) = body["effort"].as_str()
        && !matches!(effort, "low" | "medium" | "high" | "xhigh")
    {
        return Err("Intensité de raisonnement invalide.".into());
    }
    Ok((prompt, model))
}

pub struct EditorRun {
    pub action: Arc<EditorAction>,
    child: Child,
    _scratch: TempDir,
    prompt: Vec<u8>,
    tool: String,
}

impl EditorRun {
    pub fn start(root: &Path, data: &Path, profile: &Profile, body: &Value) -> Result<Self> {
        let (prompt, model) = validate(body)?;
        let tool = required(body, "agent")?;
        let executable = match tool {
            "claude" | "vibe" | "opencode" => managed_cli(tool, Some(root))?,
            _ => return Err("Agent inconnu.".into()),
        };
        let scratch = tempfile::tempdir_in(data).map_err(detail)?;
        let mut process = scoped_command(executable, root);
        profile.configure(&mut process, tool);
        match tool {
            "claude" => {
                process.args([
                    "--print",
                    "--restricted",
                    "--tools",
                    "",
                    "--no-session-persistence",
                    "--permission-mode",
                    "plan",
                    "--output-format",
                    "json",
                    "--json-schema",
                    SCHEMA,
                ]);
                if let Some(effort) = body["effort"].as_str() {
                    process.args(["--effort", if effort == "xhigh" { "max" } else { effort }]);
                }
            }
            "vibe" => {
                process.args([
                    "--prompt",
                    "--output",
                    "json",
                    "--max-turns",
                    "1",
                    "--enabled-tools",
                    "_vslight_no_tools",
                    "--time-limit",
                    "120",
                ]);
            }
            "opencode" => {
                process.env("OPENCODE_CONFIG_CONTENT", OPENCODE_POLICY);
                fs::write(scratch.path().join("opencode.json"), OPENCODE_POLICY).map_err(detail)?;
                process.args([
                    "--standalone",
                    "run",
                    "--archived",
                    "--agent",
                    "plan",
                    "--format",
                    "json",
                ]);
            }
            _ => unreachable!(),
        }
        if !model.is_empty() {
            process.arg("--model").arg(model);
        }
        let mut child = process
            .current_dir(scratch.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(detail)?;
        let job = ProcessJob::for_child(&mut child).map_err(detail)?;
        Ok(Self {
            action: Arc::new(EditorAction {
                job: Some(job),
                cancelled: AtomicBool::new(false),
            }),
            child,
            _scratch: scratch,
            prompt: prompt.as_bytes().to_vec(),
            tool: tool.to_owned(),
        })
    }

    pub fn result(mut self) -> Result<Value> {
        let mut input = self
            .child
            .stdin
            .take()
            .ok_or("Entrée de l’agent indisponible.")?;
        let mut output = Vec::new();
        let stdout = self
            .child
            .stdout
            .take()
            .ok_or("Sortie de l’agent indisponible.")?;
        let (write, read) = std::thread::scope(|scope| {
            let prompt = &self.prompt;
            let write = scope.spawn(move || input.write_all(prompt));
            let read = stdout.take(MAX_OUTPUT + 1).read_to_end(&mut output);
            if (read.is_err() || output.len() as u64 > MAX_OUTPUT)
                && let Some(job) = &self.action.job
            {
                job.stop();
            }
            (
                write
                    .join()
                    .map_err(|_| "Écriture vers l’agent interrompue."),
                read,
            )
        });
        let exit = self.child.wait().map_err(detail)?;
        if self.action.cancelled.load(Ordering::Acquire) {
            return Err("Action annulée.".into());
        }
        read.map_err(detail)?;
        if output.len() as u64 > MAX_OUTPUT {
            return Err("La réponse de l’agent est trop longue.".into());
        }
        if !exit.success() {
            return Err(provider_error(&output)
                .unwrap_or_else(|| format!("{} a quitté avec le statut {exit}.", self.tool)));
        }
        write?.map_err(detail)?;
        let answer = decode_response(&self.tool, &output)?;
        Ok(json!({ "text": answer }))
    }
}

fn provider_error(output: &[u8]) -> Option<String> {
    output.split(|byte| *byte == b'\n').filter_map(|line| {
        let event: Value = serde_json::from_slice(line).ok()?;
        let error = &event["error"];
        match (error["type"].as_str(), error["status"].as_u64()) {
            (Some("provider.free-limit"), _) => Some("Quota gratuit OpenCode atteint. Choisis un autre modèle ou connecte un fournisseur.".into()),
            (_, Some(429)) => Some("Le fournisseur a atteint sa limite de requêtes.".into()),
            (_, Some(401 | 403)) => Some("Le fournisseur refuse la connexion. Vérifie le compte de cet outil.".into()),
            _ => None,
        }
    }).next_back()
}

fn decode_response(tool: &str, output: &[u8]) -> Result<String> {
    let raw = match tool {
        "claude" => {
            let data: Value = serde_json::from_slice(output).map_err(detail)?;
            if data["is_error"] == true {
                return Err("Claude n’a pas pu exécuter l’action.".into());
            }
            data["structured_output"]["text"]
                .as_str()
                .map(|text| json!({ "text": text }).to_string())
                .or_else(|| data["result"].as_str().map(str::to_owned))
        }
        "vibe" => {
            let entries: Vec<Value> = serde_json::from_slice(output).map_err(detail)?;
            entries
                .into_iter()
                .rev()
                .find(|item| item["role"] == "assistant")
                .and_then(|entry| {
                    entry["content"].as_array().map(|parts| {
                        parts
                            .iter()
                            .filter_map(|part| part["text"].as_str())
                            .collect::<String>()
                    })
                })
        }
        "opencode" => Some(
            output
                .split(|byte| *byte == b'\n')
                .filter_map(|line| {
                    let event: Value = serde_json::from_slice(line).ok()?;
                    (event["type"] == "text").then(|| {
                        event["part"]["text"]
                            .as_str()
                            .unwrap_or_default()
                            .to_owned()
                    })
                })
                .collect(),
        ),
        _ => output
            .split(|byte| *byte == b'\n')
            .filter_map(|line| {
                let event: Value = serde_json::from_slice(line).ok()?;
                if event["type"] == "item.completed" && event["item"]["type"] == "agent_message" {
                    return event["item"]["text"].as_str().map(str::to_owned);
                }
                None
            })
            .next_back(),
    }
    .ok_or("L’agent n’a pas renvoyé de réponse exploitable.")?;
    decode_answer(&raw)
}

pub fn decode_answer(raw: &str) -> Result<String> {
    let raw = raw.trim();
    let unwrapped = raw
        .strip_prefix("```json")
        .and_then(|body| body.strip_suffix("```"))
        .unwrap_or(raw)
        .trim();
    serde_json::from_str::<Value>(unwrapped)
        .ok()
        .and_then(|result| {
            result["text"]
                .as_str()
                .filter(|text| text.len() <= 100_000)
                .map(str::to_owned)
        })
        .ok_or_else(|| "L’agent n’a pas respecté le format de réponse. Relance l’action.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_agent_replies() {
        for (tool, reply) in [
            ("claude", r#"{"structured_output":{"text":"ok"}}"#),
            (
                "vibe",
                r#"[{"role":"user"},{"role":"assistant","content":[{"text":"{\"text\":\"ok\"}"}]}]"#,
            ),
            (
                "opencode",
                r#"{"type":"text","part":{"text":"{\"text\":\"ok\"}"}}"#,
            ),
            (
                "codex",
                r#"{"type":"item.completed","item":{"type":"agent_message","text":"{\"text\":\"ok\"}"}}"#,
            ),
        ] {
            assert_eq!(
                decode_response(tool, reply.as_bytes()).unwrap(),
                "ok",
                "{tool}"
            );
        }
        assert!(
            decode_response("opencode", br#"{"type":"text","part":{"text":"invalide"}}"#).is_err()
        );
    }

    #[test]
    fn reports_open_code_quota() {
        let error = provider_error(
            br#"{"type":"error","error":{"type":"provider.free-limit","status":429}}"#,
        );
        assert!(error.unwrap().contains("Quota gratuit OpenCode"));
    }
}
