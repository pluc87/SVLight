use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::Path,
};

const MAX_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PENDING: usize = 150;
const MAX_REVISION: u64 = (1 << 53) - 1;

#[derive(Deserialize, Serialize)]
struct Snapshot {
    revision: u64,
    groups: Value,
}

fn validate(groups: &Value) -> Result<(), String> {
    let invalid = || "Le format des fils liés est illisible.".to_owned();
    let groups = groups.as_array().ok_or_else(invalid)?;
    let mut group_ids = std::collections::HashSet::new();
    for group in groups {
        if !group_ids.insert(
            group["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or_else(invalid)?,
        ) || !group["members"].is_array()
            || !group["notes"].is_array()
        {
            return Err(invalid());
        }
        let Some(exchange) = group.get("exchange").filter(|value| !value.is_null()) else {
            continue;
        };
        let queue = exchange["queue"].as_array().ok_or_else(invalid)?;
        let journal = exchange["journal"].as_array().ok_or_else(invalid)?;
        let mut ids = std::collections::HashSet::new();
        let mut active = Vec::new();
        for entry in queue.iter().chain(journal) {
            let id = entry["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or_else(invalid)?;
            if !ids.insert(id) || entry["to"].as_str().is_none_or(str::is_empty) {
                return Err(invalid());
            }
            if matches!(
                entry["phase"].as_str(),
                Some("reserved" | "submitting" | "accepted")
            ) {
                if entry["attemptId"].as_str().is_none_or(str::is_empty) {
                    return Err(invalid());
                }
                active.push(id);
            }
        }
        let empty = Vec::new();
        let in_flight = match exchange.get("inFlight") {
            Some(value) => value.as_array().ok_or_else(invalid)?,
            None => &empty,
        };
        if active.len() != in_flight.len()
            || active
                .iter()
                .any(|id| !in_flight.iter().any(|value| value.as_str() == Some(id)))
            || queue.len() + active.len() > MAX_PENDING
        {
            return Err(invalid());
        }
    }
    Ok(())
}

pub fn request(data: &Path, root: &Path, profile: &str, body: &Value) -> Result<Value, String> {
    let scope = json!([root, profile]);
    if body["scope"] != scope {
        return Err("Le dossier ou le profil des fils liés a changé.".into());
    }
    let directory = data.join("thread-exchange").join("v1");
    let id = crate::workspace::version(&serde_json::to_vec(&scope).map_err(crate::detail)?);
    let operation = body["operation"].as_str();
    if !matches!(operation, Some("read" | "commit")) {
        return Err("Opération de messagerie inconnue.".into());
    }
    let path = directory.join(format!("{id}.json"));
    if operation == Some("read") && !path.try_exists().map_err(crate::detail)? {
        return Ok(Value::Null);
    }
    fs::create_dir_all(&directory).map_err(crate::detail)?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join(format!("{id}.lock")))
        .map_err(crate::detail)?;
    lock.lock().map_err(crate::detail)?;
    let current = match File::open(&path) {
        Ok(mut input) => {
            let mut bytes = Vec::new();
            Read::by_ref(&mut input)
                .take(MAX_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(crate::detail)?;
            if bytes.len() as u64 > MAX_BYTES {
                return Err("Le stockage des fils liés dépasse sa limite.".into());
            }
            Some(serde_json::from_slice::<Snapshot>(&bytes).map_err(crate::detail)?)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(crate::detail(error)),
    };
    if operation == Some("read") {
        return match current {
            Some(snapshot) if body["revision"].as_u64() == Some(snapshot.revision) => {
                Ok(json!({ "unchanged": true }))
            }
            Some(snapshot) => {
                validate(&snapshot.groups)?;
                serde_json::to_value(snapshot).map_err(crate::detail)
            }
            None => Ok(Value::Null),
        };
    }

    let revision = current.as_ref().map_or(0, |snapshot| snapshot.revision);
    if body["revision"].as_u64() != Some(revision) {
        return Ok(json!({ "conflict": true }));
    }
    if revision >= MAX_REVISION {
        return Err("La révision des fils liés dépasse sa limite.".into());
    }
    validate(&body["groups"])?;
    let snapshot = Snapshot {
        revision: revision + 1,
        groups: body["groups"].clone(),
    };
    let bytes = serde_json::to_vec(&snapshot).map_err(crate::detail)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Le stockage des fils liés dépasse sa limite.".into());
    }
    let mut temporary = tempfile::NamedTempFile::new_in(&directory).map_err(crate::detail)?;
    temporary.write_all(&bytes).map_err(crate::detail)?;
    temporary.as_file().sync_all().map_err(crate::detail)?;
    temporary.persist(path).map_err(crate::detail)?;
    #[cfg(unix)]
    File::open(&directory)
        .and_then(|directory| directory.sync_all())
        .map_err(crate::detail)?;
    Ok(json!({ "revision": snapshot.revision }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_writers_share_one_revision_and_scope() {
        let data = tempfile::tempdir().unwrap();
        let scope = json!(["fixture", "work"]);
        let root = Path::new("fixture");
        let barrier = std::sync::Barrier::new(2);
        let write = || {
            barrier.wait();
            request(
                data.path(),
                root,
                "work",
                &json!({
                    "scope": scope, "operation": "commit", "revision": 0, "groups": []
                }),
            )
            .unwrap()
        };
        let (one, two) = std::thread::scope(|threads| {
            let other = threads.spawn(write);
            (write(), other.join().unwrap())
        });
        assert!(
            one["revision"] == 1 && two["conflict"] == true
                || two["revision"] == 1 && one["conflict"] == true
        );
        let read = json!({ "scope": scope, "operation": "read" });
        assert_eq!(
            request(data.path(), root, "work", &read).unwrap()["revision"],
            1
        );
        assert!(request(data.path(), root, "private", &read).is_err());
    }

    #[test]
    fn rejects_duplicate_message_ids_without_replacing_the_file() {
        let data = tempfile::tempdir().unwrap();
        let root = Path::new("fixture");
        let mut write = json!({
            "scope": ["fixture", ""], "operation": "commit", "revision": 0,
            "groups": [{ "id": "group", "members": [], "notes": [],
                         "exchange": { "queue": [{ "id": "message", "to": "agent" }], "journal": [] } }]
        });
        assert_eq!(
            request(data.path(), root, "", &write).unwrap()["revision"],
            1
        );
        write["revision"] = json!(1);
        write["groups"][0]["exchange"]["journal"] = json!([{ "id": "message", "to": "agent" }]);
        assert!(request(data.path(), root, "", &write).is_err());
        assert_eq!(
            request(
                data.path(),
                root,
                "",
                &json!({
                    "scope": ["fixture", ""], "operation": "read"
                })
            )
            .unwrap()["revision"],
            1
        );
    }

    #[test]
    fn recipient_snapshot_is_shared_by_windows_and_separate_by_workspace_and_profile() {
        let data = tempfile::tempdir().unwrap();
        let root = Path::new("fixture");
        let recipient = json!(["vibe", "same-session-id"]).to_string();
        let reserved = json!({
            "id": "message", "to": recipient, "attemptId": "attempt-one", "phase": "reserved"
        });
        let groups = json!([{
            "id": "group", "members": [], "notes": [],
            "exchange": { "queue": [], "journal": [reserved], "inFlight": ["message"] }
        }]);
        let mut write = json!({
            "scope": ["fixture", "work"], "operation": "commit", "revision": 0, "groups": groups
        });
        assert_eq!(
            request(data.path(), root, "work", &write).unwrap()["revision"],
            1
        );
        write["groups"][0]["exchange"]["journal"][0]["attemptId"] = json!("attempt-two");
        assert_eq!(
            request(data.path(), root, "work", &write).unwrap()["conflict"],
            true
        );
        let read = json!({ "scope": ["fixture", "work"], "operation": "read" });
        let recovered = request(data.path(), root, "work", &read).unwrap();
        assert_eq!(recovered["groups"][0]["exchange"]["journal"][0], reserved);
        for (different_root, different_profile) in [("fixture", "private"), ("other", "work")] {
            let read = json!({ "scope": [different_root, different_profile], "operation": "read" });
            assert_eq!(
                request(
                    data.path(),
                    Path::new(different_root),
                    different_profile,
                    &read
                )
                .unwrap(),
                Value::Null
            );
        }
    }
}
