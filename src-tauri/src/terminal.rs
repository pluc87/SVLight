use crate::{
    Result, checked_executable, cli_for_workspace, detail, emit,
    process_job::{CommandJobs, ProcessJob},
    scoped_command, scoped_path,
};
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use tauri::WebviewWindow;

pub fn elevated_shell(root: &Path) -> Result<()> {
    crate::platform::elevated_shell(root)
}

pub fn open_install_page(agent: &str) -> Result<()> {
    let url = match agent {
        "codex" => "https://developers.openai.com/codex/cli/",
        "claude" => "https://code.claude.com/docs/en/setup",
        "vibe" => "https://docs.mistral.ai/getting-started/quickstarts/vibe-code/install-cli",
        "opencode" => "https://opencode.ai/docs/",
        "zcode" => "https://github.com/zai-org/ZCode/blob/main/README.en.md#zcode-cli-distribution",
        _ => return Err("Agent inconnu.".into()),
    };
    crate::platform::open_url(url)
}

pub struct Terminal {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    write_state: mpsc::Sender<()>,
    job: Arc<ProcessJob>,
    pub alive: Arc<AtomicBool>,
}

impl Terminal {
    pub fn prepare(
        root: &Path,
        profile: &crate::profile::Profile,
        body: &Value,
        jobs: &CommandJobs,
    ) -> Result<CommandBuilder> {
        let kind = crate::required(body, "kind")?;
        let mut program = match kind {
            "shell" => crate::platform::shell()?,
            "claude" | "vibe" | "opencode" | "zcode" => agent_command(
                kind,
                root,
                body["resume"] == true,
                body["detailed"] == true,
                jobs,
            )?,
            _ => return Err("Terminal inconnu.".into()),
        };
        program.cwd(root);
        if kind == "zcode"
            && let Some(path) = profile.zcode_home()
        {
            program.env("ZCODE_DATA_BASE_DIR", path);
            program.env_remove("ZCODE_CREDENTIALS_FILE");
        }
        program.env("TERM", "xterm-256color");
        program.env("PATH", scoped_path(root));
        crate::platform::apply_pty_policy(&mut program);
        Ok(program)
    }

    pub fn start(
        app: WebviewWindow,
        id: String,
        body: &Value,
        program: CommandBuilder,
        on_exit: impl FnOnce() + Send + 'static,
    ) -> Result<Self> {
        let pair = native_pty_system().openpty(size(body)).map_err(detail)?;
        let mut output = pair.master.try_clone_reader().map_err(detail)?;
        let writer = pair.master.take_writer().map_err(detail)?;
        let mut child = pair.slave.spawn_command(program).map_err(detail)?;
        drop(pair.slave);
        let job = Arc::new(
            ProcessJob::for_pty(child.as_mut())
                .map_err(|error| format!("Isolation du terminal : {error}"))?,
        );
        let (write_state, writes) = mpsc::channel();
        let write_job = job.clone();
        std::thread::spawn(move || {
            while writes.recv().is_ok() {
                match writes.recv_timeout(std::time::Duration::from_secs(5)) {
                    Ok(()) => {}
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        write_job.stop();
                        break;
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
        });
        let child_job = job.clone();
        let alive = Arc::new(AtomicBool::new(true));
        let running = alive.clone();
        let output_app = app.clone();
        let output_id = id.clone();
        let (drained, reader_done) = mpsc::channel();
        let keep_reading = Arc::new(AtomicBool::new(true));
        let reader_open = keep_reading.clone();
        std::thread::spawn(move || {
            let mut buffer = [0; 8192];
            let mut pending = Vec::with_capacity(buffer.len() + 3);
            while let Ok(count) = output.read(&mut buffer) {
                if count == 0 || !reader_open.load(Ordering::Acquire) {
                    break;
                }
                pending.extend_from_slice(&buffer[..count]);
                let end = match std::str::from_utf8(&pending) {
                    Err(error) if error.error_len().is_none() => error.valid_up_to(),
                    _ => pending.len(),
                };
                if end > 0 {
                    let text = String::from_utf8_lossy(&pending[..end]);
                    emit(
                        &output_app,
                        json!({ "type": "terminal", "id": output_id, "text": text }),
                    );
                    pending.drain(..end);
                }
            }
            let _ = drained.send(());
        });
        std::thread::spawn(move || {
            let exit_code = child.wait().map(|status| status.exit_code()).unwrap_or(1);
            child_job.stop();
            running.store(false, Ordering::Release);
            on_exit();
            let _ = reader_done.recv_timeout(std::time::Duration::from_secs(1));
            keep_reading.store(false, Ordering::Release);
            emit(
                &app,
                json!({ "type": "terminal-exit", "id": id, "exitCode": exit_code }),
            );
        });
        Ok(Self {
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            write_state,
            job,
            alive,
        })
    }

    pub fn input(&self, text: &str) -> Result<()> {
        if text.len() > 256 * 1024 {
            return Err("Saisie trop longue pour le terminal.".into());
        }
        let mut writer = self.writer.lock().unwrap();
        if !self.alive.load(Ordering::Acquire) || self.write_state.send(()).is_err() {
            return Err("Le terminal est arrêté.".into());
        }
        let result = writer
            .write_all(text.as_bytes())
            .and_then(|_| writer.flush());
        if self.write_state.send(()).is_err() {
            return Err("Le terminal ne lit plus les saisies.".into());
        }
        result.map_err(detail)
    }

    pub fn resize(&self, body: &Value) -> Result<()> {
        self.master
            .lock()
            .unwrap()
            .resize(size(body))
            .map_err(detail)
    }

    pub fn close(&self) {
        if self.alive.load(Ordering::Acquire) {
            self.job.stop();
        }
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        self.close();
    }
}

fn size(body: &Value) -> PtySize {
    let dimension =
        |key: &str, fallback| body[key].as_u64().unwrap_or(fallback).clamp(2, 500) as u16;
    PtySize {
        cols: dimension("cols", 80),
        rows: dimension("rows", 24),
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn agent_command(
    name: &str,
    root: &Path,
    resume: bool,
    detailed: bool,
    jobs: &CommandJobs,
) -> Result<CommandBuilder> {
    let key = format!("VSLIGHT_{}", name.to_uppercase());
    let path = if let Some(explicit) = std::env::var_os(&key) {
        checked_executable(explicit, Some(root))
            .ok_or("Chemin de la CLI invalide ou situé dans le dossier de travail.")?
    } else {
        cli_for_workspace(name, Some(root)).ok_or_else(|| {
            format!("{name} est introuvable. Installe sa CLI ou indique son chemin dans {key}.")
        })?
    };
    let standalone = name == "opencode" && opencode_major(&path, root, jobs)? >= 2;
    let mut agent = crate::platform::pty_program(path)?;
    if standalone {
        agent.arg("--standalone");
        agent.env("OPENCODE_CLI_CONFIG_CONTENT", opencode_display(detailed)?);
    }
    if name == "vibe" {
        agent.env(
            "VIBE_SHOW_THINKING_NODES",
            if detailed { "true" } else { "false" },
        );
    }
    if resume {
        agent.arg(if name == "opencode" {
            "--continue"
        } else {
            "--resume"
        });
    }
    Ok(agent)
}

fn opencode_major(path: &Path, root: &Path, jobs: &CommandJobs) -> Result<u32> {
    let mut command = scoped_command(path, root);
    command.arg("--version").stdin(std::process::Stdio::null());
    let output = jobs
        .output_with_timeout(&mut command, 4096, std::time::Duration::from_secs(5))
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::TimedOut {
                "Délai dépassé pour la détection de la version OpenCode.".into()
            } else {
                detail(error)
            }
        })?;
    if !output.status.success() {
        return Err("Impossible de détecter la version d’OpenCode.".into());
    }
    String::from_utf8_lossy(&output.stdout)
        .split_whitespace()
        .find_map(|word| word.trim_start_matches('v').split_once('.')?.0.parse().ok())
        .ok_or_else(|| "Version d’OpenCode non reconnue.".into())
}

fn opencode_display(detailed: bool) -> Result<String> {
    let mut config = match std::env::var("OPENCODE_CLI_CONFIG_CONTENT") {
        Ok(config) => serde_json::from_str::<Value>(&config).map_err(detail)?,
        Err(_) => json!({}),
    };
    let session = config
        .as_object_mut()
        .ok_or("Configuration OpenCode invalide.")?
        .entry("session")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or("Configuration de session OpenCode invalide.")?;
    session.insert(
        "thinking".into(),
        json!(if detailed { "show" } else { "hide" }),
    );
    session.insert(
        "verbosity".into(),
        json!(if detailed { "high" } else { "low" }),
    );
    Ok(config.to_string())
}
