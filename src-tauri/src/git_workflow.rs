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

fn command(jobs: &CommandJobs, root: &Path, args: &[&str]) -> Result<String> {
    let mut command = git_command(root)?;
    command.current_dir(root).stdin(Stdio::null()).args(args);
    let output = jobs.output(&mut command).map_err(detail)?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().into());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn push_current(root: &Path, jobs: &CommandJobs) -> Result<String> {
    let branch = git(root, &["symbolic-ref", "--short", "HEAD"])?;
    let branch = branch.trim();
    let upstream = git(
        root,
        &[
            "for-each-ref",
            "--format=%(upstream:remotename)%09%(upstream:remoteref)",
            &format!("refs/heads/{branch}"),
        ],
    )?;
    let upstream = upstream.trim();
    if let Some((remote, reference)) = upstream.split_once('\t')
        && !remote.starts_with('-')
        && reference.starts_with("refs/heads/")
    {
        return command(
            jobs,
            root,
            &["push", "--", remote, &format!("HEAD:{reference}")],
        );
    }
    command(
        jobs,
        root,
        &[
            "push",
            "--set-upstream",
            "--",
            "origin",
            &format!("HEAD:refs/heads/{branch}"),
        ],
    )
}

pub fn request(
    workspace: &Workspace,
    route: &str,
    body: &Value,
    jobs: &CommandJobs,
) -> Result<Value> {
    if !workspace.git_enabled {
        return Err("Ce dossier ne contient pas de dépôt Git.".into());
    }
    let root = &workspace.root;
    match route {
        "git/branches" => Ok(json!(branches(root)?)),
        "git/switch" => {
            let branch = required(body, "branch")?;
            if !branches(root)?.iter().any(|name| name == branch) {
                return Err("Branche locale inconnue.".into());
            }
            command(jobs, root, &["switch", "--no-guess", "--", branch]).map(Value::String)
        }
        "git/pull" => command(jobs, root, &["pull", "--ff-only"]).map(Value::String),
        "git/push" => push_current(root, jobs).map(Value::String),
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
