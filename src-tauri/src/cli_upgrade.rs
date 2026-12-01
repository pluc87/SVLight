use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::{OnceLock, RwLock},
    time::Duration,
};

use serde_json::Value;

use crate::{
    Result, cli_for_workspace, cli_releases, codex, managed_cli, process_job::CommandJobs,
    profile::Profile, scoped_command,
};

pub fn gate(agent: &str) -> Result<&'static RwLock<()>> {
    static GATES: [RwLock<()>; 5] = [const { RwLock::new(()) }; 5];
    let index = match agent {
        "codex" => 0,
        "claude" => 1,
        "vibe" => 2,
        "opencode" => 3,
        "zcode" => 4,
        _ => return Err("Agent inconnu.".into()),
    };
    Ok(&GATES[index])
}

pub fn binary(agent: &str, root: &Path) -> Result<PathBuf> {
    if agent == "codex" {
        codex::executable(Some(root))
    } else {
        managed_cli(agent, Some(root))
    }
}

enum Upgrade {
    Native,
    Npm {
        executable: PathBuf,
        install_standalone: bool,
    },
    Uv(PathBuf),
    ZCode {
        node: PathBuf,
        root: PathBuf,
        git: PathBuf,
    },
}

pub fn vscode_binary(binary: &Path) -> bool {
    binary.components().any(|part| {
        part.as_os_str().eq_ignore_ascii_case(".vscode")
            || part.as_os_str().eq_ignore_ascii_case(".vscode-insiders")
    })
}

fn plan(agent: &str, binary: &Path, root: &Path) -> Option<Upgrade> {
    match agent {
        "codex" if vscode_binary(binary) => {
            if std::env::var_os("VSLIGHT_CODEX").is_some() {
                return None;
            }
            Some(Upgrade::Npm {
                executable: cli_for_workspace("npm", Some(root))?,
                install_standalone: true,
            })
        }
        "codex"
            if binary
                .components()
                .any(|part| part.as_os_str().eq_ignore_ascii_case("npm")) =>
        {
            Some(Upgrade::Npm {
                executable: cli_for_workspace("npm", Some(root))?,
                install_standalone: false,
            })
        }
        "codex" | "claude" | "opencode" => Some(Upgrade::Native),
        "vibe" => cli_for_workspace("uv", Some(root)).map(Upgrade::Uv),
        "zcode" => {
            let (node, install_root) = crate::platform::zcode_source_install(binary)?;
            let git = cli_for_workspace("git", Some(root))?;
            Some(Upgrade::ZCode {
                node,
                root: install_root,
                git,
            })
        }
        _ => None,
    }
}

pub fn supported(agent: &str, binary: &Path, root: &Path) -> bool {
    plan(agent, binary, root).is_some()
}

fn version(text: &str) -> Option<([u32; 3], bool)> {
    static PATTERN: OnceLock<regex::Regex> = OnceLock::new();
    let captures = PATTERN
        .get_or_init(|| {
            regex::Regex::new(r"\b([0-9]{1,8})\.([0-9]{1,8})\.([0-9]{1,8})(-[\w.-]+)?").unwrap()
        })
        .captures(text)?;
    Some((
        [
            captures[1].parse().ok()?,
            captures[2].parse().ok()?,
            captures[3].parse().ok()?,
        ],
        captures.get(4).is_none(),
    ))
}

fn output(jobs: &CommandJobs, command: &mut Command, seconds: u64) -> Result<String> {
    let result = jobs
        .output_with_timeout(command, 16_384, Duration::from_secs(seconds))
        .map_err(crate::detail)?;
    if !result.status.success() {
        let error = String::from_utf8_lossy(&result.stderr);
        let suffix: String = error
            .trim()
            .lines()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("")
            .chars()
            .filter(|c| !c.is_control())
            .take(300)
            .collect();
        return Err(if suffix.is_empty() {
            "Le programme de mise à jour a échoué.".into()
        } else {
            format!("Le programme de mise à jour a échoué. {suffix}")
        });
    }
    Ok(String::from_utf8_lossy(&result.stdout).trim().to_owned())
}

pub fn install(
    profile: &Profile,
    root: &Path,
    data: &Path,
    jobs: &CommandJobs,
    agent: &str,
) -> Result<Value> {
    let binary = binary(agent, root)?;
    let plan = plan(agent, &binary, root)
        .ok_or("Utilise le canal d’installation indiqué pour cette CLI.")?;
    let current = profile.version(root, data, jobs, agent)?;
    let local = current["version"]
        .as_str()
        .and_then(version)
        .ok_or("Version locale illisible.")?;
    let release = cli_releases::latest(root, data, jobs, agent)?;
    let target = version(&release.version).ok_or("Version publiée illisible.")?;
    if local >= target {
        return Ok(current);
    }
    let mut command;
    let timeout = match plan {
        Upgrade::Native => {
            command = scoped_command(&binary, root);
            if matches!(agent, "claude" | "codex") {
                profile.configure(&mut command, agent);
                command.arg("update");
            } else {
                if local.0[0] != 1 || target.0[0] != 1 {
                    return Err("La mise à jour intégrée vise OpenCode 1.".into());
                }
                command.args(["upgrade", &format!("v{}", release.version)]);
            }
            180
        }
        Upgrade::Npm {
            executable: npm,
            install_standalone,
        } => {
            let mut prefix = scoped_command(&npm, root);
            prefix.current_dir(data).args(["prefix", "--global"]);
            let prefix = PathBuf::from(output(jobs, &mut prefix, 12)?);
            let prefix = dunce::canonicalize(&prefix).unwrap_or(prefix);
            if !prefix.is_absolute() || !crate::platform::outside(&prefix, root) {
                return Err(
                    "Le dossier npm global doit être situé hors du dossier de travail.".into(),
                );
            }
            if install_standalone {
                let bin = crate::platform::npm_global_bin(&prefix);
                let bin = dunce::canonicalize(&bin).unwrap_or(bin);
                if !crate::cli_directories().iter().any(|dir| {
                    let dir = dunce::canonicalize(dir).unwrap_or_else(|_| dir.clone());
                    crate::platform::directory_key(&dir) == crate::platform::directory_key(&bin)
                }) || !crate::platform::outside(&bin, root)
                {
                    return Err("Le dossier des commandes npm globales doit être accessible dans le PATH de SVLight.".into());
                }
            } else if crate::platform::outside(&binary, &prefix) {
                return Err("Le npm actif ne gère pas cette installation de Codex.".into());
            }
            command = scoped_command(npm, root);
            command
                .args([
                    "install",
                    "--global",
                    "--ignore-scripts",
                    "--no-audit",
                    "--no-fund",
                    "--registry=https://registry.npmjs.org",
                    &format!("@openai/codex@{}", release.version),
                ])
                .arg("--prefix")
                .arg(prefix);
            180
        }
        Upgrade::Uv(uv) => {
            let mut location = scoped_command(&uv, root);
            location.current_dir(data).args(["tool", "dir", "--bin"]);
            let bin =
                dunce::canonicalize(output(jobs, &mut location, 12)?).map_err(crate::detail)?;
            if binary.parent() != Some(bin.as_path()) {
                return Err("Le uv actif ne gère pas cette installation de Vibe.".into());
            }
            command = scoped_command(uv, root);
            command.args(["tool", "upgrade", "mistral-vibe"]);
            240
        }
        Upgrade::ZCode {
            node,
            root: install_root,
            git,
        } => {
            let tag = release
                .tag
                .as_deref()
                .ok_or("Version source de ZCode indisponible.")?;
            command = scoped_command(node, root);
            command
                .arg("-e")
                .arg(include_str!("../../tools/zcode-refresh.cjs"))
                .arg(install_root)
                .arg(git)
                .arg(&binary)
                .arg(tag)
                .arg(&release.version)
                .arg(include_str!("../../tools/zcode-standalone.patch"));
            600
        }
    };
    command.current_dir(data);
    output(jobs, &mut command, timeout)?;
    let installed = profile.version(root, data, jobs, agent)?;
    if installed["version"]
        .as_str()
        .and_then(version)
        .is_none_or(|new| new <= local)
    {
        return Err(
            "La commande s’est terminée, mais la version de la CLI détectée n’a pas changé.".into(),
        );
    }
    Ok(installed)
}
