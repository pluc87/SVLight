use std::{fs, io::Write, path::Path};

use serde_json::{Value, json};

use crate::{Result, detail};

const LIMIT: u64 = 64_000;

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        && id.as_bytes()[0].is_ascii_lowercase()
        && !matches!(id, "con" | "prn" | "aux" | "nul")
        && !(id.len() == 4
            && (id.starts_with("com") || id.starts_with("lpt"))
            && id.as_bytes()[3].is_ascii_digit())
}

fn read(path: &Path) -> Result<String> {
    let metadata = fs::symlink_metadata(path).map_err(detail)?;
    if !metadata.is_file() || metadata.len() > LIMIT {
        return Err("Le skill doit être un fichier texte UTF-8 de moins de 64 ko.".into());
    }
    fs::read_to_string(path).map_err(detail)
}

fn info(text: &str) -> Option<(&str, &str)> {
    let text = text.trim_start_matches('\u{feff}');
    let mut lines = text.lines();
    if lines.next()? != "---" {
        return None;
    }
    let mut id: Option<&str> = None;
    let mut description = "";
    for line in lines {
        if line == "---" {
            return id.filter(|id| valid_id(id)).map(|id| (id, description));
        }
        if let Some(value) = line.strip_prefix("name:") {
            id = Some(value.trim().trim_matches(['"', '\'']));
        }
        if let Some(value) = line.strip_prefix("description:") {
            description = value.trim().trim_matches(['"', '\'']);
        }
    }
    None
}

pub fn list(directory: &Path) -> Value {
    let mut entries: Vec<_> = fs::read_dir(directory)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .take(100)
        .filter_map(|entry| {
            let text = read(&entry.path().join("SKILL.md")).ok()?;
            let (id, description) = info(&text)?;
            (entry.file_name() == id).then(|| {
                let description: String = description.chars().take(360).collect();
                (id.to_owned(), description)
            })
        })
        .collect();
    entries.sort_unstable();
    json!(
        entries
            .into_iter()
            .map(|(id, description)| json!({"id":id,"description":description}))
            .collect::<Vec<_>>()
    )
}

pub fn open(directory: &Path, id: &str) -> Result<Value> {
    if !valid_id(id) {
        return Err("Identifiant de skill invalide.".into());
    }
    let skill = directory.join(id);
    if !fs::symlink_metadata(&skill)
        .is_ok_and(|meta| meta.is_dir() && !meta.file_type().is_symlink())
    {
        return Err("Skill introuvable.".into());
    }
    let text = read(&skill.join("SKILL.md"))?;
    if info(&text).is_none_or(|(name, _)| name != id) {
        return Err("En-tête du skill invalide.".into());
    }
    Ok(json!({ "id": id, "text": text }))
}

pub fn import(directory: &Path, path: &Path) -> Result<Value> {
    let text = read(path)?;
    let (id, _) = info(&text).ok_or("Ce SKILL.md doit déclarer un nom valide dans son en-tête.")?;
    fs::create_dir_all(directory).map_err(detail)?;
    let skill = directory.join(id);
    match fs::create_dir(&skill) {
        Ok(()) => (),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            return Err("Ce skill existe déjà dans la bibliothèque.".into());
        }
        Err(error) => return Err(detail(error)),
    }
    let save = (|| -> std::io::Result<()> {
        let mut temporary = tempfile::NamedTempFile::new_in(&skill)?;
        temporary.write_all(text.as_bytes())?;
        temporary.persist_noclobber(skill.join("SKILL.md"))?;
        Ok(())
    })();
    if let Err(error) = save {
        let _ = fs::remove_dir(&skill);
        return Err(detail(error));
    }
    Ok(json!({ "id": id }))
}
