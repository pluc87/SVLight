use crate::{Result, required, workspace::Workspace};
use serde_json::{Value, json};
use std::collections::HashSet;

const MAX_FILES: usize = 100;
const MAX_TEXT: usize = 2 * 1024 * 1024;

pub fn regex_search(workspace: &Workspace, body: &Value, trusted: bool) -> Result<Value> {
    let regex = pattern(required(body, "text")?, body["caseSensitive"] == true)?;
    let listing = workspace.quick_files(trusted)?;
    let names = listing["files"]
        .as_array()
        .ok_or("Liste de fichiers indisponible.")?;
    let mut budget = 12 * 1024 * 1024;
    let mut hits = Vec::new();
    let mut truncated = listing["truncated"] == true || names.len() > 2000;
    for name in names.iter().filter_map(Value::as_str).take(2000) {
        let Ok((text, _)) = workspace.read(name) else {
            continue;
        };
        if budget < text.len() {
            truncated = true;
            break;
        }
        budget -= text.len();
        for (line, value) in text.lines().enumerate() {
            let Some(found) = regex.find(value) else {
                continue;
            };
            if hits.len() == 200 {
                return Ok(json!({"hits":hits,"truncated":true}));
            }
            hits.push(json!({"name":name,"line":line+1,"column":value[..found.start()].encode_utf16().count()+1,
                "preview":value.trim().chars().take(250).collect::<String>()}));
        }
    }
    Ok(json!({"hits":hits,"truncated":truncated}))
}

fn pattern(query: &str, sensitive: bool) -> Result<regex::Regex> {
    if query.is_empty() || query.len() > 500 || query.contains(['\r', '\n', '\0']) {
        return Err("Saisis une expression régulière sur une seule ligne.".into());
    }
    regex::RegexBuilder::new(query)
        .case_insensitive(!sensitive)
        .size_limit(256 * 1024)
        .dfa_size_limit(256 * 1024)
        .build()
        .map_err(|_| "Expression régulière invalide ou trop complexe.".into())
}

fn substitute_regex(
    text: &str,
    regex: &regex::Regex,
    replacement: &str,
) -> Result<(String, usize)> {
    let mut result = String::new();
    let mut count = 0;
    for raw in text.split_inclusive('\n') {
        let line = raw
            .strip_suffix("\r\n")
            .or_else(|| raw.strip_suffix('\n'))
            .unwrap_or(raw);
        let mut cursor = 0;
        for captures in regex.captures_iter(line) {
            let found = captures.get(0).expect("capture complète");
            result.push_str(&line[cursor..found.start()]);
            captures.expand(replacement, &mut result);
            cursor = found.end();
            count += 1;
            if result.len() > MAX_TEXT {
                return Err("Le résultat dépasse la taille maximale d’un fichier.".into());
            }
        }
        result.push_str(&raw[cursor..]);
        if result.len() > MAX_TEXT {
            return Err("Le résultat dépasse la taille maximale d’un fichier.".into());
        }
    }
    Ok((result, count))
}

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
    let regex = (body["regex"] == true)
        .then(|| pattern(query, sensitive))
        .transpose()?;
    let replace = |source: &str| match &regex {
        Some(regex) => substitute_regex(source, regex, replacement),
        None => substitute(source, query, replacement, sensitive),
    };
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
                let (text, count) = replace(&source)?;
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
        let Ok((text, count)) = replace(&source) else {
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
    fn regex_search_and_replacement_share_matches_and_capture_groups() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("project");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("file.txt"), "🚀 cat = 42\r\nbird\n").unwrap();
        let workspace = Workspace::open(&root, fixture.path()).unwrap();
        let mut body = json!({"text":r"(\w+) = (\d+)$","replace":"$2:$1","regex":true});
        let found = regex_search(&workspace, &body, false).unwrap();
        assert_eq!(found["hits"][0]["column"], 4);
        let preview = request(&workspace, "replace/preview", &body).unwrap();
        body["files"] = preview["files"].clone();
        request(&workspace, "replace/apply", &body).unwrap();
        assert_eq!(workspace.read("file.txt").unwrap().0, "🚀 42:cat\r\nbird\n");
    }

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
