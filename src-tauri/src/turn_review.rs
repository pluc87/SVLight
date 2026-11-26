use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fs;
use std::io::{Read, Write};
use std::path::Path;

use crate::{
    Result, detail,
    git_workflow::hunks,
    process_job::CommandJobs,
    required,
    workspace::{Workspace, git, git_command},
};
use serde_json::{Value, json};

const MAX_BYTES: usize = 512 * 1024;
const MAX_FILES: usize = 80;
const MAX_CAPTURE: usize = 8 * 1024 * 1024;
type Contents = Option<Vec<u8>>;

struct Baseline {
    head: String,
    dirty: HashMap<String, Result<Contents>>,
}

#[derive(Default)]
pub struct TurnReviews {
    pending: HashMap<String, Baseline>,
    completed: VecDeque<(String, Review)>,
}

struct Review {
    files: HashMap<String, Change>,
    skipped: usize,
}

struct Change {
    before: Contents,
    after: Contents,
    expected: Contents,
    patch: String,
    blocks: Vec<Block>,
    whole: Option<bool>,
}

struct Block {
    old: std::ops::Range<usize>,
    new: std::ops::Range<usize>,
    decision: Option<bool>,
}

fn head(workspace: &Workspace) -> String {
    git(&workspace.root, &["rev-parse", "--verify", "HEAD"])
        .unwrap_or_default()
        .trim()
        .to_owned()
}

fn paths(workspace: &Workspace) -> Result<BTreeSet<String>> {
    let status = workspace.git_status()?;
    Ok(status["changes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| entry["name"].as_str().map(str::to_owned))
        .collect())
}

fn disk(workspace: &Workspace, name: &str) -> Result<Contents> {
    let (_, path) = workspace.watch_path(name)?;
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(detail(error)),
    };
    if !meta.is_file() || meta.len() > MAX_BYTES as u64 {
        return Err("Fichier hors des limites de la revue.".into());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(detail)?
        .take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(detail)?;
    if bytes.len() > MAX_BYTES {
        return Err("Fichier trop volumineux.".into());
    }
    Ok(Some(bytes))
}

fn base(workspace: &Workspace, commit: &str, name: &str, jobs: &CommandJobs) -> Result<Contents> {
    if commit.is_empty() {
        return Ok(None);
    }
    let tree = git(&workspace.root, &["ls-tree", "-z", commit, "--", name])?;
    if tree.is_empty() {
        return Ok(None);
    }
    if !tree.starts_with("100") {
        return Err("Type de fichier non pris en charge.".into());
    }
    let spec = format!("{commit}:{name}");
    let count = git(&workspace.root, &["cat-file", "-s", &spec])?
        .trim()
        .parse::<usize>()
        .map_err(detail)?;
    if count > MAX_BYTES {
        return Err("Fichier trop volumineux.".into());
    }
    let mut command = git_command(&workspace.root)?;
    let output = jobs
        .output(command.current_dir(&workspace.root).args([
            "cat-file",
            "--filters",
            &format!("--path={name}"),
            &spec,
        ]))
        .map_err(detail)?;
    if !output.status.success() || output.stdout.len() > MAX_BYTES {
        return Err("Contenu de référence indisponible.".into());
    }
    Ok(Some(output.stdout))
}

fn patch(
    root: &Path,
    name: &str,
    before: &Contents,
    after: &Contents,
    jobs: &CommandJobs,
) -> Result<(String, Vec<Block>)> {
    let data = |content: &Contents| content.as_deref().unwrap_or_default().to_vec();
    if [before, after].iter().any(|content| {
        content
            .as_ref()
            .is_some_and(|bytes| bytes.contains(&0) || std::str::from_utf8(bytes).is_err())
    }) {
        return Ok((String::new(), Vec::new()));
    }
    let temp = tempfile::tempdir().map_err(detail)?;
    let old = temp.path().join("before");
    let new = temp.path().join("after");
    fs::write(&old, data(before)).map_err(detail)?;
    fs::write(&new, data(after)).map_err(detail)?;
    let output = jobs
        .output(
            git_command(root)?
                .current_dir(root)
                .args([
                    "diff",
                    "--no-index",
                    "--no-color",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--",
                ])
                .args([old, new]),
        )
        .map_err(detail)?;
    if !matches!(output.status.code(), Some(0 | 1)) {
        return Err(detail(String::from_utf8_lossy(&output.stderr)));
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    let (_, pieces) = hunks(&raw);
    let blocks = pieces
        .iter()
        .filter_map(|part| {
            let mut fields = part.lines().next()?.split_ascii_whitespace().skip(1);
            Some(Block {
                old: block_range(fields.next()?)?,
                new: block_range(fields.next()?)?,
                decision: None,
            })
        })
        .collect();
    let text = format!(
        "diff --git a/{name} b/{name}\n--- a/{name}\n+++ b/{name}\n{}",
        pieces.concat()
    );
    Ok((text, blocks))
}

fn block_range(field: &str) -> Option<std::ops::Range<usize>> {
    let (start, count) = field
        .get(1..)?
        .split_once(',')
        .unwrap_or((field.get(1..)?, "1"));
    let start = start.parse::<usize>().ok()?;
    let count = count.parse::<usize>().ok()?;
    let offset = if count == 0 {
        start
    } else {
        start.checked_sub(1)?
    };
    Some(offset..offset + count)
}

impl Change {
    fn restore_blocks(&self, selected: usize) -> Result<Contents> {
        let (Some(before), Some(after)) = (&self.before, &self.after) else {
            return Err("Utilise l’action sur le fichier entier.".into());
        };
        let old: Vec<_> = std::str::from_utf8(before)
            .map_err(detail)?
            .split_inclusive('\n')
            .collect();
        let mut new: Vec<_> = std::str::from_utf8(after)
            .map_err(detail)?
            .split_inclusive('\n')
            .collect();
        for (index, block) in self.blocks.iter().enumerate().rev() {
            if index == selected || block.decision == Some(false) {
                let restore = old.get(block.old.clone()).ok_or("Bloc source invalide.")?;
                if block.new.end > new.len() {
                    return Err("Bloc destination invalide.".into());
                }
                new.splice(block.new.clone(), restore.iter().copied());
            }
        }
        Ok(Some(new.concat().into_bytes()))
    }

    fn info(&self, name: &str, show_patch: bool) -> Value {
        json!({"name":name, "patch":show_patch.then_some(&self.patch), "state":self.whole,
          "blocks":self.blocks.iter().map(|block| block.decision).collect::<Vec<_>>(),
          "partial":self.before.is_some() && self.after.is_some() && self.whole.is_none() })
    }
}

fn restore(
    workspace: &Workspace,
    name: &str,
    expected: &Contents,
    target: &Contents,
) -> Result<()> {
    if &disk(workspace, name)? != expected {
        return Err("Le fichier a changé depuis ce tour. Cette opération pourrait effacer des changements plus récents.".into());
    }
    let (parent, path) = workspace.watch_path(name)?;
    match target {
        None if expected.is_some() => fs::remove_file(path).map_err(detail),
        None => Ok(()),
        Some(bytes) => {
            let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(detail)?;
            temp.write_all(bytes).map_err(detail)?;
            if &disk(workspace, name)? != expected {
                return Err("Le fichier a changé pendant la restauration.".into());
            }
            if expected.is_some() {
                temp.as_file()
                    .set_permissions(path.metadata().map_err(detail)?.permissions())
                    .map_err(detail)?;
                temp.persist(path).map_err(detail)?;
            } else {
                temp.persist_noclobber(path).map_err(detail)?;
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_selected_blocks_against_the_original_baseline() {
        let change = Change {
            before: Some(b"one\ntwo\nthree\nfour\n".to_vec()),
            after: Some(b"first\none\nthree\nlast\n".to_vec()),
            expected: None,
            patch: String::new(),
            blocks: vec![
                Block {
                    old: block_range("-0,0").unwrap(),
                    new: 0..1,
                    decision: Some(false),
                },
                Block {
                    old: 1..2,
                    new: block_range("+2,0").unwrap(),
                    decision: None,
                },
                Block {
                    old: 3..4,
                    new: 3..4,
                    decision: Some(true),
                },
            ],
            whole: None,
        };
        assert_eq!(
            change.restore_blocks(1).unwrap(),
            Some(b"one\ntwo\nthree\nlast\n".to_vec())
        );
    }
}

impl TurnReviews {
    pub fn request(
        &mut self,
        workspace: &Workspace,
        route: &str,
        body: &Value,
        jobs: &CommandJobs,
    ) -> Result<Value> {
        let id = required(body, "id")?;
        if id.len() > 64 || id.is_empty() {
            return Err("Tour invalide.".into());
        }
        if !workspace.git_enabled {
            return Ok(Value::Null);
        }
        match route {
            "review-turn/start" => {
                if self.pending.len() >= 8 || self.pending.contains_key(id) {
                    return Err("Trop de tours ouverts.".into());
                }
                let mut dirty = HashMap::new();
                let mut bytes = 0;
                let names = paths(workspace)?;
                for (index, name) in names.into_iter().enumerate() {
                    let saved = if index >= MAX_FILES || bytes >= MAX_CAPTURE {
                        Err("Limite de capture atteinte.".into())
                    } else {
                        disk(workspace, &name)
                    };
                    bytes += saved
                        .as_ref()
                        .ok()
                        .and_then(|value| value.as_ref())
                        .map_or(0, Vec::len);
                    dirty.insert(name, saved);
                }
                self.pending.insert(
                    id.into(),
                    Baseline {
                        head: head(workspace),
                        dirty,
                    },
                );
                Ok(Value::Null)
            }
            "review-turn/finish" => {
                let Some(mut baseline) = self.pending.remove(id) else {
                    return Ok(Value::Null);
                };
                let mut names = paths(workspace)?;
                names.extend(baseline.dirty.keys().cloned());
                let current_head = head(workspace);
                if !baseline.head.is_empty()
                    && !current_head.is_empty()
                    && baseline.head != current_head
                {
                    let changed = git(
                        &workspace.root,
                        &[
                            "diff",
                            "--name-only",
                            "--no-renames",
                            "-z",
                            &baseline.head,
                            &current_head,
                        ],
                    )?;
                    names.extend(changed.split_terminator('\0').map(str::to_owned));
                }
                if baseline.head.is_empty() && !current_head.is_empty() {
                    let changed = git(
                        &workspace.root,
                        &["ls-tree", "-r", "--name-only", "-z", &current_head],
                    )?;
                    names.extend(changed.split_terminator('\0').map(str::to_owned));
                }
                let mut review = Review {
                    files: HashMap::new(),
                    skipped: 0,
                };
                let mut bytes = 0;
                for name in names {
                    if review.files.len() >= MAX_FILES || bytes >= MAX_CAPTURE {
                        review.skipped += 1;
                        continue;
                    }
                    let before = baseline
                        .dirty
                        .remove(&name)
                        .unwrap_or_else(|| base(workspace, &baseline.head, &name, jobs));
                    let (Ok(before), Ok(after)) = (before, disk(workspace, &name)) else {
                        review.skipped += 1;
                        continue;
                    };
                    if before == after {
                        continue;
                    }
                    let Ok((patch, blocks)) = patch(&workspace.root, &name, &before, &after, jobs)
                    else {
                        review.skipped += 1;
                        continue;
                    };
                    bytes += patch.len()
                        + before.as_ref().map_or(0, Vec::len)
                        + after.as_ref().map_or(0, Vec::len) * 2;
                    review.files.insert(
                        name,
                        Change {
                            before,
                            expected: after.clone(),
                            after,
                            patch,
                            blocks,
                            whole: None,
                        },
                    );
                }
                self.completed.push_back((id.into(), review));
                if self.completed.len() > 4 {
                    self.completed.pop_front();
                }
                self.request(workspace, "review-turn/list", body, jobs)
            }
            "review-turn/list" | "review-turn/diff" | "review-turn/decide" => {
                let (_, review) = self
                    .completed
                    .iter_mut()
                    .find(|(key, _)| key == id)
                    .ok_or("Cette revue a expiré.")?;
                if route == "review-turn/list" {
                    let mut names: Vec<_> = review.files.keys().collect();
                    names.sort_unstable();
                    return Ok(
                        json!({"files":names.into_iter().map(|name| review.files[name].info(name, false)).collect::<Vec<_>>(), "skipped":review.skipped}),
                    );
                }
                let name = required(body, "name")?;
                let change = review
                    .files
                    .get_mut(name)
                    .ok_or("Fichier absent de cette revue.")?;
                if route == "review-turn/diff" {
                    return Ok(change.info(name, true));
                }
                let accept = body["accept"].as_bool().ok_or("Décision invalide.")?;
                if let Some(index) = body["block"].as_u64() {
                    let index = index as usize;
                    if change.whole.is_some()
                        || change
                            .blocks
                            .get(index)
                            .is_none_or(|block| block.decision.is_some())
                    {
                        return Err("Ce bloc est déjà traité ou indisponible.".into());
                    }
                    if !accept {
                        let restored = change.restore_blocks(index)?;
                        restore(workspace, name, &change.expected, &restored)?;
                        change.expected = restored;
                    }
                    change.blocks[index].decision = Some(accept);
                } else {
                    if change.whole.is_some() {
                        return Err("Ce fichier est déjà traité.".into());
                    }
                    if !accept {
                        restore(workspace, name, &change.expected, &change.before)?;
                        change.expected = change.before.clone();
                    }
                    change.whole = Some(accept);
                }
                Ok(change.info(name, true))
            }
            _ => Err("Action de revue inconnue.".into()),
        }
    }
}
