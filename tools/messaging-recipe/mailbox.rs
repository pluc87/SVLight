use serde_json::{Value, json};
use std::{fs, path::PathBuf, time::Duration};
use tauri::WebviewWindow;

fn mailbox(window: &WebviewWindow) -> Option<PathBuf> {
    let path = std::env::args_os().find_map(|arg| {
        arg.to_str()?
            .strip_prefix("--recipe-mailbox=")
            .map(PathBuf::from)
    })?;
    Some(path.join(window.label()))
}

// Compiled into the isolated recipe binary only.
pub fn launch(window: WebviewWindow) {
    let Some(directory) = mailbox(&window) else {
        return;
    };
    fs::create_dir_all(&directory).expect("recipe mailbox");
    std::thread::spawn(move || {
        let request = directory.join("request.json");
        while directory.is_dir() {
            if let Ok(raw) = fs::read_to_string(&request) {
                let _ = fs::remove_file(&request);
                if let Ok(message) = serde_json::from_str::<Value>(&raw) {
                    let expression = message["expression"].as_str().unwrap_or("null");
                    let id = message["id"].to_string();
                    let _ = window.eval(format!(
                        "(async()=>{{const body={{id:{id}}};try{{body.result=await ({expression});}}catch(error){{body.error=error?.message??String(error)}}window.__TAURI_INTERNALS__.invoke('desktop_request',{{route:'recipe/result',params:{{}},body}})}})()"
                    ));
                }
            }
            std::thread::sleep(Duration::from_millis(40));
        }
    });
}

pub fn result(window: &WebviewWindow, body: &Value) -> Result<Value, String> {
    let directory = mailbox(window).ok_or("Missing recipe mailbox")?;
    let id = body["id"]
        .as_str()
        .filter(|id| id.len() == 36 && id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-'))
        .ok_or("Invalid request id")?;
    let temporary = directory.join(format!("{id}.tmp"));
    fs::write(&temporary, body.to_string()).map_err(crate::detail)?;
    fs::rename(temporary, directory.join(format!("{id}.json"))).map_err(crate::detail)?;
    Ok(json!(true))
}
