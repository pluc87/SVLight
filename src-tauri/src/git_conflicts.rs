use std::collections::BTreeSet;

use serde_json::{Value, json};

use crate::{
    Result, git_workflow::command, process_job::CommandJobs, required, workspace::Workspace,
};

struct Conflict<'a> {
    start: usize,
    end: usize,
    ours: &'a str,
    theirs: &'a str,
}

fn marker(line: &str, symbol: u8, size: usize) -> bool {
    let width = line.bytes().take_while(|byte| *byte == symbol).count();
    width == size && line[size..].starts_with([' ', '\r', '\n'])
}

fn blocks(text: &str) -> Result<Vec<Conflict<'_>>> {
    let mut lines = text.split_inclusive('\n');
    let mut offset = 0;
    let mut result = Vec::new();
    while let Some(line) = lines.next() {
        let start = offset;
        offset += line.len();
        let size = line.bytes().take_while(|byte| *byte == b'<').count();
        if size < 3 || !marker(line, b'<', size) {
            continue;
        }
        let ours_start = offset;
        let mut ours_end = None;
        let mut theirs_start = None;
        for line in lines.by_ref() {
            let at = offset;
            offset += line.len();
            if marker(line, b'|', size) && theirs_start.is_none() {
                ours_end.get_or_insert(at);
            } else if marker(line, b'=', size) && theirs_start.is_none() {
                ours_end.get_or_insert(at);
                theirs_start = Some(offset);
            } else if marker(line, b'>', size)
                && let (Some(ours), Some(theirs)) = (ours_end, theirs_start)
            {
                result.push(Conflict {
                    start,
                    end: offset,
                    ours: &text[ours_start..ours],
                    theirs: &text[theirs..at],
                });
                break;
            }
        }
        if result.last().is_none_or(|block| block.start != start) || result.len() > 100 {
            return Err("Marqueurs de conflit incomplets ou trop nombreux. Résous ce fichier dans l’éditeur.".into());
        }
    }
    Ok(result)
}

pub fn request(
    workspace: &Workspace,
    route: &str,
    body: &Value,
    jobs: &CommandJobs,
) -> Result<Value> {
    let root = &workspace.root;
    let list = command(jobs, root, &["ls-files", "--unmerged", "-z"])?;
    if !list.is_empty() && !list.ends_with('\0') {
        return Err("La liste des conflits est trop volumineuse.".into());
    }
    let mut names = BTreeSet::new();
    for entry in list.split_terminator('\0') {
        if let Some((_, name)) = entry.split_once('\t')
            && workspace.watch_path(name).is_ok()
        {
            names.insert(name);
        }
    }
    if route == "git/conflicts" {
        return Ok(json!(names));
    }
    let name = required(body, "name")?;
    if !names.contains(name) {
        return Err("Ce fichier n’est plus en conflit.".into());
    }
    let (text, version) = workspace.read(name)?;
    let parts = blocks(&text)?;
    if route == "git/conflict" {
        return Ok(
            json!({"version": version, "blocks": parts.iter().enumerate().map(|(index, block)| json!({
            "index":index, "ours": block.ours, "theirs":block.theirs,
        })).collect::<Vec<_>>()}),
        );
    }
    if required(body, "version")? != version {
        return Err("Le fichier a changé. Rouvre la résolution.".into());
    }
    let choice = required(body, "choice")?;
    if choice == "stage" && parts.is_empty() {
        return workspace.request("stage", &Value::Null, body);
    }
    let index = body["index"].as_u64().ok_or("Bloc invalide.")?;
    let block = parts
        .get(index as usize)
        .ok_or("Ce bloc n’est plus disponible.")?;
    let mut merged = String::from(&text[..block.start]);
    match choice {
        "ours" => merged.push_str(block.ours),
        "theirs" => merged.push_str(block.theirs),
        "both" => {
            merged.push_str(block.ours);
            merged.push_str(block.theirs);
        }
        _ => return Err("Choix de résolution inconnu.".into()),
    }
    merged.push_str(&text[block.end..]);
    workspace.save(&json!({"name":name,"text":merged,"version":version}))?;
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_diff3_preserving_crlf_and_multiple_blocks() {
        let text = "<<<<<<< a\r\nours\r\n||||||| base\r\nold\r\n=======\r\ntheirs\r\n>>>>>>> b\r\nkeep\n<<<< ours\n====\nnew\n>>>> theirs\n";
        let parsed = blocks(text).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].ours, "ours\r\n");
        assert_eq!(parsed[0].theirs, "theirs\r\n");
        assert_eq!(&text[parsed[0].end..parsed[1].start], "keep\n");
        assert_eq!(parsed[1].ours, "");
        assert!(blocks("<<<<<<< damaged\n").is_err());
    }
}
