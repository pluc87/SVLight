use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::{Result, codex, command, detail, managed_cli, scoped_command};

const DEFAULT_PROFILE: &str = "";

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
                .filter(|meta| meta.len() <= 4096)
                .and_then(|_| fs::read(path).ok())
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({})));
        };
        let values = values
            .as_object()
            .filter(|values| values.len() <= 12)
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
            ) {
                return Err("Action de raccourci inconnue.".into());
            }
            let key = value
                .as_str()
                .filter(|value| {
                    !value.is_empty()
                        && value.len() <= 24
                        && value
                            .bytes()
                            .all(|byte| byte.is_ascii_alphabetic() || byte == b'-')
                })
                .ok_or("Combinaison de touches invalide.")?;
            if !key.contains('-') {
                return Err("Un modificateur est obligatoire.".into());
            }
        }
        let mut temporary = tempfile::NamedTempFile::new_in(directory).map_err(detail)?;
        serde_json::to_writer(&mut temporary, &values).map_err(detail)?;
        temporary.persist(path).map_err(detail)?;
        Ok(Value::Null)
    }

    pub fn zcode_home(&self) -> Option<PathBuf> {
        (!self.id.is_empty()).then(|| self.directory.join("zcode"))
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

    pub fn version(&self, root: &Path, data: &Path, agent: &str) -> Result<Value> {
        let binary = match agent {
            "codex" => codex::executable(Some(root))?,
            "claude" | "vibe" | "opencode" | "zcode" => managed_cli(agent, Some(root))?,
            _ => return Err("Agent inconnu.".into()),
        };
        let source = if binary
            .components()
            .any(|part| part.as_os_str().eq_ignore_ascii_case(".vscode"))
        {
            "Extension VS Code"
        } else {
            if binary
                .components()
                .any(|part| part.as_os_str().eq_ignore_ascii_case("npm"))
            {
                "npm"
            } else {
                "Installation locale"
            }
        };
        let mut process = scoped_command(&binary, root);
        self.configure(&mut process, agent);
        let output = process
            .arg("--version")
            .current_dir(data)
            .output()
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
        Ok(json!({ "version": version, "source": source }))
    }
}
