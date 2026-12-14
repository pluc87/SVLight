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

pub fn zcode_source_install(launcher: &Path) -> Option<(PathBuf, PathBuf)> {
    if !launcher.file_name()?.eq_ignore_ascii_case("zcode.cmd") {
        return None;
    }
    let content = std::fs::read_to_string(launcher).ok()?;
    let [header, node, separator, cli, suffix]: [&str; 5] =
        content.split('"').collect::<Vec<_>>().try_into().ok()?;
    if header.trim() != "@echo off" || separator.trim() != "" || suffix.trim() != "%*" {
        return None;
    }
    let node = dunce::canonicalize(node).ok()?;
    let cli = dunce::canonicalize(cli).ok()?;
    let source = cli.ancestors().nth(6)?;
    let root = source.parent()?;
    if root.file_name()? != "zai-zcode"
        || !source.file_name()?.to_str()?.starts_with("source-v")
        || !cli.ends_with("apps/zcode-cli/packages/cli/dist/zcode.cjs")
        || !node.file_name()?.eq_ignore_ascii_case("node.exe")
        || node.parent()?.parent()? != root
    {
        return None;
    }
    Some((node, root.to_path_buf()))
}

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

pub fn npm_global_bin(prefix: &Path) -> PathBuf {
    prefix.to_path_buf()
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

pub fn system_shell() -> Result<PathBuf> {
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

pub fn rename_file(source: &Path, target: &Path) -> std::io::Result<()> {
    let source = wide(source.as_os_str());
    let target = wide(target.as_os_str());
    if unsafe {
        windows_sys::Win32::Storage::FileSystem::MoveFileExW(source.as_ptr(), target.as_ptr(), 0)
    } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

pub fn set_webview_focus(window: &tauri::Window, focused: bool) {
    use tauri::Manager;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        ICoreWebView2_19,
    };
    use windows_core::Interface;

    let Some(webview) = window.get_webview_window(window.label()) else {
        return;
    };
    let target = if focused {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
    } else {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
    };
    let _ = webview.with_webview(move |native| unsafe {
        // Older WebView2 runtimes can omit this interface.
        if let Ok(core) = native.controller().CoreWebView2()
            && let Ok(memory) = core.cast::<ICoreWebView2_19>()
        {
            let _ = memory.SetMemoryUsageTargetLevel(target);
        }
    });
}

pub fn private_bytes() -> Option<usize> {
    use windows_sys::Win32::System::{
        ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX},
        Threading::GetCurrentProcess,
    };
    let mut info = PROCESS_MEMORY_COUNTERS_EX::default();
    info.cb = std::mem::size_of_val(&info) as u32;
    let ok = unsafe {
        GetProcessMemoryInfo(
            GetCurrentProcess(),
            (&mut info as *mut PROCESS_MEMORY_COUNTERS_EX).cast(),
            info.cb,
        )
    };
    (ok != 0).then_some(info.PrivateUsage)
}

pub fn reveal(path: &Path, root: &Path) -> Result<()> {
    let windows = std::env::var_os("SystemRoot").ok_or("Dossier système indisponible.")?;
    let explorer =
        crate::checked_executable(PathBuf::from(windows).join("explorer.exe"), Some(root))
            .ok_or("Explorateur Windows introuvable.")?;
    let program = wide(explorer.as_os_str());
    let mut parameter = OsString::from(if path.is_dir() { "\"" } else { "/select,\"" });
    parameter.push(path);
    parameter.push("\"");
    let argument = wide(&parameter);
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            windows_sys::w!("open"),
            program.as_ptr(),
            argument.as_ptr(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    } as isize;
    if result <= 32 {
        return Err("Impossible d’ouvrir l’Explorateur Windows.".into());
    }
    Ok(())
}

pub fn is_executable_link(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("exe"))
}

pub fn open_external_file(path: &Path) -> Result<()> {
    let program = wide(path.as_os_str());
    let directory = wide(
        path.parent()
            .ok_or("Dossier du programme introuvable.")?
            .as_os_str(),
    );
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            windows_sys::w!("open"),
            program.as_ptr(),
            std::ptr::null(),
            directory.as_ptr(),
            SW_SHOWNORMAL,
        )
    } as isize;
    if result <= 32 {
        return Err(
            "Windows n’a pas pu ouvrir ce fichier. Vérifie son application par défaut.".into(),
        );
    }
    Ok(())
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
