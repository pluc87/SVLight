use std::{
    collections::HashMap,
    path::Path,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

use serde_json::Value;

use crate::{Result, cli_for_workspace, process_job::CommandJobs, scoped_command};

const SUCCESS_TTL: Duration = Duration::from_secs(6 * 60 * 60);
const FAILURE_TTL: Duration = Duration::from_secs(2 * 60);
const MAX_RESPONSE: usize = 1_048_576;

struct Cached {
    expiry: Instant,
    release: Result<Release>,
}

#[derive(Clone)]
pub struct Release {
    pub version: String,
    pub tag: Option<String>,
}

pub fn latest(root: &Path, data: &Path, jobs: &CommandJobs, agent: &str) -> Result<Release> {
    let endpoint = match agent {
        "codex" => "https://registry.npmjs.org/@openai%2fcodex/latest",
        "claude" => "https://registry.npmjs.org/@anthropic-ai%2fclaude-code/stable",
        "vibe" => "https://pypi.org/pypi/mistral-vibe/json",
        "opencode" => "https://registry.npmjs.org/opencode-ai/latest",
        "zcode" => "https://api.github.com/repos/zai-org/ZCode/releases/latest",
        _ => return Err("Agent inconnu.".into()),
    };
    static CACHE: OnceLock<Mutex<HashMap<&'static str, Cached>>> = OnceLock::new();
    let cache = CACHE.get_or_init(Mutex::default);
    if let Some(cached) = cache.lock().unwrap().get(endpoint)
        && cached.expiry > Instant::now()
    {
        return cached.release.clone();
    }
    let result = (|| {
        let response = fetch(root, data, jobs, endpoint)?;
        let mut tag = None;
        let release = match agent {
            "vibe" => response["info"]["version"].clone(),
            "zcode" => {
                let name = response["tag_name"]
                    .as_str()
                    .filter(|tag| tag.strip_prefix('v').is_some_and(stable_version))
                    .ok_or("Version ZCode publiée illisible.")?;
                // The desktop release tag and the embedded CLI use different versions.
                let metadata = format!(
                    "https://raw.githubusercontent.com/zai-org/ZCode/{name}/apps/zcode-cli/package.json"
                );
                tag = Some(name.to_owned());
                fetch(root, data, jobs, &metadata)?["version"].clone()
            }
            _ => response["version"].clone(),
        };
        release
            .as_str()
            .filter(|version| stable_version(version))
            .map(|version| Release {
                version: version.to_owned(),
                tag,
            })
            .ok_or_else(|| "Version publiée illisible.".into())
    })();
    cache.lock().unwrap().insert(
        endpoint,
        Cached {
            expiry: Instant::now()
                + if result.is_ok() {
                    SUCCESS_TTL
                } else {
                    FAILURE_TTL
                },
            release: result.clone(),
        },
    );
    result
}

fn stable_version(value: &str) -> bool {
    let mut parts = value.split('.');
    (0..3).all(|_| {
        parts.next().is_some_and(|part| {
            !part.is_empty() && part.len() <= 8 && part.bytes().all(|byte| byte.is_ascii_digit())
        })
    }) && parts.next().is_none()
}

fn fetch(root: &Path, data: &Path, jobs: &CommandJobs, url: &str) -> Result<Value> {
    let binary = cli_for_workspace("curl", Some(root)).ok_or("curl est indisponible.")?;
    let mut command = scoped_command(binary, root);
    command.current_dir(data).args([
        "--disable",
        "--proto",
        "=https",
        "--fail",
        "--silent",
        "--show-error",
        "--max-time",
        "8",
        "--max-filesize",
        "1048576",
        "--user-agent",
        "SVLight-cli-releases",
        "--",
        url,
    ]);
    let output = jobs
        .output_with_timeout(&mut command, MAX_RESPONSE, Duration::from_secs(10))
        .map_err(|_| "Vérification des mises à jour indisponible.")?;
    if !output.status.success() {
        return Err("Vérification des mises à jour indisponible.".into());
    }
    serde_json::from_slice(&output.stdout).map_err(|_| "Catalogue de versions illisible.".into())
}
