use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Value, json};

use crate::{
    Result, detail,
    git_workflow::{clean, command},
    process_job::CommandJobs,
    required,
    workspace::{Workspace, git_command},
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{git_conflicts, git_workflow, workspace::git};

    #[test]
    fn reviews_and_merges_a_worktree_and_resolves_a_real_conflict() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("project");
        let state = fixture.path().join("state");
        fs::create_dir(&root).unwrap();
        git(&root, &["init", "-b", "main"]).unwrap();
        git(&root, &["config", "core.autocrlf", "false"]).unwrap();
        git(&root, &["config", "user.name", "Fixture"]).unwrap();
        git(&root, &["config", "user.email", "fixture@example.invalid"]).unwrap();
        let file = "sample.txt";
        fs::write(root.join(file), "initial\n").unwrap();
        git(&root, &["add", file]).unwrap();
        git(&root, &["commit", "-m", "Initial"]).unwrap();
        let project = Workspace::open(&root, &state).unwrap();
        let jobs = CommandJobs::default();
        let tree = open(
            &project,
            &state,
            &jobs,
            "git/worktree/create",
            &json!({"agent":"codex"}),
        )
        .unwrap();
        assert!(tree.git_enabled);
        let list = request(&project, &state, &jobs, "git/worktree/list", &Value::Null).unwrap();
        let branch = list[0]["branch"].as_str().unwrap();
        assert_eq!(
            open(
                &project,
                &state,
                &jobs,
                "git/worktree/open",
                &json!({"branch":branch})
            )
            .unwrap()
            .root,
            tree.root
        );
        fs::write(tree.root.join(file), "agent\n").unwrap();
        assert!(
            request(
                &project,
                &state,
                &jobs,
                "git/worktree/review",
                &json!({"branch":branch})
            )
            .is_err()
        );
        git(&tree.root, &["commit", "-am", "Agent"]).unwrap();
        fs::write(root.join(file), "local\n").unwrap();
        git(&root, &["commit", "-am", "Local"]).unwrap();
        let mut preview = request(
            &project,
            &state,
            &jobs,
            "git/worktree/review",
            &json!({"branch":branch}),
        )
        .unwrap();
        assert!(preview["patch"].as_str().unwrap().contains("+agent"));
        preview["branch"] = json!(branch);
        preview["confirmed"] = json!(true);
        assert!(request(&project, &state, &jobs, "git/worktree/merge", &preview).is_err());
        assert_eq!(
            git_conflicts::request(&project, "git/conflicts", &Value::Null, &jobs).unwrap(),
            json!([file])
        );
        let mut resolution =
            git_conflicts::request(&project, "git/conflict", &json!({"name":file}), &jobs).unwrap();
        assert_eq!(resolution["blocks"][0]["ours"], "local\n");
        assert_eq!(resolution["blocks"][0]["theirs"], "agent\n");
        resolution["name"] = json!(file);
        resolution["choice"] = json!("both");
        resolution["index"] = json!(0);
        git_conflicts::request(&project, "git/conflict/resolve", &resolution, &jobs).unwrap();
        assert!(
            git_conflicts::request(&project, "git/conflict/resolve", &resolution, &jobs).is_err()
        );
        resolution["version"] = json!(project.read(file).unwrap().1);
        resolution["choice"] = json!("stage");
        git_conflicts::request(&project, "git/conflict/resolve", &resolution, &jobs).unwrap();
        git_workflow::request(&project, "git/merge/finish", &Value::Null, &jobs).unwrap();
        assert_eq!(project.read(file).unwrap().0, "local\nagent\n");
        assert_eq!(
            git(&root, &["rev-list", "--parents", "-1", "HEAD"])
                .unwrap()
                .split_whitespace()
                .count(),
            3
        );
    }
}

const PREFIX: &str = "refs/heads/svlight/";

struct Worktree {
    branch: String,
    path: PathBuf,
    head: String,
}

fn registered(root: &Path, data: &Path, jobs: &CommandJobs) -> Result<Vec<Worktree>> {
    let storage = data.join("agent-worktrees");
    let Ok(storage) = dunce::canonicalize(storage) else {
        return Ok(Vec::new());
    };
    let listing = command(jobs, root, &["worktree", "list", "--porcelain", "-z"])?;
    if !listing.ends_with("\0\0") {
        return Err("La liste des worktrees est trop volumineuse.".into());
    }
    let mut result = Vec::new();
    for item in listing.split("\0\0") {
        let mut fields = item.split('\0');
        let Some(path) = fields
            .next()
            .and_then(|field| field.strip_prefix("worktree "))
        else {
            continue;
        };
        let Some(head) = fields.next().and_then(|field| field.strip_prefix("HEAD ")) else {
            continue;
        };
        let Some(branch) = fields
            .next()
            .and_then(|field| field.strip_prefix("branch "))
        else {
            continue;
        };
        if !branch.starts_with(PREFIX)
            || !matches!(head.len(), 40 | 64)
            || !head.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            continue;
        }
        if let Ok(path) = dunce::canonicalize(path)
            && path.parent() == Some(&storage)
        {
            result.push(Worktree {
                branch: branch.into(),
                path,
                head: head.into(),
            });
        }
    }
    Ok(result)
}

pub fn open(
    workspace: &Workspace,
    data: &Path,
    jobs: &CommandJobs,
    route: &str,
    body: &Value,
) -> Result<Workspace> {
    let root = &workspace.root;
    if route == "git/worktree/open" {
        let branch = required(body, "branch")?;
        let tree = registered(root, data, jobs)?
            .into_iter()
            .find(|entry| entry.branch == branch)
            .ok_or("Worktree introuvable.")?;
        return Workspace::open(&tree.path, data);
    }
    let agent = required(body, "agent")?;
    if !matches!(agent, "codex" | "claude" | "vibe" | "opencode" | "zcode") {
        return Err("Agent inconnu.".into());
    }
    let storage = data.join("agent-worktrees");
    fs::create_dir_all(&storage).map_err(detail)?;
    let directory = tempfile::Builder::new()
        .prefix(&format!("{agent}-"))
        .tempdir_in(storage)
        .map_err(detail)?;
    let path = directory
        .path()
        .to_str()
        .ok_or("Chemin du worktree invalide.")?;
    let branch = format!(
        "svlight/{}",
        directory
            .path()
            .file_name()
            .ok_or("Nom du worktree indisponible.")?
            .to_string_lossy()
    );
    let head = command(jobs, root, &["rev-parse", "--verify", "HEAD"])?;
    let mut git = git_command(root)?;
    let output = jobs.output_with_timeout(
        git.current_dir(root).stdin(Stdio::null()).args([
            "worktree",
            "add",
            "-b",
            &branch,
            "--",
            path,
            head.trim(),
        ]),
        64 * 1024,
        Duration::from_secs(90),
    );
    // Git can leave a registered worktree after a failed checkout. Preserve its files for recovery.
    let destination = directory.keep();
    let output = output.map_err(detail)?;
    if !output.status.success() {
        return Err(detail(String::from_utf8_lossy(&output.stderr).trim()));
    }
    Workspace::open(&destination, data)
}

pub fn request(
    workspace: &Workspace,
    data: &Path,
    jobs: &CommandJobs,
    route: &str,
    body: &Value,
) -> Result<Value> {
    let root = &workspace.root;
    let trees = registered(root, data, jobs)?;
    if route == "git/worktree/list" {
        return Ok(json!(
            trees
                .into_iter()
                .filter(|tree| tree.path != *root)
                .map(|tree| json!({
                    "branch": tree.branch, "head": tree.head,
                }))
                .collect::<Vec<_>>()
        ));
    }
    let branch = required(body, "branch")?;
    let tree = trees
        .into_iter()
        .find(|tree| tree.branch == branch && tree.path != *root)
        .ok_or("Worktree introuvable.")?;
    let target = command(jobs, root, &["symbolic-ref", "--quiet", "HEAD"])?;
    let base = command(jobs, root, &["rev-parse", "--verify", "HEAD"])?;
    if route == "git/worktree/review" {
        clean(jobs, &tree.path)?;
        let range = format!("{}...{}", base.trim(), tree.head);
        let output = command(
            jobs,
            root,
            &[
                "diff",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                &range,
                "--",
            ],
        )?;
        return Ok(
            json!({"patch":output, "truncated":output.len() >= 64 * 1024,
            "head":tree.head, "base":base.trim(), "target":target.trim()}),
        );
    }
    if route == "git/worktree/merge" {
        if body["confirmed"] != true
            || body["head"] != tree.head
            || body["base"] != base.trim()
            || body["target"] != target.trim()
        {
            return Err(
                "Le worktree ou la branche de destination a changé. Relance la revue.".into(),
            );
        }
        if target.starts_with(PREFIX) {
            return Err("Ouvre la branche d’intégration dans la fenêtre du dépôt.".into());
        }
        clean(jobs, &tree.path)?;
        clean(jobs, root)?;
        return command(
            jobs,
            root,
            &[
                "merge",
                "--no-edit",
                "--no-overwrite-ignore",
                "--",
                &tree.head,
            ],
        )
        .map(Value::String);
    }
    Err("Action worktree inconnue.".into())
}
