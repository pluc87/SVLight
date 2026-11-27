use crate::{Result, required, workspace::Workspace};
use serde_json::{Value, json};
use std::collections::HashSet;

const MAX_FILES: usize = 100;
const MAX_TEXT: usize = 2 * 1024 * 1024;

fn substitute(
    text: &str,
    query: &str,
    replacement: &str,
    sensitive: bool,
) -> Result<(String, usize)> {
    let source = if sensitive {
        std::borrow::Cow::Borrowed(text)
    } else {
        text.to_ascii_lowercase().into()
    };
    let needle = if sensitive {
        std::borrow::Cow::Borrowed(query)
    } else {
        query.to_ascii_lowercase().into()
    };
    let mut output = String::new();
    let mut start = 0;
    let mut count = 0;
    for (offset, _) in source.match_indices(needle.as_ref()) {
        output.push_str(&text[start..offset]);
        output.push_str(replacement);
        start = offset + query.len();
        count += 1;
        if output.len() > MAX_TEXT {
            return Err("Le résultat dépasse la taille maximale d’un fichier.".into());
        }
    }
    output.push_str(&text[start..]);
    if output.len() > MAX_TEXT {
        return Err("Le résultat dépasse la taille maximale d’un fichier.".into());
    }
    Ok((output, count))
}

pub fn request(workspace: &Workspace, route: &str, body: &Value) -> Result<Value> {
    let query = required(body, "text")?;
    let replacement = required(body, "replace")?;
    if query.is_empty()
        || query.len() > 500
        || query.contains(['\r', '\n', '\0'])
        || replacement.len() > 4096
        || replacement.contains(['\r', '\n', '\0'])
    {
        return Err(
            "Saisis des textes de recherche et de remplacement sur une seule ligne.".into(),
        );
    }
    let sensitive = body["caseSensitive"] == true;
    if route == "replace/apply" {
        let candidates = body["files"]
            .as_array()
            .filter(|files| files.len() <= MAX_FILES)
            .ok_or("Liste de remplacements invalide.")?;
        let mut seen = HashSet::new();
        let mut results = Vec::new();
        for file in candidates {
            let name = required(file, "name")?;
            let expected = required(file, "version")?;
            if !seen.insert(name) {
                continue;
            }
            let result = workspace.read(name).and_then(|(source, version)| {
                if version != expected {
                    return Err("Le fichier a changé depuis l’aperçu.".into());
                }
                let (text, count) = substitute(&source, query, replacement, sensitive)?;
                if count == 0 || source == text {
                    return Ok(0);
                }
                workspace.save(&json!({"name":name,"version":expected,"text":text}))?;
                Ok(count)
            });
            results.push(match result {
                Ok(count) => json!({"name":name,"count":count}),
                Err(error) => json!({"name":name,"error":error}),
            });
        }
        return Ok(json!(results));
    }
    let listing = workspace.quick_files(false)?;
    let names = listing["files"]
        .as_array()
        .ok_or("Liste de fichiers indisponible.")?;
    let mut files = Vec::new();
    let mut truncated = listing["truncated"] == true;
    let mut budget = 12 * 1024 * 1024;
    for name in names.iter().filter_map(Value::as_str).take(2000) {
        let Ok((source, version)) = workspace.read(name) else {
            continue;
        };
        if files.len() >= MAX_FILES || budget < source.len() {
            truncated = true;
            break;
        }
        budget -= source.len();
        let Ok((text, count)) = substitute(&source, query, replacement, sensitive) else {
            truncated = true;
            continue;
        };
        if count == 0 || text == source {
            continue;
        }
        let (before, after) = source
            .lines()
            .zip(text.lines())
            .find(|(a, b)| a != b)
            .unwrap_or_default();
        files.push(json!({"name":name,"version":version,"count":count,
            "before":before.chars().take(250).collect::<String>(),
            "after":after.chars().take(250).collect::<String>()}));
    }
    Ok(json!({"files":files,"truncated":truncated || names.len() > 2000}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bulk_replace_preserves_case_rules_and_skips_stale_files() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("project");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("first.txt"), "é Cat CAT\r\n").unwrap();
        std::fs::write(root.join("second.txt"), "cat\n").unwrap();
        let workspace = Workspace::open(&root, fixture.path()).unwrap();
        let mut args = json!({"text":"CAT","replace":"dog","caseSensitive":false});
        let preview = request(&workspace, "replace/preview", &args).unwrap();
        args["files"] = preview["files"].clone();
        std::fs::write(root.join("second.txt"), "cat updated\n").unwrap();
        let result = request(&workspace, "replace/apply", &args).unwrap();
        assert!(
            result
                .as_array()
                .unwrap()
                .iter()
                .any(|file| file["name"] == "first.txt" && file["count"] == 2)
        );
        assert!(
            result
                .as_array()
                .unwrap()
                .iter()
                .any(|file| file["name"] == "second.txt" && file["error"].is_string())
        );
        assert_eq!(workspace.read("first.txt").unwrap().0, "é dog dog\r\n");
        assert_eq!(workspace.read("second.txt").unwrap().0, "cat updated\n");
    }
}
