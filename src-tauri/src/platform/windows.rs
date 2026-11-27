use std::ffi::{OsStr, OsString};
use std::os::windows::{
    ffi::{OsStrExt, OsStringExt},
    process::CommandExt,
};
use std::path::{Component, Path, PathBuf};
use std::process::Command;

use portable_pty::CommandBuilder;
use windows_sys::Win32::{
    System::SystemInformation::GetSystemDirectoryW,
    UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
};

use crate::{Result, detail};

pub fn home_directory() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").map(PathBuf::from)
}

pub fn cli_directories() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(home) = home_directory() {
        paths.push(home.join(".local/bin"));
    }
    if let Some(data) = std::env::var_os("APPDATA") {
        paths.push(PathBuf::from(data).join("npm"));
    }
    paths
}

pub fn cli_names(name: &str) -> Vec<OsString> {
    ["exe", "cmd", "bat"]
        .map(|ext| format!("{name}.{ext}").into())
        .into()
}

pub fn npm_launcher(name: &str) -> OsString {
    format!("{name}.cmd").into()
}

pub fn venv_python(venv: &Path) -> PathBuf {
    venv.join("Scripts/python.exe")
}

pub fn vscode_target() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "windows-aarch64"
    } else {
        "windows-x86_64"
    }
}

pub fn background(program: impl AsRef<OsStr>) -> Command {
    let mut command = Command::new(program);
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    command
}

pub fn interactive_login(mut command: Command) -> Result<()> {
    command
        .creation_flags(0x00000010)
        .spawn()
        .map(|_| ())
        .map_err(detail)
}

pub fn apply_execution_policy(command: &mut Command) {
    command.env("NoDefaultCurrentDirectoryInExePath", "1");
}

pub fn apply_pty_policy(command: &mut CommandBuilder) {
    command.env("NoDefaultCurrentDirectoryInExePath", "1");
}

pub fn executable(path: &Path) -> bool {
    path.is_file()
}

pub fn outside(path: &Path, root: &Path) -> bool {
    let mut candidate = path.components();
    !root.components().all(|part| {
        candidate
            .next()
            .is_some_and(|component| component.as_os_str().eq_ignore_ascii_case(part.as_os_str()))
    })
}

pub fn directory_key(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/").to_lowercase()
}

pub fn same_volume(path: &Path, root: &Path) -> bool {
    match (path.components().next(), root.components().next()) {
        (Some(Component::Prefix(path)), Some(Component::Prefix(root))) => {
            path.as_os_str().eq_ignore_ascii_case(root.as_os_str())
        }
        _ => false,
    }
}

fn system_shell() -> Result<PathBuf> {
    let mut directory = [0u16; 512];
    let size =
        unsafe { GetSystemDirectoryW(directory.as_mut_ptr(), directory.len() as u32) } as usize;
    if size == 0 || size >= directory.len() {
        return Err("Le dossier système de Windows est indisponible.".into());
    }
    Ok(PathBuf::from(OsString::from_wide(&directory[..size]))
        .join("WindowsPowerShell/v1.0/powershell.exe"))
}

pub fn shell() -> Result<CommandBuilder> {
    let mut command = CommandBuilder::new(system_shell()?);
    command.args(["-NoLogo", "-NoProfile"]);
    Ok(command)
}

pub fn private_directory(path: &Path, create: bool) -> std::io::Result<()> {
    if create {
        std::fs::create_dir(path).or_else(|error| {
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
    Ok(())
}

pub fn pty_program(path: PathBuf) -> Result<CommandBuilder> {
    let extension = path
        .extension()
        .and_then(OsStr::to_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !matches!(extension.as_str(), "cmd" | "bat") {
        return Ok(CommandBuilder::new(path));
    }
    if path
        .to_string_lossy()
        .contains(['"', '%', '&', '|', '<', '>', '^', '!', '\r', '\n'])
    {
        return Err("Chemin de la CLI incompatible avec cmd.exe.".into());
    }
    let mut command = CommandBuilder::new("cmd.exe");
    command.args(["/d", "/c", "call"]);
    command.arg(path);
    Ok(command)
}

fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain([0]).collect()
}

pub fn elevated_shell(root: &Path) -> Result<()> {
    let program = wide(system_shell()?.as_os_str());
    let cwd = wide(root.as_os_str());
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            windows_sys::w!("runas"),
            program.as_ptr(),
            windows_sys::w!("-NoLogo -NoProfile -NoExit"),
            cwd.as_ptr(),
            SW_SHOWNORMAL,
        )
    } as isize;
    if result > 32 {
        return Ok(());
    }
    Err(if result == 5 {
        "Demande administrateur refusée ou annulée.".into()
    } else {
        format!("Windows n’a pas pu ouvrir PowerShell administrateur ({result}).")
    })
}

pub fn open_url(url: &str) -> Result<()> {
    let url = wide(OsStr::new(url));
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            windows_sys::w!("open"),
            url.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    } as isize;
    if result > 32 {
        Ok(())
    } else {
        Err("Le navigateur n’a pas pu ouvrir la page d’installation.".into())
    }
}
