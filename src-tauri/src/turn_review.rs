use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fs;
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex, Weak,
    atomic::{AtomicU8, Ordering},
};
use std::time::SystemTime;

use crate::{
    Result, detail,
    git_workflow::{ancestor, clean, command, hunks},
    process_job::CommandJobs,
    required,
    workspace::{Workspace, git, git_command},
};
use serde_json::{Value, json};

const MAX_BYTES: usize = 512 * 1024;
const MAX_FILES: usize = 80;
const MAX_CAPTURE: usize = 8 * 1024 * 1024;
const MAX_BACKUPS: usize = 20;
type Contents = Option<Vec<u8>>;
const OVERLAP: u8 = 1;
const EDITOR_WRITE: u8 = 2;

#[derive(Default)]
pub struct TurnActivity(Mutex<HashMap<PathBuf, Vec<Weak<AtomicU8>>>>);

impl TurnActivity {
    fn begin(&self, root: &Path) -> Arc<AtomicU8> {
        let mut map = self.0.lock().unwrap();
        map.retain(|_, active| {
            active.retain(|flag| flag.strong_count() != 0);
            !active.is_empty()
        });
        let active = map.entry(root.to_path_buf()).or_default();
        let flags = Arc::new(AtomicU8::new(0));
        for other in active.iter().filter_map(Weak::upgrade) {
            other.fetch_or(OVERLAP, Ordering::Relaxed);
            flags.fetch_or(OVERLAP, Ordering::Relaxed);
        }
        active.push(Arc::downgrade(&flags));
        flags
    }

    fn finish(&self, root: &Path, flags: &Arc<AtomicU8>) -> u8 {
        let mut map = self.0.lock().unwrap();
        if let Some(active) = map.get_mut(root) {
            let weak = Arc::downgrade(flags);
            active.retain(|other| other.strong_count() != 0 && !Weak::ptr_eq(other, &weak));
            if active.is_empty() {
                map.remove(root);
            }
        }
        flags.load(Ordering::Relaxed)
    }

    fn has_active(&self, root: &Path) -> bool {
        self.0
            .lock()
            .unwrap()
            .get(root)
            .is_some_and(|active| active.iter().any(|flag| flag.strong_count() > 0))
    }

    pub fn editor_saved(&self, root: &Path) {
        if let Some(active) = self.0.lock().unwrap().get(root) {
            for flag in active.iter().filter_map(Weak::upgrade) {
                flag.fetch_or(EDITOR_WRITE, Ordering::Relaxed);
            }
        }
    }
}

#[derive(PartialEq, Eq)]
struct Stamp {
    bytes: u64,
    modified: Option<SystemTime>,
}

type DiskStamp = std::result::Result<Option<Stamp>, ()>;

enum BaselineFile {
    Content(Contents),
    Metadata(DiskStamp),
}

struct Baseline {
    head: String,
    branch: String,
    dirty: HashMap<String, BaselineFile>,
    flags: Arc<AtomicU8>,
}

#[derive(Default)]
pub struct TurnReviews {
    pending: HashMap<String, Baseline>,
    completed: VecDeque<(String, Review)>,
}

struct Review {
    history: Value,
    branch: String,
    files: HashMap<String, Change>,
    skipped: usize,
    flags: u8,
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

fn stamp(workspace: &Workspace, name: &str) -> DiskStamp {
    let (_, path) = workspace.watch_path(name).map_err(|_| ())?;
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(Stamp {
            bytes: meta.len(),
            modified: meta.modified().ok(),
        })),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(()),
    }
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
        .output_limited(
            command
                .current_dir(&workspace.root)
                .args(["cat-file", "blob", &spec]),
            MAX_BYTES + 1,
        )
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
    let name: String = name
        .chars()
        .map(|character| {
            if character.is_control() {
                '�'
            } else {
                character
            }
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

fn prune_backups(root: &Path, jobs: &CommandJobs) -> Result<()> {
    let refs = command(
        jobs,
        root,
        &[
            "for-each-ref",
            "--format=%(refname)%09%(objectname)",
            "refs/svlight/",
        ],
    )?;
    let mut backups: Vec<_> = refs
        .lines()
        .filter_map(|record| {
            let (name, object) = record.split_once('\t')?;
            let id = name
                .strip_prefix("refs/svlight/turn-")
                .or_else(|| name.strip_prefix("refs/svlight/restored-"))?;
            if !matches!(object.len(), 40 | 64)
                || !object.bytes().all(|byte| byte.is_ascii_hexdigit())
            {
                return None;
            }
            let time = id
                .split_once('-')
                .and_then(|(time, _)| {
                    (time.len() == 13)
                        .then(|| time.parse::<u64>().ok())
                        .flatten()
                })
                .unwrap_or(0);
            Some((time, name, object))
        })
        .collect();
    if backups.len() <= MAX_BACKUPS {
        return Ok(());
    }
    backups.sort_unstable_by(|a, b| b.cmp(a));
    let mut input = tempfile::tempfile().map_err(detail)?;
    for (_, name, object) in backups.into_iter().skip(MAX_BACKUPS) {
        writeln!(input, "delete {name} {object}").map_err(detail)?;
    }
    input.rewind().map_err(detail)?;
    let output = jobs
        .output_with_timeout(
            git_command(root)?
                .current_dir(root)
                .stdin(input)
                .args(["update-ref", "--stdin"]),
            4096,
            std::time::Duration::from_secs(15),
        )
        .map_err(detail)?;
    if !output.status.success() {
        return Err(detail(String::from_utf8_lossy(&output.stderr).trim()));
    }
    Ok(())
}

fn history_change(
    workspace: &Workspace,
    jobs: &CommandJobs,
    baseline: &Baseline,
    current: &str,
) -> Result<Value> {
    if baseline.head.is_empty() || current.is_empty() || baseline.head == current {
        return Ok(Value::Null);
    }
    let root = &workspace.root;
    let commits = |from: &str, to: &str| {
        command(
            jobs,
            root,
            &["log", "-20", "--format=%h %s", &format!("{from}..{to}")],
        )
    };
    let rewritten = !ancestor(jobs, root, &baseline.head, current)?;
    let branch = command(jobs, root, &["symbolic-ref", "--quiet", "HEAD"]).unwrap_or_default();
    Ok(json!({
        "before": baseline.head,
        "after": current,
        "removed": commits(current, &baseline.head)?,
        "added": commits(&baseline.head, current)?,
        "rewritten": rewritten,
        "restorable": !baseline.branch.is_empty() && branch.trim() == baseline.branch,
    }))
}

impl TurnReviews {
    pub fn request(
        &mut self,
        workspace: &Workspace,
        route: &str,
        body: &Value,
        jobs: &CommandJobs,
        activity: &TurnActivity,
    ) -> Result<Value> {
        let id = required(body, "id")?;
        if id.len() > 64
            || id.is_empty()
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        {
            return Err("Tour invalide.".into());
        }
        if !workspace.git_enabled {
            return Ok(Value::Null);
        }
        let backup = format!("refs/svlight/turn-{id}");
        match route {
            "review-turn/start" => {
                if self.pending.len() >= 8 || self.pending.contains_key(id) {
                    return Err("Trop de tours ouverts.".into());
                }
                let mut dirty = HashMap::new();
                let mut bytes = 0;
                let flags = activity.begin(&workspace.root);
                let start = head(workspace);
                let branch = command(jobs, &workspace.root, &["symbolic-ref", "--quiet", "HEAD"])
                    .unwrap_or_default()
                    .trim()
                    .to_owned();
                let names = paths(workspace)?;
                for (index, name) in names.into_iter().enumerate() {
                    let saved = if index < MAX_FILES
                        && bytes < MAX_CAPTURE
                        && let Ok(content) = disk(workspace, &name)
                    {
                        bytes += content.as_ref().map_or(0, Vec::len);
                        BaselineFile::Content(content)
                    } else {
                        BaselineFile::Metadata(stamp(workspace, &name))
                    };
                    dirty.insert(name, saved);
                }
                if !start.is_empty() {
                    command(jobs, &workspace.root, &["update-ref", &backup, &start, ""])?;
                    if let Err(error) = prune_backups(&workspace.root, jobs) {
                        eprintln!("Revue Git : {error}");
                    }
                }
                self.pending.insert(
                    id.into(),
                    Baseline {
                        head: start,
                        branch,
                        dirty,
                        flags,
                    },
                );
                Ok(Value::Null)
            }
            "review-turn/finish" => {
                let Some(mut baseline) = self.pending.remove(id) else {
                    return Ok(Value::Null);
                };
                let flags = activity.finish(&workspace.root, &baseline.flags);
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
                    history: history_change(workspace, jobs, &baseline, &current_head)?,
                    branch: baseline.branch,
                    files: HashMap::new(),
                    skipped: 0,
                    flags,
                };
                let mut bytes = 0;
                for name in names {
                    let before = match baseline.dirty.remove(&name) {
                        Some(BaselineFile::Content(content)) => Ok(content),
                        Some(BaselineFile::Metadata(before)) => {
                            if before != stamp(workspace, &name) {
                                review.skipped += 1;
                            }
                            continue;
                        }
                        None => base(workspace, &baseline.head, &name, jobs),
                    };
                    let (Ok(before), Ok(after)) = (before, disk(workspace, &name)) else {
                        review.skipped += 1;
                        continue;
                    };
                    if before == after {
                        continue;
                    }
                    if review.files.len() >= MAX_FILES || bytes >= MAX_CAPTURE {
                        review.skipped += 1;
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
                self.request(workspace, "review-turn/list", body, jobs, activity)
            }
            "review-turn/list"
            | "review-turn/diff"
            | "review-turn/decide"
            | "review-turn/restore-head" => {
                let (_, review) = self
                    .completed
                    .iter_mut()
                    .find(|(key, _)| key == id)
                    .ok_or("Cette revue a expiré.")?;
                if route == "review-turn/restore-head" {
                    if body["confirmed"] != true
                        || review.history["restorable"] != true
                        || activity.has_active(&workspace.root)
                    {
                        return Err(
                            "Confirme la restauration et attends la fin des tours actifs.".into(),
                        );
                    }
                    let root = &workspace.root;
                    clean(jobs, root)?;
                    let branch = command(jobs, root, &["symbolic-ref", "--quiet", "HEAD"])?;
                    let reference = command(jobs, root, &["rev-parse", "--verify", &backup])?;
                    if review.history["before"] != reference.trim()
                        || review.history["after"] != head(workspace)
                        || review.branch != branch.trim()
                    {
                        return Err(
                            "La branche, le HEAD ou la sauvegarde a changé depuis le tour.".into(),
                        );
                    }
                    let recovery = format!("refs/svlight/restored-{id}");
                    let previous = review.history["after"]
                        .as_str()
                        .ok_or("Commit après le tour indisponible.")?;
                    command(jobs, root, &["update-ref", &recovery, previous])?;
                    command(jobs, root, &["reset", "--keep", reference.trim()])?;
                    if let Err(error) = prune_backups(root, jobs) {
                        eprintln!("Revue Git : {error}");
                    }
                    review.history["restorable"] = Value::Bool(false);
                    return Ok(Value::Null);
                }
                if route == "review-turn/list" {
                    let mut names: Vec<_> = review.files.keys().collect();
                    names.sort_unstable();
                    return Ok(
                        json!({"files":names.into_iter().map(|name| review.files[name].info(name, false)).collect::<Vec<_>>(),
                            "history":review.history, "skipped":review.skipped, "overlap": review.flags & OVERLAP != 0, "editorWrite": review.flags & EDITOR_WRITE != 0}),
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
                if !accept && body["confirmUnattributed"] != true {
                    return Err(
                        "Confirme l’annulation de ce changement dont l’auteur est inconnu.".into(),
                    );
                }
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

#[cfg(test)]
mod tests {
    #[test]
    fn retains_twenty_recent_backups_and_preserves_other_refs() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path();
        git(root, &["init", "-b", "main"]).unwrap();
        git(root, &["config", "user.name", "Fixture"]).unwrap();
        git(root, &["config", "user.email", "fixture@example.invalid"]).unwrap();
        git(root, &["commit", "--allow-empty", "-m", "Initial"]).unwrap();
        git(root, &["update-ref", "refs/svlight/custom", "HEAD"]).unwrap();
        for time in 1_800_000_000_000..1_800_000_000_022_i64 {
            git(
                root,
                &[
                    "update-ref",
                    &format!("refs/svlight/turn-{time}-fixture"),
                    "HEAD",
                ],
            )
            .unwrap();
        }
        prune_backups(root, &CommandJobs::default()).unwrap();
        let kept = git(
            root,
            &["for-each-ref", "--format=%(refname)", "refs/svlight/"],
        )
        .unwrap();
        assert_eq!(kept.lines().count(), 21);
        assert!(kept.contains("refs/svlight/custom"));
        assert!(!kept.contains("turn-1800000000000-fixture"));
        assert!(kept.contains("turn-1800000000002-fixture"));
        assert!(kept.contains("turn-1800000000021-fixture"));
    }

    #[test]
    fn protects_and_restores_rewritten_history_only_from_a_clean_tree() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("project");
        fs::create_dir(&root).unwrap();
        git(&root, &["init", "-b", "main"]).unwrap();
        git(&root, &["config", "user.name", "Fixture"]).unwrap();
        git(&root, &["config", "user.email", "fixture@example.invalid"]).unwrap();
        git(&root, &["commit", "--allow-empty", "-m", "Before"]).unwrap();
        let workspace = Workspace::open(&root, fixture.path()).unwrap();
        let jobs = CommandJobs::default();
        let activity = TurnActivity::default();
        let mut reviews = TurnReviews::default();
        let before = head(&workspace);
        let body = json!({"id":"rewrite","confirmed":true});
        reviews
            .request(&workspace, "review-turn/start", &body, &jobs, &activity)
            .unwrap();
        assert_eq!(
            git(&root, &["rev-parse", "refs/svlight/turn-rewrite"])
                .unwrap()
                .trim(),
            before
        );
        git(
            &root,
            &["commit", "--amend", "--allow-empty", "-m", "After"],
        )
        .unwrap();
        let result = reviews
            .request(&workspace, "review-turn/finish", &body, &jobs, &activity)
            .unwrap();
        assert_eq!(result["history"]["rewritten"], true);
        assert!(
            result["history"]["removed"]
                .as_str()
                .unwrap()
                .contains("Before")
        );
        assert!(
            result["history"]["added"]
                .as_str()
                .unwrap()
                .contains("After")
        );
        fs::write(root.join("untracked.txt"), "keep").unwrap();
        assert!(
            reviews
                .request(
                    &workspace,
                    "review-turn/restore-head",
                    &body,
                    &jobs,
                    &activity
                )
                .is_err()
        );
        fs::remove_file(root.join("untracked.txt")).unwrap();
        let after = head(&workspace);
        reviews
            .request(
                &workspace,
                "review-turn/restore-head",
                &body,
                &jobs,
                &activity,
            )
            .unwrap();
        assert_eq!(head(&workspace), before);
        assert_eq!(
            git(&root, &["rev-parse", "refs/svlight/restored-rewrite"])
                .unwrap()
                .trim(),
            after
        );
    }
    use super::*;

    #[test]
    fn tracks_overlapping_turns_and_editor_writes_by_workspace() {
        let activity = TurnActivity::default();
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let first = activity.begin(a.path());
        let isolated = activity.begin(b.path());
        let second = activity.begin(a.path());
        activity.editor_saved(a.path());
        assert_eq!(activity.finish(a.path(), &first), OVERLAP | EDITOR_WRITE);
        assert_eq!(activity.finish(a.path(), &second), OVERLAP | EDITOR_WRITE);
        assert_eq!(activity.finish(b.path(), &isolated), 0);
        let next = activity.begin(a.path());
        assert_eq!(activity.finish(a.path(), &next), 0);
    }

    #[test]
    fn counts_only_changed_files_beyond_the_capture_limit() {
        let fixture = tempfile::tempdir().unwrap();
        let dir = fixture.path();
        git(dir, &["init", "-b", "main"]).unwrap();
        for index in 0..=MAX_FILES {
            fs::write(dir.join(format!("{index:03}.txt")), "avant").unwrap();
        }
        let workspace = Workspace::open(dir, dir).unwrap();
        let jobs = CommandJobs::default();
        let activity = TurnActivity::default();
        let mut reviews = TurnReviews::default();
        let initial = json!({"id": "unchanged"});
        reviews
            .request(&workspace, "review-turn/start", &initial, &jobs, &activity)
            .unwrap();
        let unchanged = reviews
            .request(&workspace, "review-turn/finish", &initial, &jobs, &activity)
            .unwrap();
        assert_eq!(unchanged["skipped"], 0);
        let update = json!({"id":"changed"});
        reviews
            .request(&workspace, "review-turn/start", &update, &jobs, &activity)
            .unwrap();
        fs::write(dir.join(format!("{MAX_FILES:03}.txt")), "contenu différent").unwrap();
        let changed = reviews
            .request(&workspace, "review-turn/finish", &update, &jobs, &activity)
            .unwrap();
        assert_eq!(changed["skipped"], 1);
        assert!(changed["files"].as_array().unwrap().is_empty());
    }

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
