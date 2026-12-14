use std::ffi::{OsStr, OsString};
use std::os::unix::{fs::PermissionsExt, process::CommandExt};
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::{Result, detail};
use portable_pty::CommandBuilder;

pub fn zcode_source_install(_launcher: &Path) -> Option<(PathBuf, PathBuf)> {
    None
}

pub fn private_directory(path: &Path, create: bool) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    if create {
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(path)
            .or_else(|error| {
                if error.kind() == std::io::ErrorKind::AlreadyExists {
                    Ok(())
                } else {
                    Err(error)
                }
            })?;
    }
    if !std::fs::symlink_metadata(path)?.file_type().is_dir() {
        return Err(std::io::Error::other("Dossier de profil invalide."));
    }
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
}

pub fn home_directory() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

pub fn cli_directories() -> Vec<PathBuf> {
    let mut paths = vec![
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/usr/bin"),
        PathBuf::from("/bin"),
    ];
    #[cfg(target_os = "macos")]
    paths.insert(0, PathBuf::from("/opt/homebrew/bin"));
    if let Some(home) = home_directory() {
        paths.push(home.join(".local/bin"));
    }
    paths
}

pub fn cli_names(name: &str) -> Vec<OsString> {
    vec![name.into()]
}
pub fn npm_launcher(name: &str) -> OsString {
    name.into()
}

pub fn npm_global_bin(prefix: &Path) -> PathBuf {
    prefix.join("bin")
}

pub fn venv_python(venv: &Path) -> PathBuf {
    venv.join("bin/python")
}

pub fn vscode_target() -> &'static str {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "darwin-aarch64",
        ("macos", _) => "darwin-x86_64",
        (_, "aarch64") => "linux-aarch64",
        _ => "linux-x86_64",
    }
}

pub fn background(program: impl AsRef<OsStr>) -> Command {
    let mut command = Command::new(program);
    command.process_group(0);
    command
}

pub fn interactive_login(_command: Command) -> Result<()> {
    Err("Lance la connexion de cette CLI dans un terminal système.".into())
}

pub fn apply_execution_policy(_command: &mut Command) {}
pub fn apply_pty_policy(_command: &mut CommandBuilder) {}

pub fn executable(path: &Path) -> bool {
    path.metadata()
        .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

pub fn outside(path: &Path, root: &Path) -> bool {
    !path.starts_with(root)
}
pub fn directory_key(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
pub fn same_volume(_path: &Path, _root: &Path) -> bool {
    true
}

pub fn shell() -> Result<CommandBuilder> {
    let (program, args): (&str, &[&str]) =
        if cfg!(target_os = "macos") && executable(Path::new("/bin/zsh")) {
            ("/bin/zsh", &["-f"])
        } else if executable(Path::new("/bin/bash")) {
            ("/bin/bash", &["--noprofile", "--norc"])
        } else {
            ("/bin/sh", &[])
        };
    let mut command = CommandBuilder::new(program);
    command.args(args);
    command.env_remove("ENV");
    command.env_remove("BASH_ENV");
    Ok(command)
}

pub fn pty_program(path: PathBuf) -> Result<CommandBuilder> {
    Ok(CommandBuilder::new(path))
}

pub fn elevated_shell(_root: &Path) -> Result<()> {
    Err("L’ouverture d’un terminal administrateur n’est disponible que sous Windows.".into())
}

pub fn rename_file(source: &Path, target: &Path) -> std::io::Result<()> {
    std::fs::hard_link(source, target)?;
    if let Err(error) = std::fs::remove_file(source) {
        let _ = std::fs::remove_file(target);
        return Err(error);
    }
    Ok(())
}

pub fn private_bytes() -> Option<usize> {
    None
}

pub fn reveal(_path: &Path, _root: &Path) -> Result<()> {
    Err("Cette action nécessite l’Explorateur Windows.".into())
}

pub fn is_executable_link(_: &Path) -> bool {
    false
}

pub fn open_external_file(_: &Path) -> Result<()> {
    Err("L’ouverture de ce programme est indisponible sur cette plateforme.".into())
}

pub fn open_url(url: &str) -> Result<()> {
    let opener = if cfg!(target_os = "macos") {
        "/usr/bin/open"
    } else {
        "/usr/bin/xdg-open"
    };
    let mut child = Command::new(opener).arg(url).spawn().map_err(detail)?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}
