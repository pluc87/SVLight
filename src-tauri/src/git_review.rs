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

fn github_origin(root: &Path, jobs: &CommandJobs) -> Result<Option<String>> {
    let mut git = git_command(root)?;
    let origin = capture(
        git.current_dir(root).args(["remote", "get-url", "origin"]),
        jobs,
        4096,
    );
    Ok(origin
        .ok()
        .and_then(|(url, _)| github_repo(&url).map(str::to_owned)))
}

fn github_command(root: &Path) -> Result<Command> {
    let executable =
        cli_for_workspace("gh", Some(root)).ok_or("GitHub CLI (gh) est introuvable.")?;
    let mut command = scoped_command(&executable, root);
    command
        .current_dir(root)
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_PAGER", "cat");
    Ok(command)
}

pub fn pull_requests(root: &Path, jobs: &CommandJobs, body: &Value) -> Result<Value> {
    let state = match body["state"].as_str() {
        Some(state @ ("open" | "all")) => state,
        _ => return Err("Filtre de PR invalide.".into()),
    };
    let Some(repository) = github_origin(root, jobs)? else {
        return Ok(Value::Null);
    };
    let (records, _) = capture(
        github_command(root)?.args([
            "pr",
            "list",
            "--repo",
            &repository,
            "--state",
            state,
            "--limit",
            "30",
            "--json",
            "number,title,state,isDraft,updatedAt",
        ]),
        jobs,
        128_000,
    )?;
    serde_json::from_str(&records).map_err(detail)
}

pub fn review(root: &Path, jobs: &CommandJobs, body: &Value) -> Result<Value> {
    let kind = required(body, "kind")?;
    let id = required(body, "id")?;
    let (title, context, revision, diff, truncated, pull_request) = match kind {
        "commit"
            if (7..=64).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_hexdigit()) =>
        {
            let mut git = git_command(root)?;
            let (metadata, _) = capture(
                git.current_dir(root)
                    .args(["show", "-s", "--format=%H%x1f%s", id, "--"]),
                jobs,
                4096,
            )?;
            let (sha, title) = metadata
                .split_once('\u{1f}')
                .ok_or("Commit Git introuvable.")?;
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
                    sha,
                    "--",
                ]),
                jobs,
                DIFF_LIMIT,
            )?;
            (
                title.trim().to_owned(),
                format!("Commit {sha}"),
                sha.to_owned(),
                diff,
                truncated,
                None,
            )
        }
        "pr" if id.parse::<u32>().is_ok_and(|number| number > 0)
            && id.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            let repository = github_origin(root, jobs)?
                .ok_or("La revue de PR exige un dépôt GitHub configuré sur origin.")?;
            let (metadata, _) = capture(
                github_command(root)?.args([
                    "pr",
                    "view",
                    id,
                    "--repo",
                    &repository,
                    "--json",
                    "title,baseRefName,headRefName,baseRefOid,headRefOid",
                ]),
                jobs,
                16_000,
            )?;
            let metadata: Value = serde_json::from_str(&metadata).map_err(detail)?;
            let (diff, truncated) = capture(
                github_command(root)?.args([
                    "pr",
                    "diff",
                    id,
                    "--repo",
                    &repository,
                    "--color",
                    "never",
                ]),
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
                format!("{}:{}", metadata["baseRefOid"], metadata["headRefOid"]),
                diff,
                truncated,
                Some(format!("{repository}#{}", id.parse::<u32>().unwrap())),
            )
        }
        _ => return Err("Sélectionne un commit ou saisis un numéro de PR valide.".into()),
    };
    Ok(
        json!({"title":title,"context":context,"revision":revision,"digest":version(diff.as_bytes()),"diff":diff,"truncated":truncated,"pullRequest":pull_request}),
    )
}
