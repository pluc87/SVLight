use serde_json::{Value, json};
use tauri::Url;

use crate::{Result, workspace::Workspace};

const LIMIT: usize = 512 * 1024;

fn offset(source: &str, position: &Value) -> Option<usize> {
    let row = usize::try_from(position["line"].as_u64()?).ok()?;
    let column = usize::try_from(position["character"].as_u64()?).ok()?;
    let mut lines = source.split('\n');
    let mut start = 0;
    for _ in 0..row {
        start += lines.next()?.len() + 1;
    }
    let raw = lines.next()?;
    let line = raw.strip_suffix('\r').unwrap_or(raw);
    let mut utf16 = 0;
    for (index, ch) in line.char_indices() {
        if utf16 == column {
            return Some(start + index);
        }
        utf16 += ch.len_utf16();
    }
    (utf16 == column).then_some(start + line.len())
}

fn edit(source: &str, edits: &Value) -> Result<String> {
    let edits = edits
        .as_array()
        .filter(|edits| edits.len() <= 200)
        .ok_or("Trop de modifications LSP.")?;
    let mut spans = Vec::new();
    for edit in edits {
        let range = &edit["range"];
        let start = offset(source, &range["start"]).ok_or("Position LSP invalide.")?;
        let end = offset(source, &range["end"])
            .filter(|end| *end >= start)
            .ok_or("Position LSP invalide.")?;
        let text = edit["newText"]
            .as_str()
            .filter(|text| text.len() <= LIMIT)
            .ok_or("Texte LSP invalide.")?;
        spans.push((start, end, text));
    }
    spans.sort_by_key(|(start, end, _)| (*start, *end));
    let mut text = String::new();
    let mut previous = 0;
    for (start, end, insert) in spans {
        if start < previous {
            return Err("Des modifications LSP se chevauchent.".into());
        }
        text.push_str(&source[previous..start]);
        text.push_str(insert);
        if text.len() > LIMIT {
            return Err("L’aperçu LSP est trop volumineux.".into());
        }
        previous = end;
    }
    text.push_str(&source[previous..]);
    Ok(text)
}

pub fn preview(workspace: &Workspace, workspace_edit: &Value) -> Result<Value> {
    let mut pairs = Vec::new();
    if let Some(entries) = workspace_edit["documentChanges"].as_array() {
        for entry in entries {
            let uri = entry["textDocument"]["uri"]
                .as_str()
                .ok_or("Opération de fichier LSP non prise en charge.")?;
            pairs.push((uri, &entry["edits"]));
        }
    } else if let Some(entries) = workspace_edit["changes"].as_object() {
        pairs.extend(entries.iter().map(|(uri, edits)| (uri.as_str(), edits)));
    }
    if pairs.len() > 40 {
        return Err("Trop de fichiers proposés par le serveur LSP.".into());
    }
    let mut files = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut total = 0;
    for (uri, edits) in pairs {
        let path = Url::parse(uri)
            .ok()
            .and_then(|uri| uri.to_file_path().ok())
            .and_then(|path| dunce::canonicalize(path).ok())
            .ok_or("Chemin LSP invalide.")?;
        let name = workspace.reference_name(&path)?;
        if !seen.insert(name.clone()) {
            return Err("Fichier LSP dupliqué.".into());
        }
        let (source, version) = workspace.read(&name)?;
        if source.len() > LIMIT {
            return Err("L’aperçu LSP est trop volumineux.".into());
        }
        let text = edit(&source, edits)?;
        total += text.len();
        if total > LIMIT {
            return Err("L’aperçu LSP est trop volumineux.".into());
        }
        if text != source {
            files.push(json!({"name":name,"version":version,"text":text}));
        }
    }
    Ok(json!(files))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn applies_utf16_ranges_without_changing_existing_line_endings() {
        let changes = json!([{"range":{"start":{"line":0,"character":3},"end":{"line":0,"character":6}},"newText":"new"}]);
        assert_eq!(
            edit("🚀 old\r\nline\n", &changes).unwrap(),
            "🚀 new\r\nline\n"
        );
    }
}
