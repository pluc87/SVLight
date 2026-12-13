use std::io::Write;
use std::path::Path;
use std::process::Stdio;

use serde_json::{Value, json};

use crate::{
    Result, detail,
    process_job::{CommandJobs, ProcessJob},
    required,
    workspace::{Workspace, git, git_command, git_name, version},
};

pub fn hunks(diff: &str) -> (&str, Vec<&str>) {
    let mut offset = 0;
    let mut starts = Vec::new();
    for line in diff.split_inclusive('\n') {
        if line.starts_with("@@ ") {
            starts.push(offset);
        } else if offset != 0 && line.starts_with("diff --git ") {
            return (diff, Vec::new());
        }
        offset += line.len();
    }
    let header = &diff[..starts.first().copied().unwrap_or(diff.len())];
    starts.push(diff.len());
    (
        header,
        starts
            .windows(2)
            .map(|pair| &diff[pair[0]..pair[1]])
            .collect(),
    )
}

fn apply_index(root: &Path, patch: &str, reverse: bool) -> Result<Value> {
    let mut command = git_command(root)?;
    command
        .current_dir(root)
        .args(["apply", "--cached", "--whitespace=nowarn"]);
    if reverse {
        command.arg("--reverse");
    }
    let mut child = command
        .arg("-")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(detail)?;
    let _job = ProcessJob::for_child(&mut child).map_err(detail)?;
    let write = child
        .stdin
        .take()
        .ok_or("Entrée Git indisponible.")?
        .write_all(patch.as_bytes());
    let output = child.wait_with_output().map_err(detail)?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().into());
    }
    write.map_err(detail)?;
    Ok(Value::Null)
}

fn branches(root: &Path) -> Result<Vec<String>> {
    Ok(git(
        root,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
    )?
    .lines()
    .map(str::to_owned)
    .collect())
}

pub(crate) fn command(jobs: &CommandJobs, root: &Path, args: &[&str]) -> Result<String> {
    let output = command_output(jobs, root, args)?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().into());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn command_output(jobs: &CommandJobs, root: &Path, args: &[&str]) -> Result<std::process::Output> {
    let mut command = git_command(root)?;
    command.current_dir(root).stdin(Stdio::null()).args(args);
    let timeout = if matches!(args.first(), Some(&("push" | "pull" | "fetch"))) {
        300
    } else {
        45
    };
    jobs.output_with_timeout(
        &mut command,
        if args.first() == Some(&"blame") {
            4 * 1024 * 1024
        } else {
            64 * 1024
        },
        std::time::Duration::from_secs(timeout),
    )
    .map_err(detail)
}

pub(crate) fn ancestor(jobs: &CommandJobs, root: &Path, old: &str, new: &str) -> Result<bool> {
    let output = command_output(jobs, root, &["merge-base", "--is-ancestor", old, new])?;
    match output.status.code() {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err("Impossible de comparer les commits Git.".into()),
    }
}

pub(crate) fn clean(jobs: &CommandJobs, root: &Path) -> Result<()> {
    if !command(
        jobs,
        root,
        &[
            "status",
            "--porcelain=v1",
            "--untracked-files=all",
            "--ignore-submodules=none",
        ],
    )?
    .is_empty()
    {
        return Err("L’arbre de travail et l’index doivent être propres.".into());
    }
    for reference in [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "REBASE_HEAD",
    ] {
        if command_output(jobs, root, &["rev-parse", "--verify", "--quiet", reference])?
            .status
            .success()
        {
            return Err("Termine l’opération Git déjà en cours.".into());
        }
    }
    Ok(())
}

struct PushTarget {
    remote: String,
    reference: String,
    head: String,
    previous: Option<String>,
}

fn push_target(root: &Path, jobs: &CommandJobs) -> Result<PushTarget> {
    let branch = command(jobs, root, &["symbolic-ref", "--short", "HEAD"])?;
    let branch = branch.trim();
    let reference = format!("refs/heads/{branch}");
    let upstream = command(
        jobs,
        root,
        &[
            "for-each-ref",
            "--format=%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream)",
            &reference,
        ],
    )?;
    let mut fields = upstream.trim_end_matches(['\r', '\n']).split('\t');
    let (remote, reference, tracking) = match (fields.next(), fields.next(), fields.next()) {
        (Some(remote), Some(target), Some(tracking))
            if !remote.is_empty()
                && !remote.starts_with('-')
                && target.starts_with("refs/heads/") =>
        {
            (remote.to_owned(), target.to_owned(), tracking.to_owned())
        }
        _ => (
            "origin".into(),
            reference,
            format!("refs/remotes/origin/{branch}"),
        ),
    };
    let head = command(jobs, root, &["rev-parse", "--verify", "HEAD"])?;
    let previous = command_output(jobs, root, &["rev-parse", "--verify", "--quiet", &tracking])?;
    let previous = previous
        .status
        .success()
        .then(|| String::from_utf8_lossy(&previous.stdout).trim().to_owned());
    Ok(PushTarget {
        remote,
        reference,
        head: head.trim().into(),
        previous,
    })
}

fn push_current(root: &Path, body: &Value, jobs: &CommandJobs) -> Result<String> {
    let target = push_target(root, jobs)?;
    let forced = body["force"] == true;
    if forced {
        let previous = target
            .previous
            .as_deref()
            .ok_or("Aucune version distante suivie pour cette branche.")?;
        if body["confirmed"] != true
            || body["previous"] != previous
            || body["head"] != target.head
            || body["remote"] != target.remote
            || body["reference"] != target.reference
        {
            return Err(
                "La destination ou les commits ont changé. Vérifie le push à nouveau.".into(),
            );
        }
        let lease = format!("--force-with-lease={}:{previous}", target.reference);
        return command(
            jobs,
            root,
            &[
                "push",
                &lease,
                "--",
                &target.remote,
                &format!("{}:{}", target.head, target.reference),
            ],
        );
    }
    command(
        jobs,
        root,
        &[
            "push",
            "--set-upstream",
            "--",
            &target.remote,
            &format!("HEAD:{}", target.reference),
        ],
    )
}

fn blame_lines(output: &str) -> Vec<Value> {
    let mut id = "";
    let mut line_number = None;
    let mut author = "";
    let mut summary = "";
    let mut result = Vec::new();
    for entry in output.lines() {
        if entry.starts_with('\t') {
            if let Some(line) = line_number.take() {
                result.push(json!({"line":line,"id":id,"author":author,"summary":summary}));
                if result.len() >= 2000 {
                    break;
                }
            }
        } else if let Some(value) = entry.strip_prefix("author ") {
            author = value;
        } else if let Some(value) = entry.strip_prefix("summary ") {
            summary = value;
        } else {
            let mut fields = entry.split_whitespace();
            if let Some(hash) = fields.next()
                && matches!(hash.len(), 40 | 64)
                && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
            {
                id = hash;
                line_number = fields.nth(1).and_then(|value| value.parse::<u32>().ok());
                author = "";
                summary = "";
            }
        }
    }
    result
}

pub fn request(
    workspace: &Workspace,
    route: &str,
    body: &Value,
    jobs: &CommandJobs,
) -> Result<Value> {
    if route == "git/repositories" {
        return Ok(workspace.git_review_repositories());
    }
    if matches!(route, "git/commits" | "git/pull-requests" | "git/review") {
        let root = workspace.git_review_root(body)?;
        if route == "git/commits" {
            return crate::git_review::history(&root, jobs);
        }
        if route == "git/pull-requests" {
            return crate::git_review::pull_requests(&root, jobs, body);
        }
        let mut review = crate::git_review::review(&root, jobs, body)?;
        review["repository"] = body["repository"].clone();
        return Ok(review);
    }
    if !workspace.git_enabled {
        return Err("Ce dossier ne contient pas de dépôt Git.".into());
    }
    let root = &workspace.root;
    match route {
        "git/blame" => {
            let name = git_name(body)?;
            workspace.local_path(name)?;
            let output = command(jobs, root, &["blame", "--line-porcelain", "--", name])?;
            Ok(json!(blame_lines(&output)))
        }
        "git/cherry-pick" | "git/revert" => {
            let id = required(body, "id")?;
            if !matches!(id.len(), 40 | 64) || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err("Identifiant de commit complet requis.".into());
            }
            let operation = if route == "git/revert" {
                "revert"
            } else {
                "cherry-pick"
            };
            command(jobs, root, &[operation, "--no-edit", id]).map(Value::String)
        }
        "git/stash/list" => {
            let output = command(
                jobs,
                root,
                &["stash", "list", "-30", "--format=%gd%x1f%H%x1f%gs"],
            )?;
            Ok(json!(
                output
                    .lines()
                    .filter_map(|line| {
                        let mut parts = line.splitn(3, '\u{1f}');
                        Some(json!({"name":parts.next()?,"id":parts.next()?,"title":parts.next()?}))
                    })
                    .collect::<Vec<_>>()
            ))
        }
        "git/stash/push" => {
            let text = body["text"].as_str().unwrap_or_default();
            if text.len() > 400 || text.chars().any(char::is_control) {
                return Err("Message du stash invalide.".into());
            }
            let mut args = vec!["stash", "push"];
            if body["untracked"] == true {
                args.push("--include-untracked");
            }
            if !text.trim().is_empty() {
                args.extend(["--message", text]);
            }
            command(jobs, root, &args).map(Value::String)
        }
        "git/stash/pop" => {
            let name = required(body, "name")?;
            if name
                .strip_prefix("stash@{")
                .and_then(|n| n.strip_suffix('}'))
                .and_then(|n| n.parse::<u32>().ok())
                .is_none()
            {
                return Err("Entrée de stash invalide.".into());
            }
            let id = command(jobs, root, &["rev-parse", "--verify", name])?;
            if id.trim() != required(body, "id")? {
                return Err("La liste des stashes a changé.".into());
            }
            command(jobs, root, &["stash", "pop", name]).map(Value::String)
        }
        "git/branches" => Ok(json!(branches(root)?)),
        "git/switch" => {
            let branch = required(body, "branch")?;
            if !branches(root)?.iter().any(|name| name == branch) {
                return Err("Branche locale inconnue.".into());
            }
            command(jobs, root, &["switch", "--no-guess", "--", branch]).map(Value::String)
        }
        "git/fetch" => command(jobs, root, &["fetch", "--tags"]).map(Value::String),
        "git/tags" => Ok(json!(
            command(jobs, root, &["tag", "--list", "--sort=-version:refname"])?
                .lines()
                .take(500)
                .collect::<Vec<_>>()
        )),
        "git/tag/create" => {
            let name = required(body, "name")?;
            if name.is_empty()
                || name.len() > 240
                || name.starts_with('-')
                || name.chars().any(char::is_control)
            {
                return Err("Nom du tag invalide.".into());
            }
            command(
                jobs,
                root,
                &["check-ref-format", &format!("refs/tags/{name}")],
            )?;
            command(jobs, root, &["tag", "--", name]).map(Value::String)
        }
        "git/clean/preview" => command(jobs, root, &["clean", "-nd"]).map(Value::String),
        "git/pull" => command(jobs, root, &["pull", "--ff-only"]).map(Value::String),
        "git/merge/finish" => {
            command(jobs, root, &["rev-parse", "--verify", "MERGE_HEAD"])?;
            if !command(jobs, root, &["ls-files", "--unmerged", "-z"])?.is_empty() {
                return Err(
                    "Résous et indexe tous les conflits avant de terminer la fusion.".into(),
                );
            }
            command(jobs, root, &["commit", "--no-edit"]).map(Value::String)
        }
        "git/push/info" => {
            let target = push_target(root, jobs)?;
            let rewritten = match &target.previous {
                Some(previous) => !ancestor(jobs, root, previous, &target.head)?,
                None => false,
            };
            Ok(json!({"rewritten": rewritten, "previous": target.previous,
                "head": target.head, "remote": target.remote, "reference": target.reference}))
        }
        "git/push" => push_current(root, body, jobs).map(Value::String),
        "git/staged" => {
            let diff = git(
                root,
                &[
                    "diff",
                    "--cached",
                    "--no-color",
                    "--no-ext-diff",
                    "--no-textconv",
                ],
            )?;
            let cut = diff.floor_char_boundary(28_000);
            Ok(
                json!({"diff": &diff[..cut], "digest": version(diff.as_bytes()), "truncated": cut < diff.len()}),
            )
        }
        "git/gutter" => {
            let name = git_name(body)?;
            if workspace.watch_path(name).is_err() {
                return Ok(Value::Null);
            }
            let mut args = vec![
                "diff",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--no-renames",
                "--unified=0",
            ];
            if git(root, &["rev-parse", "--verify", "HEAD"]).is_ok() {
                args.push("HEAD");
            }
            args.extend(["--", name]);
            let diff = git(root, &args)?;
            let untracked =
                diff.is_empty() && git(root, &["ls-files", "--error-unmatch", "--", name]).is_err();
            Ok(json!({ "diff": diff, "untracked": untracked }))
        }
        "git/hunk" => {
            let index = body["index"].as_u64().ok_or("Bloc invalide.")? as usize;
            let layer = required(body, "layer")?;
            if !matches!(layer, "index" | "work") {
                return Err("Diff Git invalide.".into());
            }
            let diff = workspace.diff(body)?;
            let diff = diff.as_str().ok_or("Diff Git invalide.")?;
            if version(diff.as_bytes()) != required(body, "digest")? {
                return Err(
                    "Le diff a changé. Rouvre le fichier pour actualiser les blocs.".into(),
                );
            }
            let (header, blocks) = hunks(diff);
            let block = blocks.get(index).ok_or("Ce bloc n’est plus disponible.")?;
            apply_index(root, &format!("{header}{block}"), layer == "index")
        }
        _ => Err("Action Git inconnue.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn force_push_requires_confirmation_and_an_explicit_lease() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("project");
        let remote = fixture.path().join("remote.git");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&remote).unwrap();
        git(&remote, &["init", "--bare", "-b", "main"]).unwrap();
        git(&root, &["init", "-b", "main"]).unwrap();
        git(&root, &["config", "user.name", "Fixture"]).unwrap();
        git(&root, &["config", "user.email", "fixture@example.invalid"]).unwrap();
        git(
            &root,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        )
        .unwrap();
        git(&root, &["commit", "--allow-empty", "-m", "Before"]).unwrap();
        let jobs = CommandJobs::default();
        let project = Workspace::open(&root, fixture.path()).unwrap();
        request(&project, "git/push", &Value::Null, &jobs).unwrap();
        git(
            &root,
            &["commit", "--amend", "--allow-empty", "-m", "After"],
        )
        .unwrap();
        assert!(request(&project, "git/push", &Value::Null, &jobs).is_err());
        let mut target = request(&project, "git/push/info", &Value::Null, &jobs).unwrap();
        assert_eq!(target["rewritten"], true);
        target["force"] = json!(true);
        assert!(request(&project, "git/push", &target, &jobs).is_err());
        target["confirmed"] = json!(true);
        request(&project, "git/push", &target, &jobs).unwrap();
        assert_eq!(
            git(&remote, &["rev-parse", "HEAD"]).unwrap().trim(),
            target["head"]
        );
        assert!(request(&project, "git/push", &target, &jobs).is_err());
    }

    #[test]
    fn runs_commit_actions_blame_and_stash_in_a_real_repository() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("project");
        fs::create_dir(&root).unwrap();
        git(&root, &["init", "-b", "main"]).unwrap();
        git(&root, &["config", "user.name", "Fixture"]).unwrap();
        git(&root, &["config", "user.email", "fixture@example.invalid"]).unwrap();
        fs::write(root.join("note.txt"), "first\n").unwrap();
        git(&root, &["add", "--", "note.txt"]).unwrap();
        git(&root, &["commit", "-m", "Initial"]).unwrap();
        let first = git(&root, &["rev-parse", "HEAD"]).unwrap();
        fs::write(root.join("note.txt"), "second\n").unwrap();
        git(&root, &["commit", "-am", "Second"]).unwrap();
        let second = git(&root, &["rev-parse", "HEAD"]).unwrap();
        git(&root, &["switch", "-c", "fixture", first.trim()]).unwrap();

        let workspace = Workspace::open(&root, fixture.path()).unwrap();
        let jobs = CommandJobs::default();
        request(
            &workspace,
            "git/cherry-pick",
            &json!({"id":second.trim()}),
            &jobs,
        )
        .unwrap();
        let rows = request(&workspace, "git/blame", &json!({"name":"note.txt"}), &jobs).unwrap();
        assert_eq!(rows[0]["line"], 1);
        assert_eq!(rows[0]["author"], "Fixture");
        assert_eq!(rows[0]["summary"], "Second");
        let head = git(&root, &["rev-parse", "HEAD"]).unwrap();
        request(&workspace, "git/revert", &json!({"id":head.trim()}), &jobs).unwrap();
        assert_eq!(workspace.read("note.txt").unwrap().0.trim(), "first");

        fs::write(root.join("note.txt"), "working\n").unwrap();
        request(
            &workspace,
            "git/stash/push",
            &json!({"text":"fixture"}),
            &jobs,
        )
        .unwrap();
        let stashes = request(&workspace, "git/stash/list", &Value::Null, &jobs).unwrap();
        assert_eq!(stashes[0]["name"], "stash@{0}");
        assert!(
            request(
                &workspace,
                "git/stash/pop",
                &json!({"name":"stash@{0}","id":"stale"}),
                &jobs
            )
            .is_err()
        );
        request(&workspace, "git/stash/pop", &stashes[0], &jobs).unwrap();
        assert_eq!(workspace.read("note.txt").unwrap().0.trim(), "working");
    }

    #[test]
    fn splits_two_hunks_and_keeps_the_git_header() {
        let header = "diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n";
        let first = "@@ -1 +1 @@\n-old\n+new\n";
        let second = "@@ -30 +31,2 @@\n-old again\n+new line\n+other line\n";
        let diff = format!("{header}{first}{second}");
        assert_eq!(hunks(&diff), (header, vec![first, second]));
        assert!(hunks(&format!("{diff}{diff}")).1.is_empty());
    }

    #[test]
    fn stages_only_the_second_hunk_in_a_real_index() {
        let fixture = tempfile::tempdir().unwrap();
        let dir = fixture.path();
        git(dir, &["init", "-b", "main"]).unwrap();
        git(dir, &["config", "core.autocrlf", "false"]).unwrap();
        git(dir, &["config", "user.name", "Fixture"]).unwrap();
        git(dir, &["config", "user.email", "fixture@example.invalid"]).unwrap();
        let name = "two hunks.txt";
        let baseline = (1..=42)
            .map(|line| format!("line {line:02}\n"))
            .collect::<String>();
        fs::write(dir.join(name), &baseline).unwrap();
        git(dir, &["add", "--", name]).unwrap();
        git(dir, &["commit", "-m", "Fixture initiale"]).unwrap();
        let edited = baseline
            .replace("line 03", "changed first")
            .replace("line 36", "changed second");
        fs::write(dir.join(name), &edited).unwrap();
        let workspace = Workspace::open(dir, dir).unwrap();
        let jobs = CommandJobs::default();
        let diff = workspace
            .diff(&json!({"name":name,"layer":"work"}))
            .unwrap();
        let diff = diff.as_str().unwrap();
        assert_eq!(hunks(diff).1.len(), 2);
        request(
            &workspace,
            "git/hunk",
            &json!({"name":name,"layer":"work","index":1,"digest":version(diff.as_bytes())}),
            &jobs,
        )
        .unwrap();
        let staged = git(dir, &["diff", "--cached", "--", name]).unwrap();
        assert!(staged.contains("+changed second"));
        assert!(!staged.contains("+changed first"));
        let index_diff = workspace
            .diff(&json!({"name":name,"layer":"index"}))
            .unwrap();
        request(
            &workspace,
            "git/hunk",
            &json!({"name":name,"layer":"index","index":0,
            "digest":version(index_diff.as_str().unwrap().as_bytes())}),
            &jobs,
        )
        .unwrap();
        assert!(
            git(dir, &["diff", "--cached", "--", name])
                .unwrap()
                .is_empty()
        );
        assert_eq!(fs::read_to_string(dir.join(name)).unwrap(), edited);
    }
}
