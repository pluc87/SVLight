//! Install the pinned adapter only on explicit approval, outside the project.
use crate::{
    Result, checked_executable, cli_for_workspace, detail, platform, process_job::CommandJobs,
    scoped_command, workspace::Workspace,
};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::WebviewWindow;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

const PACKAGE: &str = include_str!("../../tools/claude-acp/package.json");
const LOCK: &str = include_str!("../../tools/claude-acp/package-lock.json");
static INSTALL: Mutex<()> = Mutex::new(());

fn launcher(folder: &Path) -> PathBuf {
    folder
        .join("node_modules/.bin")
        .join(platform::npm_launcher("claude-agent-acp"))
}

pub fn prepare(
    window: &WebviewWindow,
    workspace: &Workspace,
    data: &Path,
    jobs: &CommandJobs,
    english: bool,
) -> Result<PathBuf> {
    let root = &workspace.root;
    let folder = data.join("claude-acp-0.113.0");
    let installed = || checked_executable(launcher(&folder), Some(root));
    if let Some(path) = installed() {
        return Ok(path);
    }
    let _guard = INSTALL
        .try_lock()
        .map_err(|_| "Installation de Claude ACP en cours. Réessaie dans un instant.")?;
    if let Some(path) = installed() {
        return Ok(path);
    }
    if !platform::outside(&dunce::canonicalize(data).map_err(detail)?, root) || folder.exists() {
        return Err("Dossier d’installation de Claude ACP indisponible.".into());
    }
    let npm = cli_for_workspace("npm", Some(root))
        .ok_or("Claude ACP nécessite Node.js 22 ou supérieur avec npm.")?;
    let node = cli_for_workspace("node", Some(root))
        .ok_or("Claude ACP nécessite Node.js 22 ou supérieur avec npm.")?;
    let output = jobs
        .output_with_timeout(
            scoped_command(node, root)
                .current_dir(data)
                .arg("--version"),
            128,
            Duration::from_secs(8),
        )
        .map_err(detail)?;
    if !output.status.success()
        || String::from_utf8_lossy(&output.stdout)
            .trim()
            .trim_start_matches('v')
            .split('.')
            .next()
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or_default()
            < 22
    {
        return Err("Claude ACP nécessite Node.js 22 ou supérieur avec npm.".into());
    }
    let (message, yes, no) = if english {
        (
            "Download and install Claude ACP 0.113.0 and its dependencies via npm for this Windows account? Claude Code is installed separately.",
            "Install",
            "Cancel",
        )
    } else {
        (
            "Télécharger et installer Claude ACP 0.113.0 et ses dépendances via npm pour ce compte Windows ? Claude Code s’installe séparément.",
            "Installer",
            "Annuler",
        )
    };
    if !window
        .dialog()
        .message(message)
        .title("SVLight · Claude ACP")
        .buttons(MessageDialogButtons::OkCancelCustom(yes.into(), no.into()))
        .blocking_show()
    {
        return Err("Installation de Claude ACP annulée.".into());
    }
    if !workspace.trusted(data) {
        return Err("Ce dossier est en mode restreint.".into());
    }
    let stage = tempfile::tempdir_in(data).map_err(detail)?;
    fs::write(stage.path().join("package.json"), PACKAGE).map_err(detail)?;
    fs::write(stage.path().join("package-lock.json"), LOCK).map_err(detail)?;
    let mut command = scoped_command(npm, root);
    command.current_dir(stage.path()).args([
        "ci",
        "--ignore-scripts",
        "--omit=optional",
        "--no-audit",
        "--no-fund",
        "--prefer-offline",
    ]);
    let failed =
        "Installation de Claude ACP impossible. Vérifie npm et ta connexion, puis réessaie.";
    let result = jobs
        .output_with_timeout(&mut command, 4096, Duration::from_secs(180))
        .map_err(|_| failed)?;
    if !result.status.success() || !launcher(stage.path()).is_file() || !workspace.trusted(data) {
        return Err(failed.into());
    }
    if fs::rename(stage.path(), &folder).is_err() && installed().is_none() {
        return Err(failed.into());
    }
    installed().ok_or_else(|| failed.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bundled_claude_version_matches_lock_and_install_directory() {
        let package: serde_json::Value = serde_json::from_str(PACKAGE).unwrap();
        let lock: serde_json::Value = serde_json::from_str(LOCK).unwrap();
        let name = "@agentclientprotocol/claude-agent-acp";
        assert_eq!(package["dependencies"][name], "0.113.0");
        assert_eq!(
            lock["packages"][format!("node_modules/{name}")]["version"],
            "0.113.0"
        );
    }
}
