use crate::{Result, detail, workspace::version};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

const LIMIT: usize = 10;
const MAX_FILE: u64 = 64 * 1024;

#[derive(Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Conversation {
    agent: String,
    id: String,
    title: Option<String>,
    selected: bool,
}

fn file(data: &Path, root: &Path, profile: &str) -> PathBuf {
    let workspace = version(root.as_os_str().as_encoded_bytes());
    data.join("conversation-checkpoints")
        .join(format!("{workspace}-{}.json", version(profile.as_bytes())))
}

fn valid(records: &[Conversation]) -> bool {
    records.len() <= LIMIT
        && records.iter().all(|entry| {
            matches!(
                entry.agent.as_str(),
                "codex" | "claude" | "vibe" | "opencode" | "zcode"
            ) && !entry.id.is_empty()
                && entry.id.len() <= 512
                && entry.title.as_ref().is_none_or(|title| title.len() <= 2048)
        })
}

pub fn load(data: &Path, root: &Path, profile: &str) -> Result<Option<Vec<Conversation>>> {
    let input = match fs::File::open(file(data, root, profile)) {
        Ok(input) => input,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(detail(error)),
    };
    let records: Vec<Conversation> =
        serde_json::from_reader(input.take(MAX_FILE)).map_err(detail)?;
    if !valid(&records) {
        return Err("Sauvegarde des fils illisible.".into());
    }
    Ok(Some(records))
}

pub fn save(data: &Path, root: &Path, profile: &str, records: Vec<Conversation>) -> Result<()> {
    if !valid(&records) {
        return Err("Liste des fils à sauvegarder invalide.".into());
    }
    if load(data, root, profile).ok().flatten().as_ref() == Some(&records) {
        return Ok(());
    }
    let path = file(data, root, profile);
    let directory = path.parent().ok_or("Dossier de sauvegarde indisponible.")?;
    fs::create_dir_all(directory).map_err(detail)?;
    let mut temporary = tempfile::NamedTempFile::new_in(directory).map_err(detail)?;
    serde_json::to_writer(&mut temporary, &records).map_err(detail)?;
    temporary.flush().map_err(detail)?;
    temporary.as_file().sync_all().map_err(detail)?;
    temporary.persist(path).map_err(detail)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoints_are_scoped_and_can_record_an_explicit_empty_session() {
        let data = tempfile::tempdir().unwrap();
        let root = Path::new("one");
        let records = || {
            vec![Conversation {
                agent: "codex".into(),
                id: "thread-id".into(),
                title: None,
                selected: true,
            }]
        };
        save(data.path(), root, "", records()).unwrap();
        assert_eq!(load(data.path(), root, "").unwrap(), Some(records()));
        assert_eq!(load(data.path(), root, "work").unwrap(), None);
        assert_eq!(load(data.path(), Path::new("two"), "").unwrap(), None);
        save(data.path(), root, "", Vec::new()).unwrap();
        assert_eq!(load(data.path(), root, "").unwrap(), Some(Vec::new()));
    }
}
