use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Stdio};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::time::Duration;

use serde_json::{Value, json};
use tauri::WebviewWindow;

use crate::{
    Result, checked_executable, cli_for_workspace, detail, emit, platform,
    process_job::ProcessJob,
    required, scoped_command,
    workspace::{Workspace, git, git_name},
};

const MAX_PACKET: u64 = 1024 * 1024;
pub const FILE_LIMIT: u64 = 8 * 1024 * 1024;
type Reply = mpsc::SyncSender<Result<Value>>;
struct PendingCell {
    id: String,
    reply: Reply,
    outputs: Vec<Value>,
}

pub fn project_environments<'a>(
    cwd: &'a Path,
    root: &'a Path,
) -> impl Iterator<Item = (String, PathBuf)> + 'a {
    cwd.ancestors()
        .take_while(move |path| path.starts_with(root))
        .flat_map(|directory| [".venv", "venv", "env"].map(|name| directory.join(name)))
        .filter_map(move |venv| {
            if !dunce::canonicalize(&venv).ok()?.starts_with(root) {
                return None;
            }
            let executable = platform::venv_python(&venv);
            let name = venv.strip_prefix(root).ok()?.to_str()?.replace('\\', "/");
            (venv.join("pyvenv.cfg").is_file() && platform::executable(&executable))
                .then_some((name, executable))
        })
}

pub struct Notebook {
    pub kernel: String,
    pub environment: Option<String>,
    pub alive: AtomicBool,
    ended: AtomicBool,
    input: Mutex<Option<ChildStdin>>,
    pending: Mutex<Option<PendingCell>>,
    job: Arc<ProcessJob>,
}

impl Notebook {
    pub fn start(
        window: WebviewWindow,
        cwd: &Path,
        root: &Path,
        name: String,
        kernel: &str,
        environment: Option<&str>,
    ) -> Result<Arc<Self>> {
        if kernel.len() > 80
            || kernel.is_empty()
            || !kernel
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
        {
            return Err("Nom de noyau Jupyter invalide.".into());
        }
        let executable = if let Some(name) = environment {
            project_environments(cwd, root)
                .find(|(id, _)| name == "project" || id == name)
                .map(|(_, executable)| executable)
                .ok_or("L’environnement Python sélectionné est introuvable.")?
        } else if let Some(path) = std::env::var_os("SVLIGHT_PYTHON") {
            checked_executable(path, Some(root))
                .ok_or("Le chemin configuré dans SVLIGHT_PYTHON est invalide.")?
        } else {
            cli_for_workspace("python", Some(root))
                .or_else(|| cli_for_workspace("python3", Some(root)))
                .ok_or("Python est introuvable. Configure SVLIGHT_PYTHON pour lancer un noyau Jupyter.")?
        };
        let project = environment.is_some();
        let mut child = scoped_command(executable, root)
            .args([
                "-P",
                "-u",
                "-c",
                include_str!("jupyter_bridge.py"),
                if project { "python3" } else { kernel },
                if project { "project" } else { "default" },
            ])
            .env_remove("PYTHONPATH")
            .env_remove("PYTHONSTARTUP")
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(detail)?;
        let job = Arc::new(ProcessJob::for_child(&mut child).map_err(detail)?);
        let output = child.stdout.take().ok_or("Sortie Jupyter indisponible.")?;
        let service = Arc::new(Self {
            kernel: kernel.into(),
            environment: environment.map(str::to_owned),
            alive: AtomicBool::new(true),
            ended: AtomicBool::new(false),
            input: Mutex::new(child.stdin.take()),
            pending: Mutex::default(),
            job,
        });
        let client = service.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(output);
            let mut line = Vec::new();
            let mut failure = None;
            loop {
                line.clear();
                let Ok(length) = (&mut reader)
                    .take(MAX_PACKET + 1)
                    .read_until(b'\n', &mut line)
                else {
                    break;
                };
                if length == 0 || length as u64 > MAX_PACKET {
                    break;
                }
                let Ok(message) = serde_json::from_slice::<Value>(&line) else {
                    continue;
                };
                if message["type"] == "output" {
                    let mut pending = client.pending.lock().unwrap();
                    if let Some(cell) = pending
                        .as_mut()
                        .filter(|cell| message["id"] == cell.id.as_str())
                    {
                        if message["output"]["clear"] == true {
                            cell.outputs.clear();
                        } else if cell.outputs.len() < 100 {
                            cell.outputs.push(message["output"].clone());
                        }
                    }
                    emit(
                        &window,
                        json!({"type":"notebook-output", "name":name,
                        "id":message["id"], "output":message["output"]}),
                    );
                } else if message["type"] == "done" {
                    let mut pending = client.pending.lock().unwrap();
                    if pending
                        .as_ref()
                        .is_some_and(|cell| message["id"] == cell.id.as_str())
                    {
                        let cell = pending.take().unwrap();
                        let _ = cell.reply.send(match message["error"].as_str() {
                            Some(error) => Err(error.to_owned()),
                            None => {
                                Ok(json!({"execution":message["execution"],"outputs":cell.outputs}))
                            }
                        });
                    }
                } else if message["type"] == "warning" {
                    emit(
                        &window,
                        json!({"type":"notebook-error","message":message["error"]}),
                    );
                } else if let Some(error) = message["error"].as_str() {
                    failure = Some(error.to_owned());
                }
            }
            client.alive.store(false, Ordering::Release);
            client.job.stop();
            let _ = child.wait();
            client.ended.store(true, Ordering::Release);
            if let Some(cell) = client.pending.lock().unwrap().take() {
                let _ = cell.reply.send(Err(
                    failure.unwrap_or_else(|| "Le noyau Jupyter s’est arrêté.".into())
                ));
            }
            emit(&window, json!({"type":"notebook-stopped", "name":name}));
        });
        Ok(service)
    }

    fn send(&self, message: Value) -> Result<()> {
        let mut input = self.input.lock().unwrap();
        let stream = input.as_mut().ok_or("Le noyau Jupyter est arrêté.")?;
        let mut packet = serde_json::to_vec(&message).map_err(detail)?;
        packet.push(b'\n');
        crate::process_job::with_deadline(&self.job, Duration::from_secs(5), || {
            stream.write_all(&packet).and_then(|_| stream.flush())
        })
        .map_err(detail)
    }

    pub fn run(&self, body: &Value) -> Result<Value> {
        let id = required(body, "id")?;
        let code = required(body, "code")?;
        if id.is_empty() || id.len() > 80 || code.len() > 200_000 {
            return Err("Cellule Jupyter invalide ou trop volumineuse.".into());
        }
        let (tx, rx) = mpsc::sync_channel(1);
        {
            let mut pending = self.pending.lock().unwrap();
            if !self.alive.load(Ordering::Acquire) {
                return Err("Le noyau Jupyter est arrêté.".into());
            }
            if pending.is_some() {
                return Err("Une cellule est déjà en cours.".into());
            }
            *pending = Some(PendingCell {
                id: id.into(),
                reply: tx,
                outputs: Vec::new(),
            });
        }
        if let Err(error) = self.send(json!({"method":"run","id":id,"code":code})) {
            self.pending.lock().unwrap().take();
            return Err(error);
        }
        match rx.recv_timeout(Duration::from_secs(30 * 60)) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.job.stop();
                Err("Le noyau Jupyter a été arrêté après 30 minutes sans fin d’exécution.".into())
            }
            Err(error) => Err(detail(error)),
        }
    }

    pub fn interrupt(self: &Arc<Self>) -> Result<Value> {
        let id = self
            .pending
            .lock()
            .unwrap()
            .as_ref()
            .map(|cell| cell.id.clone());
        self.send(json!({"method":"interrupt"}))?;
        if let Some(id) = id {
            let client = self.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(5));
                if client
                    .pending
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|cell| cell.id == id)
                {
                    client.job.stop();
                }
            });
        }
        Ok(Value::Null)
    }

    pub fn close(self: &Arc<Self>) {
        if !self.alive.swap(false, Ordering::AcqRel) {
            return;
        }
        self.input.lock().unwrap().take();
        let client = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(if cfg!(unix) { 30 } else { 3 }));
            if !client.ended.load(Ordering::Acquire) {
                client.job.stop();
            }
        });
    }
}

pub fn diff(workspace: &Workspace, body: &Value) -> Result<Value> {
    let name = git_name(body)?;
    if !workspace.git_enabled || !name.to_ascii_lowercase().ends_with(".ipynb") {
        return Err("Notebook Git invalide.".into());
    }
    let blob = |reference: &str| -> Result<Option<String>> {
        let object = format!("{reference}:{name}");
        let Ok(size) = git(&workspace.root, &["cat-file", "-s", &object]) else {
            return Ok(None);
        };
        if size.trim().parse::<u64>().map_err(detail)? > FILE_LIMIT {
            return Err("Notebook trop volumineux pour le diff par cellule.".into());
        }
        git(&workspace.root, &["cat-file", "blob", &object]).map(Some)
    };
    let (before, after) = match required(body, "layer")? {
        "index" => (blob("HEAD")?, blob("")?),
        "work" => {
            let after = if workspace.watch_path(name)?.1.exists() {
                Some(workspace.read(name)?.0)
            } else {
                None
            };
            (blob("")?, after)
        }
        _ => return Err("Couche Git invalide.".into()),
    };
    Ok(json!({"before":before,"after":after}))
}
