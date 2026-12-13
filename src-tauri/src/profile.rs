use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use crate::{Result, codex, command, detail, managed_cli, scoped_command};

const DEFAULT_PROFILE: &str = "";

fn zcode_login_url(input: &mut impl BufRead) -> io::Result<String> {
    const MAX_LINE: u64 = 16 * 1024;
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "Lien OAuth Z.ai invalide.");
    let mut line = String::new();
    let mut next_is_url = false;
    for _ in 0..32 {
        line.clear();
        let bytes = input.take(MAX_LINE + 1).read_line(&mut line)?;
        if bytes == 0 || bytes as u64 > MAX_LINE || !line.ends_with('\n') {
            break;
        }
        let value = line.trim_end_matches(['\r', '\n']);
        if next_is_url {
            let url = tauri::Url::parse(value).map_err(|_| invalid())?;
            if url.scheme() == "https"
                && matches!(
                    url.host_str(),
                    Some("chat.z.ai" | "z.ai" | "zcode.z.ai" | "api.z.ai")
                )
                && url.username().is_empty()
                && url.password().is_none()
                && url.port().is_none()
                && !value.bytes().any(|byte| !byte.is_ascii_graphic())
            {
                return Ok(value.to_owned());
            }
            break;
        }
        next_is_url = value == "Open this URL to sign in:";
    }
    Err(invalid())
}

#[cfg(test)]
mod zcode_login_tests {
    use super::{Profile, fs, zcode_login_url};

    #[test]
    fn passes_full_oauth_url_to_browser_without_decoding() {
        let url = "https://chat.z.ai/oauth/authorize?state=a%2Bb%3D&redirect_uri=https%3A%2F%2Fz.ai%2Fcallback%3Fa%3D1%26b%3D2";
        let output = format!("Open this URL to sign in:\r\n{url}\r\n");
        assert_eq!(zcode_login_url(&mut output.as_bytes()).unwrap(), url);
    }

    #[test]
    fn rejects_incomplete_lines_and_urls_outside_zai() {
        for suffix in [
            "https://chat.z.ai/oauth/authorize?state=a",
            "https://chat.z.ai.invalid/oauth/authorize?state=a\n",
            "https://chat.z.ai@invalid.example/oauth/authorize?state=a\n",
            "http://chat.z.ai/oauth/authorize?state=a\n",
        ] {
            let output = format!("Open this URL to sign in:\n{suffix}");
            assert!(zcode_login_url(&mut output.as_bytes()).is_err());
        }
    }

    #[test]
    fn restores_workspace_profile_and_reads_only_its_saved_zai_status() {
        let data = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let workspace = crate::workspace::Workspace::open(project.path(), data.path()).unwrap();
        let selection = workspace.profile_file(data.path());
        let profile = Profile::select(data.path(), "test", true).unwrap();
        let other = Profile::select(data.path(), "other", true).unwrap();
        let directory = profile.zcode_home().unwrap().join(".zcode/v2");
        fs::create_dir_all(&directory).unwrap();
        fs::write(
            directory.join("credentials.json"),
            r#"{"oauth:zai:access_token":"encrypted-fixture"}"#,
        )
        .unwrap();
        profile.remember(&selection).unwrap();

        let restored = Profile::remembered(data.path(), &selection).unwrap();
        assert_eq!(restored.id, "test");
        assert_eq!(
            restored.zcode_account().unwrap(),
            serde_json::json!({"method": "Connexion Z.ai enregistrée", "configured":true})
        );
        assert_eq!(
            other.zcode_account().unwrap(),
            serde_json::json!({"method": "Aucune connexion Z.ai enregistrée", "configured":false})
        );
        Profile::default().remember(&selection).unwrap();
        assert!(
            Profile::remembered(data.path(), &selection)
                .unwrap()
                .id
                .is_empty()
        );
    }
}

#[derive(Clone, Default)]
pub struct Profile {
    pub id: String,
    directory: PathBuf,
}

fn valid(id: &str) -> bool {
    let upper = id.to_ascii_uppercase();
    !id.is_empty()
        && id.len() <= 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
        && !matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !(upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper.as_bytes()[3].is_ascii_digit())
}

impl Profile {
    pub fn remembered(data: &Path, file: &Path) -> Option<Self> {
        let mut id = String::new();
        fs::File::open(file)
            .ok()?
            .take(33)
            .read_to_string(&mut id)
            .ok()?;
        Self::select(data, &id, false).ok()
    }

    pub fn remember(&self, file: &Path) -> Result<()> {
        let directory = file.parent().ok_or("Dossier des profils introuvable.")?;
        crate::platform::private_directory(directory, true).map_err(detail)?;
        let mut temporary = tempfile::NamedTempFile::new_in(directory).map_err(detail)?;
        temporary.write_all(self.id.as_bytes()).map_err(detail)?;
        temporary.persist(file).map_err(detail)?;
        Ok(())
    }

    pub fn shortcuts(&self, data: &Path, save: Option<&Value>) -> Result<Value> {
        let directory = if self.id.is_empty() {
            data
        } else {
            self.directory.as_path()
        };
        let path = directory.join("shortcuts.json");
        let Some(values) = save else {
            return Ok(fs::metadata(&path)
                .ok()
                .filter(|meta| meta.len() <= 8192)
                .and_then(|_| fs::read(path).ok())
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({})));
        };
        let values = values
            .as_object()
            .filter(|values| values.len() <= 64)
            .ok_or("Raccourcis invalides.")?;
        for (name, value) in values {
            if !matches!(
                name.as_str(),
                "save"
                    | "quickOpen"
                    | "commands"
                    | "search"
                    | "problems"
                    | "reopen"
                    | "wordWrap"
                    | "agents"
                    | "markdown"
                    | "occurrence"
                    | "allOccurrences"
                    | "gotoLine"
                    | "newDraft"
                    | "newWindow"
                    | "closeWindow"
                    | "closeTab"
                    | "closeAll"
                    | "nextTab"
                    | "previousTab"
                    | "saveAll"
                    | "openFolder"
                    | "shortcuts"
                    | "explorer"
                    | "sourceControl"
                    | "sideBar"
                    | "terminal"
                    | "newTerminal"
                    | "split"
                    | "moveUp"
                    | "moveDown"
                    | "copyUp"
                    | "copyDown"
                    | "cursorUp"
                    | "cursorDown"
                    | "deleteLine"
                    | "insertBelow"
                    | "insertAbove"
                    | "selectLine"
                    | "lineComment"
                    | "blockComment"
                    | "matchingBracket"
                    | "foldAll"
                    | "unfoldAll"
                    | "fold"
                    | "unfold"
                    | "find"
                    | "replace"
                    | "definition"
                    | "implementation"
                    | "references"
                    | "symbols"
            ) {
                return Err("Action de raccourci inconnue.".into());
            }
            value
                .as_str()
                .filter(|value| {
                    !value.is_empty()
                        && value.len() <= 48
                        && value
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b"- /\\`[]".contains(&byte))
                })
                .ok_or("Combinaison de touches invalide.")?;
        }
        let mut temporary = tempfile::NamedTempFile::new_in(directory).map_err(detail)?;
        serde_json::to_writer(&mut temporary, &values).map_err(detail)?;
        temporary.persist(path).map_err(detail)?;
        Ok(Value::Null)
    }

    pub fn zcode_home(&self) -> Option<PathBuf> {
        (!self.id.is_empty()).then(|| self.directory.join("zcode"))
    }

    pub fn zcode_account(&self) -> Result<Value> {
        let file = if let Some(home) = self.zcode_home() {
            home.join(".zcode/v2/credentials.json")
        } else if let Some(file) =
            std::env::var_os("ZCODE_CREDENTIALS_FILE").filter(|file| !file.is_empty())
        {
            let file = PathBuf::from(file);
            if !file.is_absolute() {
                return Ok(Value::Null);
            }
            file
        } else {
            let home = std::env::var_os("ZCODE_DATA_BASE_DIR")
                .filter(|home| !home.is_empty())
                .map(PathBuf::from)
                .or_else(crate::platform::home_directory)
                .ok_or("Dossier de connexion Z.ai indisponible.")?;
            if !home.is_absolute() {
                return Ok(Value::Null);
            }
            home.join(".zcode/v2/credentials.json")
        };
        let file = match fs::File::open(file) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(
                    json!({"method": "Aucune connexion Z.ai enregistrée", "configured":false}),
                );
            }
            Err(error) => return Err(detail(error)),
        };
        let credentials: Value = serde_json::from_reader(file.take(256 * 1024)).map_err(detail)?;
        let saved = credentials["oauth:zai:access_token"]
            .as_str()
            .is_some_and(|entry| !entry.is_empty());
        Ok(
            json!({ "configured":saved, "method": if saved { "Connexion Z.ai enregistrée" } else { "Aucune connexion Z.ai enregistrée" } }),
        )
    }
    pub fn list(data: &Path) -> Value {
        let mut names: Vec<_> = fs::read_dir(data.join("profiles"))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                if !entry.file_type().ok()?.is_dir() {
                    return None;
                }
                let name = entry.file_name().into_string().ok()?;
                valid(&name).then_some(name)
            })
            .collect();
        names.sort_unstable_by_key(|name| name.to_ascii_lowercase());
        json!(names)
    }

    pub fn select(data: &Path, id: &str, create: bool) -> Result<Self> {
        if id == DEFAULT_PROFILE && !create {
            return Ok(Self::default());
        }
        if !valid(id) {
            return Err("Nom de profil invalide. Utilise 1 à 32 lettres ASCII, chiffres, tirets ou underscores.".into());
        }
        let profiles = data.join("profiles");
        crate::platform::private_directory(&profiles, create).map_err(detail)?;
        let directory = profiles.join(id.to_ascii_lowercase());
        if create {
            fs::create_dir(&directory).map_err(detail)?;
        }
        crate::platform::private_directory(&directory, false)
            .map_err(|_| "Le dossier de ce profil est indisponible.")?;
        let codex = directory.join("codex");
        crate::platform::private_directory(&codex, true).map_err(detail)?;
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(codex.join("config.toml"))
        {
            Ok(mut file) => file
                .write_all(b"cli_auth_credentials_store = \"keyring\"\n")
                .map_err(detail)?,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(detail(error)),
        }
        Ok(Self {
            id: id.to_ascii_lowercase(),
            directory,
        })
    }

    pub fn configure(&self, process: &mut Command, agent: &str) {
        if self.id.is_empty() {
            return;
        }
        match agent {
            "codex" => {
                let home = self.directory.join("codex");
                let store = if home.join("auth.json").is_file() {
                    "file"
                } else {
                    "keyring"
                };
                process
                    .env("CODEX_HOME", home)
                    .arg("-c")
                    .arg(format!("cli_auth_credentials_store=\"{store}\""));
                process
                    .env_remove("CODEX_API_KEY")
                    .env_remove("OPENAI_API_KEY");
            }
            "claude" => {
                process
                    .env("CLAUDE_CONFIG_DIR", self.directory.join("claude"))
                    .env_remove("ANTHROPIC_API_KEY")
                    .env_remove("ANTHROPIC_AUTH_TOKEN")
                    .env_remove("CLAUDE_CODE_OAUTH_TOKEN");
            }
            "vibe" => {
                process
                    .env("VIBE_HOME", self.directory.join("vibe"))
                    .env_remove("MISTRAL_API_KEY");
            }
            "zcode" => {
                if let Some(home) = self.zcode_home() {
                    process
                        .env("ZCODE_DATA_BASE_DIR", home)
                        .env_remove("ZCODE_CREDENTIALS_FILE");
                }
            }
            "opencode" => {
                for (variable, folder) in [
                    ("XDG_DATA_HOME", "data"),
                    ("XDG_CONFIG_HOME", "config"),
                    ("XDG_CACHE_HOME", "cache"),
                    ("XDG_STATE_HOME", "state"),
                ] {
                    process.env(variable, self.directory.join("opencode").join(folder));
                }
                for key in [
                    "OPENAI_API_KEY",
                    "ANTHROPIC_API_KEY",
                    "ANTHROPIC_AUTH_TOKEN",
                    "OPENCODE_API_KEY",
                    "GEMINI_API_KEY",
                    "GOOGLE_API_KEY",
                    "MISTRAL_API_KEY",
                ] {
                    process.env_remove(key);
                }
            }
            _ => {}
        }
    }

    pub fn login(&self, root: &Path, agent: &str) -> Result<()> {
        let binary = if agent == "codex" {
            codex::executable(None)?
        } else if matches!(agent, "claude" | "vibe" | "opencode") {
            managed_cli(agent, None)?
        } else {
            return Err("Agent inconnu.".into());
        };
        let mut process = command(binary);
        self.configure(&mut process, agent);
        let args: &[&str] = match agent {
            "codex" => &["login"],
            "vibe" => &["--setup"],
            _ => &["auth", "login"],
        };
        process.args(args).current_dir(root);
        crate::platform::interactive_login(process)
    }

    pub fn zcode_login(
        &self,
        root: &Path,
        data: &Path,
        jobs: &crate::process_job::CommandJobs,
        opened: impl FnOnce(),
    ) -> Result<()> {
        use crate::process_job::with_deadline;

        let mut command = scoped_command(managed_cli("zcode", Some(root))?, root);
        self.configure(&mut command, "zcode");
        command
            .args(["login", "zai", "--no-browser", "--no-color"])
            .current_dir(data)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let (mut child, job) = jobs.spawn(&mut command).map_err(detail)?;
        let result = (|| {
            let stdout = child.stdout.take().ok_or("Sortie ZCode indisponible.")?;
            let mut stdout = BufReader::new(stdout);
            let url = with_deadline(&job, Duration::from_secs(30), || {
                zcode_login_url(&mut stdout)
            })
            .map_err(|_| "ZCode n’a pas fourni de lien de connexion Z.ai valide.")?;
            crate::platform::open_url(&url)
                .map_err(|_| "Impossible d’ouvrir la page de connexion Z.ai.")?;
            opened();
            let status = with_deadline(&job, Duration::from_secs(305), || {
                io::copy(&mut stdout, &mut io::sink())?;
                child.wait()
            })
            .map_err(|_| "La connexion Z.ai a été interrompue.")?;
            if !status.success() {
                return Err(
                    "La connexion Z.ai a échoué ou a expiré. Relance-la depuis Compte et profil."
                        .into(),
                );
            }
            Ok(())
        })();
        if result.is_err() {
            job.stop();
            let _ = child.wait();
        }
        result
    }

    pub fn claude_account(&self, root: &Path) -> Result<Value> {
        let mut process = command(managed_cli("claude", None)?);
        self.configure(&mut process, "claude");
        let result = process
            .args(["auth", "status", "--json"])
            .current_dir(root)
            .output()
            .map_err(detail)?;
        let account: Value = serde_json::from_slice(&result.stdout).map_err(detail)?;
        Ok(
            json!({ "email": account["email"], "method": account["authMethod"], "connected": account["loggedIn"] }),
        )
    }

    pub fn opencode_account(&self, root: &Path) -> Result<Value> {
        let mut process = command(managed_cli("opencode", None)?);
        self.configure(&mut process, "opencode");
        let result = process
            .args(["--standalone", "auth", "list", "--format", "json"])
            .current_dir(root)
            .output()
            .map_err(detail)?;
        if !result.status.success() {
            return Err("État de connexion OpenCode indisponible.".into());
        }
        let values: Value = serde_json::from_slice(&result.stdout).map_err(detail)?;
        let records = values
            .as_array()
            .or_else(|| values["integrations"].as_array());
        let mut identities = Vec::new();
        for record in records.into_iter().flatten() {
            if let Some(name) = [
                "email",
                "label",
                "name",
                "integrationID",
                "providerID",
                "provider",
                "id",
            ]
            .iter()
            .find_map(|key| record[key].as_str())
            .filter(|name| name.len() <= 160)
            {
                identities.push(name);
            }
        }
        Ok(
            json!({ "method": if identities.is_empty() { "Aucun compte fournisseur déclaré".to_owned() } else { identities.join(", ") } }),
        )
    }

    pub fn version(
        &self,
        root: &Path,
        data: &Path,
        jobs: &crate::process_job::CommandJobs,
        agent: &str,
    ) -> Result<Value> {
        let binary = crate::cli_upgrade::binary(agent, root)?;
        let source = if crate::cli_upgrade::vscode_binary(&binary) {
            "Extension VS Code"
        } else {
            if binary
                .components()
                .any(|part| part.as_os_str().eq_ignore_ascii_case("npm"))
            {
                if agent == "zcode" {
                    "Chemin npm"
                } else {
                    "npm"
                }
            } else {
                "Installation locale"
            }
        };
        let mut process = scoped_command(&binary, root);
        self.configure(&mut process, agent);
        process.arg("--version").current_dir(data);
        let output = jobs
            .output_with_timeout(&mut process, 4096, std::time::Duration::from_secs(8))
            .map_err(detail)?;
        if !output.status.success() {
            return Err("Version de la CLI indisponible.".into());
        }
        let text = String::from_utf8_lossy(&output.stdout);
        let version: String = text
            .lines()
            .find(|line| !line.trim().is_empty())
            .unwrap_or_default()
            .trim()
            .chars()
            .filter(|ch| !ch.is_control())
            .take(100)
            .collect();
        if version.is_empty() {
            return Err("Version de la CLI indisponible.".into());
        }
        Ok(
            json!({ "version": version, "source": source, "updatable": crate::cli_upgrade::supported(agent, &binary, root) }),
        )
    }
}
