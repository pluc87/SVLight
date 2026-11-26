use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::{Value, json};
use tauri::WebviewWindow;

use crate::{Result, detail, emit, platform::directory_key, workspace::Workspace};

type Targets = HashMap<String, String>;

pub struct FileWatch {
    watcher: RecommendedWatcher,
    directories: HashSet<PathBuf>,
    targets: Arc<Mutex<Targets>>,
}

impl FileWatch {
    pub fn new(window: WebviewWindow) -> Result<Self> {
        let targets = Arc::new(Mutex::new(Targets::new()));
        let tracked = targets.clone();
        let watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
            let names = {
                let names = tracked.lock().unwrap();
                match result {
                    Ok(event) if matches!(event.kind, EventKind::Access(_)) => return,
                    Ok(event) if !event.need_rescan() => event
                        .paths
                        .iter()
                        .filter_map(|path| names.get(&directory_key(path)).cloned())
                        .collect::<Vec<_>>(),
                    _ => names.values().cloned().collect(),
                }
            };
            if !names.is_empty() {
                emit(&window, json!({"type":"open-file-change", "names":names}));
            }
        })
        .map_err(detail)?;
        Ok(Self {
            watcher,
            directories: HashSet::new(),
            targets,
        })
    }

    pub fn replace(&mut self, workspace: &Workspace, body: &Value) -> Result<Value> {
        let names = body["names"]
            .as_array()
            .ok_or("Liste de fichiers invalide.")?;
        if names.len() > 256 {
            return Err("La surveillance se limite à 256 fichiers ouverts.".into());
        }
        let mut dirs = HashSet::new();
        let mut tracked = Targets::new();
        for entry in names {
            let name = entry.as_str().ok_or("Nom de fichier invalide.")?;
            if let Ok((parent, path)) = workspace.watch_path(name) {
                tracked.insert(directory_key(&path), name.to_owned());
                dirs.insert(parent);
            }
        }
        *self.targets.lock().unwrap() = tracked;
        for path in self
            .directories
            .difference(&dirs)
            .cloned()
            .collect::<Vec<_>>()
        {
            let _ = self.watcher.unwatch(&path);
            self.directories.remove(&path);
        }
        for path in dirs {
            if !self.directories.contains(&path) {
                self.watcher
                    .watch(&path, RecursiveMode::NonRecursive)
                    .map_err(detail)?;
                self.directories.insert(path);
            }
        }
        Ok(Value::Null)
    }
}
