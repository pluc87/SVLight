use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Stdio};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
    mpsc,
};
use std::time::Duration;

use serde_json::{Value, json};
use tauri::{Url, WebviewWindow};

use crate::{
    Result, checked_executable, cli_for_workspace, detail, emit,
    notebook::project_environments,
    process_job::ProcessJob,
    required, scoped_command,
    workspace::{Workspace, version},
};

const MAX_MESSAGE: usize = 2 * 1024 * 1024;
const STDERR_LIMIT: usize = 4096;
type Reply = mpsc::SyncSender<Result<Value>>;

pub fn executable(language: &str, root: &Path) -> Result<(PathBuf, &'static [&'static str])> {
    let (binary, variable, arguments): (_, _, &[_]) = match language {
        "python" => ("pyright-langserver", "SVLIGHT_LSP_PYTHON", &["--stdio"]),
        "rust" => ("rust-analyzer", "SVLIGHT_LSP_RUST", &[]),
        "typescript" => (
            "typescript-language-server",
            "SVLIGHT_LSP_TYPESCRIPT",
            &["--stdio"],
        ),
        "terraform" => ("terraform-ls", "SVLIGHT_LSP_TERRAFORM", &["serve"]),
        "yaml" => ("yaml-language-server", "SVLIGHT_LSP_YAML", &["--stdio"]),
        "docker" => ("docker-langserver", "SVLIGHT_LSP_DOCKER", &["--stdio"]),
        _ => return Err("Langage LSP inconnu.".into()),
    };
    let path = if let Some(explicit) = std::env::var_os(variable) {
        checked_executable(explicit, Some(root))
    } else {
        cli_for_workspace(binary, Some(root))
    };
    Ok((
        path.ok_or_else(|| {
            format!("Serveur introuvable : installe {binary} ou renseigne {variable}.")
        })?,
        arguments,
    ))
}

pub fn language_for(name: &str) -> Option<(&'static str, &'static str)> {
    let basename = Path::new(name).file_name()?.to_str()?.to_ascii_lowercase();
    if basename == "dockerfile" || basename.starts_with("dockerfile.") {
        return Some(("docker", "dockerfile"));
    }
    match Path::new(name)
        .extension()?
        .to_str()?
        .to_ascii_lowercase()
        .as_str()
    {
        "py" | "pyi" => Some(("python", "python")),
        "rs" => Some(("rust", "rust")),
        "js" | "mjs" | "cjs" => Some(("typescript", "javascript")),
        "jsx" => Some(("typescript", "javascriptreact")),
        "ts" | "mts" | "cts" => Some(("typescript", "typescript")),
        "tsx" => Some(("typescript", "typescriptreact")),
        "tf" => Some(("terraform", "terraform")),
        "tfvars" => Some(("terraform", "terraform-vars")),
        "yaml" | "yml" => Some(("yaml", "yaml")),
        "dockerfile" => Some(("docker", "dockerfile")),
        _ => None,
    }
}

fn packet(reader: &mut impl BufRead) -> Result<Option<Value>> {
    let mut headers = 0;
    let mut length = None;
    loop {
        let mut line = String::new();
        let count = (&mut *reader)
            .take(4097)
            .read_line(&mut line)
            .map_err(detail)?;
        if count == 0 {
            return if headers == 0 {
                Ok(None)
            } else {
                Err("En-tête LSP incomplet.".into())
            };
        }
        headers += count;
        if headers > 4096 || !line.ends_with('\n') {
            return Err("En-tête LSP trop volumineux.".into());
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((key, value)) = line.split_once(':')
            && key.eq_ignore_ascii_case("Content-Length")
        {
            if length.is_some() {
                return Err("Taille LSP en double.".into());
            }
            length = value.trim().parse::<usize>().ok();
        }
    }
    let length = length
        .filter(|size| *size > 0 && *size <= MAX_MESSAGE)
        .ok_or("Taille LSP invalide.")?;
    let mut bytes = vec![0; length];
    reader.read_exact(&mut bytes).map_err(detail)?;
    serde_json::from_slice(&bytes).map(Some).map_err(detail)
}

struct Document {
    version: u32,
    digest: String,
    end: Value,
}

pub struct LanguageServer {
    pub alive: AtomicBool,
    ready: AtomicBool,
    will_rename: AtomicBool,
    incremental: AtomicU8,
    workspace: Workspace,
    language: String,
    python: Option<PathBuf>,
    stderr: Mutex<Vec<u8>>,
    input: Mutex<ChildStdin>,
    pending: Mutex<HashMap<u64, Reply>>,
    sequence: AtomicU64,
    documents: Mutex<HashMap<String, Document>>,
    job: Arc<ProcessJob>,
}

impl LanguageServer {
    pub fn spawn(
        window: WebviewWindow,
        workspace: &Workspace,
        language: &str,
        environment: Option<&str>,
    ) -> Result<Arc<Self>> {
        let root = &workspace.root;
        let python = if language == "python" {
            let choice = project_environments(root, root)
                .find(|(name, _)| environment.is_none_or(|selected| name == selected))
                .map(|(_, executable)| executable);
            if environment.is_some() && choice.is_none() {
                return Err("L’environnement Python sélectionné est introuvable.".into());
            }
            choice
        } else {
            None
        };
        let (binary, arguments) = executable(language, root)?;
        let mut child = scoped_command(binary, root)
            .args(arguments)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(detail)?;
        let job = Arc::new(ProcessJob::for_child(&mut child).map_err(detail)?);
        let output = child.stdout.take().ok_or("Sortie LSP indisponible.")?;
        let input = child.stdin.take().ok_or("Entrée LSP indisponible.")?;
        let mut errors = child
            .stderr
            .take()
            .ok_or("Sortie d’erreur LSP indisponible.")?;
        let server = Arc::new(Self {
            alive: AtomicBool::new(true),
            ready: AtomicBool::new(false),
            will_rename: AtomicBool::new(false),
            incremental: AtomicU8::new(1),
            workspace: workspace.clone(),
            language: language.into(),
            python,
            stderr: Mutex::default(),
            input: Mutex::new(input),
            job,
            pending: Mutex::default(),
            sequence: AtomicU64::new(0),
            documents: Mutex::default(),
        });
        let client = server.clone();
        let (stderr_done, stderr_finished) = mpsc::channel();
        std::thread::spawn(move || {
            let mut buffer = [0; 1024];
            while let Ok(count @ 1..) = errors.read(&mut buffer) {
                let mut tail = client.stderr.lock().unwrap();
                let overflow = (tail.len() + count).saturating_sub(STDERR_LIMIT);
                tail.drain(..overflow);
                tail.extend_from_slice(&buffer[..count]);
            }
            let _ = stderr_done.send(());
        });
        let client = server.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(output);
            let protocol_error = loop {
                match packet(&mut reader) {
                    Ok(Some(message)) => client.receive(&window, message),
                    Ok(None) => break None,
                    Err(error) => break Some(error),
                }
            };
            let unexpected = client.alive.swap(false, Ordering::AcqRel);
            client.job.stop();
            let _ = child.wait();
            let _ = stderr_finished.recv_timeout(Duration::from_millis(250));
            let error = client.with_stderr(
                protocol_error.unwrap_or_else(|| "Le serveur LSP s’est arrêté.".into()),
            );
            for (_, reply) in client.pending.lock().unwrap().drain() {
                let _ = reply.send(Err(error.clone()));
            }
            emit(
                &window,
                json!({"type":"lsp-stopped","language":client.language,"error":unexpected.then_some(error)}),
            );
        });
        Ok(server)
    }

    fn with_stderr(&self, message: String) -> String {
        let tail = self.stderr.lock().unwrap();
        let stderr = String::from_utf8_lossy(&tail);
        let stderr = stderr.trim();
        if stderr.is_empty() {
            message
        } else {
            format!("{message}\n{stderr}")
        }
    }

    pub fn initialize(&self) -> Result<Value> {
        let uri = Url::from_directory_path(&self.workspace.root)
            .map_err(|_| "URI de dossier invalide.")?;
        let name = self
            .workspace
            .root
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("workspace");
        let response = self.rpc(
            "initialize",
            json!({
                "processId":std::process::id(), "rootUri":uri.as_str(),
                "workspaceFolders":[{"uri":uri.as_str(),"name":name}],
                "clientInfo":{"name":"SVLight","version":env!("CARGO_PKG_VERSION")},
                "capabilities":{
                    "general":{"positionEncodings":["utf-16"]},
                    "workspace":{"workspaceFolders":true,"configuration":true,"fileOperations":{"willRename":true}},
                    "textDocument":{
                        "synchronization":{"dynamicRegistration":false},
                        "completion":{"completionItem":{"snippetSupport":false}},
                        "hover":{"contentFormat":["plaintext","markdown"]},
                        "publishDiagnostics":{"versionSupport":true}
                    }
                }
            }),
            20,
            None,
        )?;
        self.will_rename.store(
            response["capabilities"]["workspace"]["fileOperations"]["willRename"].is_object(),
            Ordering::Release,
        );
        let sync = &response["capabilities"]["textDocumentSync"];
        let kind = sync
            .as_u64()
            .or_else(|| sync["change"].as_u64())
            .unwrap_or(1);
        self.incremental.store(kind.min(2) as u8, Ordering::Release);
        self.notify("initialized", json!({}))
            .map_err(|error| self.with_stderr(error))?;
        self.ready.store(true, Ordering::Release);
        Ok(response)
    }

    fn send(&self, message: Value) -> Result<()> {
        let data = serde_json::to_vec(&message).map_err(detail)?;
        let mut input = self.input.lock().unwrap();
        if !self.alive.load(Ordering::Acquire) {
            return Err("Le serveur LSP est arrêté.".into());
        }
        crate::process_job::with_deadline(&self.job, Duration::from_secs(5), || {
            write!(input, "Content-Length: {}\r\n\r\n", data.len())
                .and_then(|_| input.write_all(&data))
                .and_then(|_| input.flush())
        })
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::TimedOut {
                "Le serveur LSP ne lit plus les requêtes. Redémarre-le.".into()
            } else {
                detail(error)
            }
        })
    }

    fn notify(&self, method: &str, params: Value) -> Result<()> {
        self.send(json!({"jsonrpc":"2.0","method":method,"params":params}))
    }

    fn rpc(
        &self,
        method: &str,
        params: Value,
        seconds: u64,
        version: Option<(&str, u64)>,
    ) -> Result<Value> {
        let id = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = mpsc::sync_channel(1);
        {
            let mut pending = self.pending.lock().unwrap();
            if !self.alive.load(Ordering::Acquire) {
                return Err(self.with_stderr("Le serveur LSP est arrêté.".into()));
            }
            pending.insert(id, tx);
        }
        let sent = {
            let documents = version.map(|_| self.documents.lock().unwrap());
            if let (Some((uri, expected)), Some(documents)) = (version, documents.as_ref())
                && documents
                    .get(uri)
                    .is_none_or(|document| u64::from(document.version) != expected)
            {
                self.pending.lock().unwrap().remove(&id);
                return Err("Le document a changé depuis la requête LSP.".into());
            }
            self.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
        };
        let result = match sent {
            Ok(()) => match rx.recv_timeout(Duration::from_secs(seconds)) {
                Ok(response) => response,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let _ = self.notify("$/cancelRequest", json!({"id":id}));
                    Err(self.with_stderr("Le serveur LSP n’a pas répondu à temps.".into()))
                }
                Err(_) => Err("Le serveur LSP s’est arrêté.".into()),
            },
            Err(error) => rx
                .recv_timeout(Duration::from_millis(500))
                .unwrap_or_else(|_| Err(self.with_stderr(error))),
        };
        self.pending.lock().unwrap().remove(&id);
        result
    }

    fn receive(&self, window: &WebviewWindow, mut message: Value) {
        if let Some(method) = message["method"].as_str() {
            if !message["id"].is_null() {
                let id = message["id"].clone();
                let reply = match method {
                    "workspace/configuration" => {
                        let items: Vec<_> = message["params"]["items"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .take(256)
                            .map(
                                |item| match (item["section"].as_str(), self.python.as_ref()) {
                                    (Some("python"), Some(python)) => json!({"pythonPath":python}),
                                    _ => Value::Null,
                                },
                            )
                            .collect();
                        json!({"id":id,"result":items})
                    }
                    "workspace/workspaceFolders" => {
                        let name = self
                            .workspace
                            .root
                            .file_name()
                            .and_then(|name| name.to_str())
                            .unwrap_or("workspace");
                        let result = Url::from_directory_path(&self.workspace.root)
                            .map(|uri| vec![json!({"uri":uri.as_str(),"name":name})])
                            .unwrap_or_default();
                        json!({"id":id,"result":result})
                    }
                    "client/registerCapability"
                    | "client/unregisterCapability"
                    | "window/workDoneProgress/create" => json!({"id":id,"result":null}),
                    _ => {
                        json!({"id":id,"error":{"code":-32601,"message":"Unsupported client request"}})
                    }
                };
                let mut reply = reply;
                reply["jsonrpc"] = json!("2.0");
                let _ = self.send(reply);
            } else if method == "textDocument/publishDiagnostics" {
                let params = &message["params"];
                if let Some(name) = params["uri"]
                    .as_str()
                    .and_then(|uri| path_name(&self.workspace, uri))
                {
                    let diagnostics: Vec<_> = params["diagnostics"].as_array().into_iter().flatten().take(150)
                        .map(|entry| json!({"range":entry["range"],"severity":entry["severity"],
                            "message":entry["message"].as_str().unwrap_or("").chars().take(1800).collect::<String>()})).collect();
                    emit(
                        window,
                        json!({"type":"lsp-diagnostics","language":self.language,"name":name,
                        "version":params["version"],"diagnostics":diagnostics}),
                    );
                }
            }
            return;
        }
        if let Some(id) = message["id"]
            .as_u64()
            .or_else(|| message["id"].as_str()?.parse().ok())
            && let Some(reply) = self.pending.lock().unwrap().remove(&id)
        {
            let result = if let Some(error) = message["error"]["message"].as_str() {
                Err(error.to_owned())
            } else {
                Ok(message["result"].take())
            };
            let _ = reply.send(result);
        }
    }

    fn document(&self, workspace: &Workspace, body: &Value) -> Result<(String, &'static str)> {
        if !self.ready.load(Ordering::Acquire) {
            return Err("Le serveur LSP s’initialise.".into());
        }
        let name = required(body, "name")?;
        let (language, id) = language_for(name).ok_or("Format de document LSP inconnu.")?;
        if language != self.language {
            return Err("Le document utilise un autre serveur LSP.".into());
        }
        let uri = Url::from_file_path(workspace.local_path(name)?)
            .map_err(|_| "URI du document invalide.")?;
        Ok((uri.to_string(), id))
    }

    fn sync(&self, uri: &str, language_id: &str, text: &str) -> Result<u32> {
        if text.len() > 1024 * 1024 {
            return Err("Document trop volumineux pour le LSP.".into());
        }
        let digest = version(text.as_bytes());
        let mut documents = self.documents.lock().unwrap();
        let change = self.incremental.load(Ordering::Acquire);
        let revision = if let Some(old) = documents.get(uri) {
            if old.digest == digest || change == 0 {
                return Ok(old.version);
            }
            let version = old.version + 1;
            let content = if change == 2 {
                json!({"range":{"start":{"line":0,"character":0},"end":old.end},"text":text})
            } else {
                json!({"text":text})
            };
            self.notify(
                "textDocument/didChange",
                json!({"textDocument":{"uri":uri,"version":version},"contentChanges":[content]}),
            )?;
            version
        } else {
            if documents.len() >= 64 {
                return Err("Trop de documents sont ouverts sur ce serveur LSP.".into());
            }
            self.notify(
                "textDocument/didOpen",
                json!({"textDocument":{
                    "uri":uri,"languageId":language_id,"version":1,"text":text
                }}),
            )?;
            1
        };
        let last = text.rsplit('\n').next().unwrap_or_default();
        let end = json!({"line":text.bytes().filter(|byte| *byte == b'\n').count(), "character":last.encode_utf16().count()});
        documents.insert(
            uri.into(),
            Document {
                version: revision,
                digest,
                end,
            },
        );
        Ok(revision)
    }

    pub fn rename_preview(&self, workspace: &Workspace, from: &str, target: &str) -> Result<Value> {
        if !self.ready.load(Ordering::Acquire) || !self.will_rename.load(Ordering::Acquire) {
            return Ok(json!([]));
        }
        let old = workspace.local_path(from)?;
        let (_, new) = workspace.new_entry_path(target)?;
        let uri = |path: &Path| {
            Url::from_file_path(path).map_err(|_| "Chemin du fichier LSP invalide.".to_owned())
        };
        let result = self.rpc(
            "workspace/willRenameFiles",
            json!({
                "files":[{"oldUri":uri(&old)?.as_str(),"newUri":uri(&new)?.as_str()}]
            }),
            12,
            None,
        )?;
        crate::lsp_rename::preview(workspace, &result)
    }

    pub fn request(&self, workspace: &Workspace, route: &str, body: &Value) -> Result<Value> {
        let (uri, language_id) = self.document(workspace, body)?;
        if route == "lsp/close-file" {
            if self.documents.lock().unwrap().remove(&uri).is_some() {
                self.notify("textDocument/didClose", json!({"textDocument":{"uri":uri}}))?;
            }
            return Ok(Value::Null);
        }
        if route == "lsp/sync" {
            let revision = self.sync(&uri, language_id, required(body, "text")?)?;
            return Ok(json!({"version":revision}));
        }
        let revision = body["version"]
            .as_u64()
            .ok_or("Version du document LSP invalide.")?;
        let action = required(body, "action")?;
        let method = match action {
            "definition" => "textDocument/definition",
            "typeDefinition" => "textDocument/typeDefinition",
            "implementation" => "textDocument/implementation",
            "references" => "textDocument/references",
            "hover" => "textDocument/hover",
            "completion" => "textDocument/completion",
            _ => return Err("Requête LSP inconnue.".into()),
        };
        let line = body["line"]
            .as_u64()
            .filter(|line| *line <= 1_000_000)
            .ok_or("Position LSP invalide.")?;
        let character = body["character"]
            .as_u64()
            .filter(|character| *character <= 1_000_000)
            .ok_or("Position LSP invalide.")?;
        let mut params =
            json!({"textDocument":{"uri":uri},"position":{"line":line,"character":character}});
        if action == "references" {
            params["context"] = json!({"includeDeclaration":true});
        }
        let result = self.rpc(method, params, 12, Some((&uri, revision)))?;
        if matches!(action, "hover" | "completion") {
            return Ok(result);
        }
        let entries = if let Some(list) = result.as_array() {
            list.iter().take(100).collect()
        } else {
            vec![&result]
        };
        let locations = entries
            .into_iter()
            .filter_map(|entry| {
                let name = path_name(
                    &self.workspace,
                    entry["uri"]
                        .as_str()
                        .or_else(|| entry["targetUri"].as_str())?,
                )?;
                let start = if entry.get("range").is_some() {
                    &entry["range"]["start"]
                } else {
                    &entry["targetSelectionRange"]["start"]
                };
                Some(
                    json!({"name":name,"line":start["line"].as_u64()?.checked_add(1)?,
                "column":start["character"].as_u64()?.checked_add(1)?,"preview":"LSP"}),
                )
            })
            .collect::<Vec<_>>();
        Ok(json!(locations))
    }

    pub fn close(&self) {
        if self.alive.swap(false, Ordering::AcqRel) {
            self.job.stop();
        }
    }
}

fn path_name(workspace: &Workspace, uri: &str) -> Option<String> {
    let path = dunce::canonicalize(Url::parse(uri).ok()?.to_file_path().ok()?).ok()?;
    let name = workspace.reference_name(&path).ok()?;
    (!name.is_empty()).then_some(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostics_and_locations_follow_workspace_path_rules() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("project");
        std::fs::create_dir(&root).unwrap();
        let workspace = Workspace::open(&root, fixture.path()).unwrap();
        for (name, allowed) in [
            (".github/workflows/ci.yml", true),
            (".gitlab-ci.yml", true),
            (".gitignore", true),
            (".git/config", false),
            (".vslight-state/data", false),
            (".npm-cache/data", false),
            (".cargo-cache/data", false),
            ("../outside.yml", false),
        ] {
            let path = root.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "").unwrap();
            let uri = Url::from_file_path(dunce::canonicalize(path).unwrap()).unwrap();
            assert_eq!(
                path_name(&workspace, uri.as_str()).as_deref(),
                allowed.then_some(name)
            );
        }
    }

    #[test]
    fn reads_consecutive_messages_with_utf8_byte_lengths() {
        let json = "{\"text\":\"é\"}";
        let framed = format!(
            "Content-Length: {}\r\n\r\n{json}Content-Length: 2\r\n\r\n{{}}",
            json.len()
        );
        let mut bytes = framed.as_bytes();
        assert_eq!(packet(&mut bytes).unwrap().unwrap()["text"], "é");
        assert_eq!(packet(&mut bytes).unwrap(), Some(serde_json::json!({})));
        assert_eq!(packet(&mut bytes).unwrap(), None);
        assert!(packet(&mut "Content-Length: 99999999\r\n\r\n".as_bytes()).is_err());
    }
}
