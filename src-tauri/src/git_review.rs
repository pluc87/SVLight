use std::{
    path::Path,
    process::{Command, Stdio},
};

use serde_json::{Value, json};

use crate::{
    Result, cli_for_workspace, detail,
    process_job::CommandJobs,
    required, scoped_command,
    workspace::{git_command, version},
};

const DIFF_LIMIT: usize = 512_000;

fn capture(command: &mut Command, jobs: &CommandJobs, limit: usize) -> Result<(String, bool)> {
    let mut output = jobs
        .output_limited(command.stdin(Stdio::null()), limit + 1)
        .map_err(detail)?;
    if !output.status.success() {
        let error = String::from_utf8_lossy(&output.stderr);
        return Err(if error.trim().is_empty() {
            "Impossible de lire le diff Git.".into()
        } else {
            error.trim().into()
        });
    }
    let truncated = output.stdout.len() > limit;
    output.stdout.truncate(limit);
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    if truncated {
        text.truncate(text.rfind('\n').unwrap_or(0));
    }
    Ok((text, truncated))
}

pub fn history(root: &Path, jobs: &CommandJobs) -> Result<Value> {
    let mut git = git_command(root)?;
    let (records, _) = capture(
        git.current_dir(root)
            .args(["log", "-30", "--format=%H%x1f%cI%x1f%s"]),
        jobs,
        48_000,
    )?;
    let entries: Vec<_> = records
        .lines()
        .filter_map(|record| {
            let mut fields = record.splitn(3, '\u{1f}');
            let id = fields.next()?;
            let date = fields.next()?;
            let title = fields.next()?.replace('\0', "�");
            if !matches!(id.len(), 40 | 64) || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return None;
            }
            Some(json!({"id":id,"title":title,"date":date}))
        })
        .collect();
    Ok(json!(entries))
}

fn github_repo(remote: &str) -> Option<&str> {
    let path = remote
        .trim()
        .strip_prefix("https://github.com/")
        .or_else(|| remote.trim().strip_prefix("ssh://git@github.com/"))
        .or_else(|| remote.trim().strip_prefix("git@github.com:"))?;
    let path = path.strip_suffix(".git").unwrap_or(path);
    let (owner, repo) = path.split_once('/')?;
    if [owner, repo].iter().all(|part| {
        !part.is_empty()
            && *part != "."
            && *part != ".."
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
    }) {
        Some(path)
    } else {
        None
    }
}

pub fn review(root: &Path, jobs: &CommandJobs, body: &Value) -> Result<Value> {
    let kind = required(body, "kind")?;
    let id = required(body, "id")?;
    let (title, context, diff, truncated) = match kind {
        "commit"
            if (7..=64).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_hexdigit()) =>
        {
            let mut git = git_command(root)?;
            let (title, _) = capture(
                git.current_dir(root)
                    .args(["show", "-s", "--format=%s", id, "--"]),
                jobs,
                4096,
            )?;
            let mut git = git_command(root)?;
            let (diff, truncated) = capture(
                git.current_dir(root).args([
                    "-c",
                    "core.quotePath=false",
                    "show",
                    "--format=",
                    "--root",
                    "--diff-merges=first-parent",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--no-color",
                    "--find-renames",
                    id,
                    "--",
                ]),
                jobs,
                DIFF_LIMIT,
            )?;
            (
                title.trim().to_owned(),
                format!("Commit {id}"),
                diff,
                truncated,
            )
        }
        "pr" if id.parse::<u32>().is_ok_and(|number| number > 0)
            && id.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            let mut git = git_command(root)?;
            let (origin, _) = capture(
                git.current_dir(root).args(["remote", "get-url", "origin"]),
                jobs,
                4096,
            )?;
            let repository = github_repo(&origin)
                .ok_or("La revue de PR exige un dépôt GitHub configuré sur origin.")?;
            let executable =
                cli_for_workspace("gh", Some(root)).ok_or("GitHub CLI (gh) est introuvable.")?;
            let gh = || {
                let mut command = scoped_command(&executable, root);
                command
                    .current_dir(root)
                    .env("GH_PROMPT_DISABLED", "1")
                    .env("GH_PAGER", "cat");
                command
            };
            let (metadata, _) = capture(
                gh().args([
                    "pr",
                    "view",
                    id,
                    "--repo",
                    repository,
                    "--json",
                    "title,baseRefName,headRefName",
                ]),
                jobs,
                16_000,
            )?;
            let metadata: Value = serde_json::from_str(&metadata).map_err(detail)?;
            let (diff, truncated) = capture(
                gh().args(["pr", "diff", id, "--repo", repository, "--color", "never"]),
                jobs,
                DIFF_LIMIT,
            )?;
            (
                metadata["title"].as_str().unwrap_or("").to_owned(),
                format!(
                    "{repository} #{} · {} → {}",
                    id,
                    metadata["headRefName"].as_str().unwrap_or(""),
                    metadata["baseRefName"].as_str().unwrap_or("")
                ),
                diff,
                truncated,
            )
        }
        _ => return Err("Sélectionne un commit ou saisis un numéro de PR valide.".into()),
    };
    Ok(
        json!({"title":title,"context":context,"digest":version(diff.as_bytes()),"diff":diff,"truncated":truncated}),
    )
}
