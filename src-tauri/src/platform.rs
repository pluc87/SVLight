use std::ffi::OsString;

#[cfg(unix)]
#[path = "platform/unix.rs"]
mod imp;
#[cfg(windows)]
#[path = "platform/windows.rs"]
mod imp;

pub use imp::{
    apply_execution_policy, apply_pty_policy, background, cli_directories, cli_names,
    directory_key, elevated_shell, executable, home_directory, interactive_login,
    is_executable_link, npm_global_bin, npm_launcher, open_external_file, open_url, outside,
    private_bytes, private_directory, pty_program, rename_file, reveal, same_volume, shell,
    venv_python, vscode_target, zcode_source_install,
};

#[cfg(windows)]
pub use imp::{set_webview_focus, system_shell};

#[cfg(unix)]
pub fn set_webview_focus(_window: &tauri::Window, _focused: bool) {}

pub fn tool_name(name: &str) -> OsString {
    format!("{name}{}", std::env::consts::EXE_SUFFIX).into()
}
