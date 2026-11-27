use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use crate::{
    Result, detail,
    platform::private_directory,
    required,
    workspace::{Workspace, file_limit, version},
};
use serde_json::{Value, json};

const PER_FILE: usize = 50;
const FILES: usize = 20;
const MAX_BYTES: u64 = 32 * 1024 * 1024;

fn bucket(workspace: &Workspace, name: &str) -> PathBuf {
    workspace.history_dir.join(version(name.as_bytes()))
}

fn entries(path: &Path, directories: bool) -> Vec<(String, PathBuf, u64)> {
    let mut entries: Vec<_> = fs::read_dir(path)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let metadata = fs::symlink_metadata(entry.path()).ok()?;
            let id = entry.file_name().into_string().ok()?;
            let valid = if directories {
                metadata.is_dir() && id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
            } else {
                metadata.is_file() && id.len() == 20 && id.bytes().all(|b| b.is_ascii_digit())
            };
            valid.then(|| (id, entry.path(), metadata.len()))
        })
        .collect();
    entries.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    entries
}

fn prune(root: &Path) {
    let mut files: Vec<_> = entries(root, true)
        .into_iter()
        .map(|(_, folder, _)| {
            let versions = entries(&folder, false);
            (
                versions.first().map(|(id, _, _)| id.clone()),
                folder,
                versions,
            )
        })
        .collect();
    files.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    let mut snapshots = Vec::new();
    for (index, (_, folder, versions)) in files.into_iter().enumerate() {
        for (number, (id, path, size)) in versions.into_iter().enumerate() {
            if index >= FILES || number >= PER_FILE {
                let _ = fs::remove_file(path);
            } else {
                snapshots.push((id, path, size));
            }
        }
        if index >= FILES {
            let _ = fs::remove_dir(folder);
        }
    }
    snapshots.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    let mut bytes = 0;
    for (_, path, size) in snapshots {
        bytes += size;
        if bytes > MAX_BYTES {
            let _ = fs::remove_file(path);
        }
    }
}

pub fn record(workspace: &Workspace, name: &str, previous: &str) -> Result<()> {
    let root = &workspace.history_dir;
    let parent = root.parent().ok_or("Dossier historique invalide.")?;
    let bucket = bucket(workspace, name);
    for dir in [parent, root.as_path(), bucket.as_path()] {
        private_directory(dir, true).map_err(detail)?;
    }
    if let Some((_, last, _)) = entries(&bucket, false).first()
        && fs::read(last).is_ok_and(|bytes| bytes == previous.as_bytes())
    {
        return Ok(());
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(detail)?
        .as_nanos();
    let mut snapshot = tempfile::NamedTempFile::new_in(&bucket).map_err(detail)?;
    snapshot.write_all(previous.as_bytes()).map_err(detail)?;
    snapshot
        .persist_noclobber(bucket.join(format!("{nanos:020}")))
        .map_err(detail)?;
    prune(root);
    Ok(())
}

pub fn request(workspace: &Workspace, route: &str, body: &Value) -> Result<Value> {
    let path = workspace.local_path(required(body, "name")?)?;
    let name = workspace.reference_name(&path)?;
    let bucket = bucket(workspace, &name);
    let accessible = [
        workspace.history_dir.parent(),
        Some(workspace.history_dir.as_path()),
        Some(bucket.as_path()),
    ]
    .into_iter()
    .flatten()
    .all(|dir| fs::symlink_metadata(dir).is_ok_and(|metadata| metadata.is_dir()));
    let versions = if accessible {
        entries(&bucket, false)
    } else {
        Vec::new()
    };
    if route == "history/list" {
        return Ok(json!(
            versions
                .into_iter()
                .take(PER_FILE)
                .filter_map(|(id, _, bytes)| {
                    let timestamp = (id.parse::<u128>().ok()? / 1_000_000) as u64;
                    Some(json!({"id":id,"timestamp":timestamp,"bytes":bytes}))
                })
                .collect::<Vec<_>>()
        ));
    }
    let id = required(body, "id")?;
    let (_, snapshot, size) = versions
        .into_iter()
        .find(|(entry, _, _)| entry == id)
        .ok_or("Version locale indisponible.")?;
    let limit = file_limit(&path);
    if size > limit {
        return Err("Version locale trop volumineuse.".into());
    }
    let mut text = String::new();
    fs::File::open(snapshot)
        .map_err(detail)?
        .take(limit + 1)
        .read_to_string(&mut text)
        .map_err(detail)?;
    if text.len() as u64 > limit {
        return Err("Version locale trop volumineuse.".into());
    }
    if route == "history/restore" {
        return workspace
            .save(&json!({"name":name,"text":text,"version":required(body, "version")?}));
    }
    Ok(json!({"text":text}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshots_keep_pre_save_text_and_restore_checks_the_version() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("project");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("story.txt"), b"initial\n").unwrap();
        let workspace = Workspace::open(&root, fixture.path()).unwrap();
        let initial = workspace.read("story.txt").unwrap().1;
        let current = workspace
            .save(&json!({"name":"story.txt","text":"next\n","version":initial}))
            .unwrap();
        let list = request(&workspace, "history/list", &json!({"name":"story.txt"})).unwrap();
        let id = list[0]["id"].as_str().unwrap();
        assert_eq!(
            request(
                &workspace,
                "history/read",
                &json!({"name":"story.txt","id":id})
            )
            .unwrap()["text"],
            "initial\n"
        );
        assert!(
            request(
                &workspace,
                "history/restore",
                &json!({"name":"story.txt","id":id,"version":"old"})
            )
            .is_err()
        );
        request(
            &workspace,
            "history/restore",
            &json!({"name":"story.txt","id":id,"version":current["version"]}),
        )
        .unwrap();
        assert_eq!(workspace.read("story.txt").unwrap().0, "initial\n");
    }
}
