use std::process::Stdio;
use std::time::Duration;

use serde_json::{Value, json};

use crate::{
    Result, cli_for_workspace, detail, notebook::project_environments, process_job::CommandJobs,
    required, scoped_command, workspace::Workspace,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_a_detected_npm_task_and_keeps_its_failure_output() {
        let root = tempfile::tempdir().unwrap();
        let manifest = json!({"scripts":{"check":"node -e \"console.error('fixture failure'); process.exitCode = 7\"", "--invalid":"node"}});
        std::fs::write(root.path().join("package.json"), manifest.to_string()).unwrap();
        let workspace = Workspace::open(root.path(), root.path()).unwrap();
        let jobs = CommandJobs::default();
        let tasks = request(&workspace, "tasks/list", &Value::Null, &jobs).unwrap();
        assert_eq!(tasks, json!(["npm run check"]));
        assert!(
            request(
                &workspace,
                "tasks/run",
                &json!({"id":"arbitrary command"}),
                &jobs
            )
            .is_err()
        );
        let failure = request(
            &workspace,
            "tasks/run",
            &json!({"id":"npm run check"}),
            &jobs,
        )
        .unwrap();
        assert_eq!(failure["ok"], false);
        assert_eq!(failure["code"], 7);
        assert!(
            failure["stderr"]
                .as_str()
                .unwrap()
                .contains("fixture failure")
        );
    }
}

struct Task {
    id: String,
    program: &'static str,
    args: Vec<String>,
}

fn detect(workspace: &Workspace) -> Vec<Task> {
    let mut tasks = Vec::new();
    let exists = |name| workspace.local_path(name).is_ok();
    if let Ok((source, _)) = workspace.read("package.json")
        && let Ok(manifest) = serde_json::from_str::<Value>(&source)
        && let Some(scripts) = manifest["scripts"].as_object()
    {
        for (script, _) in scripts
            .iter()
            .filter(|(name, value)| {
                value.is_string()
                    && !name.is_empty()
                    && name.len() <= 80
                    && !name.starts_with('-')
                    && name
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b":._-".contains(&byte))
            })
            .take(40)
        {
            tasks.push(Task {
                id: format!("npm run {script}"),
                program: "npm",
                args: vec!["run".into(), script.into()],
            });
        }
    }
    if exists("Cargo.toml") {
        tasks.push(Task {
            id: "cargo test".into(),
            program: "cargo",
            args: vec!["test".into()],
        });
    } else if exists("src-tauri/Cargo.toml") {
        tasks.push(Task {
            id: "cargo test --manifest-path src-tauri/Cargo.toml".into(),
            program: "cargo",
            args: vec![
                "test".into(),
                "--manifest-path".into(),
                "src-tauri/Cargo.toml".into(),
            ],
        });
    }
    if [
        "pytest.ini",
        "pyproject.toml",
        "setup.cfg",
        "tox.ini",
        "tests",
    ]
    .into_iter()
    .any(exists)
    {
        tasks.push(Task {
            id: "pytest".into(),
            program: "python",
            args: vec!["-m".into(), "pytest".into()],
        });
    }
    tasks
}

pub fn request(
    workspace: &Workspace,
    route: &str,
    body: &Value,
    jobs: &CommandJobs,
) -> Result<Value> {
    let tasks = detect(workspace);
    if route == "tasks/list" {
        return Ok(json!(
            tasks.into_iter().map(|task| task.id).collect::<Vec<_>>()
        ));
    }
    let id = required(body, "id")?;
    let task = tasks
        .into_iter()
        .find(|task| task.id == id)
        .ok_or("Cette tâche n’est plus disponible.")?;
    let root = &workspace.root;
    let local_python = (task.program == "python")
        .then(|| project_environments(root, root).next())
        .flatten();
    let executable = local_python
        .map(|(_, path)| path)
        .or_else(|| cli_for_workspace(task.program, Some(root)))
        .ok_or_else(|| format!("{} est introuvable.", task.program))?;
    let output = jobs.output_with_timeout(
        scoped_command(executable, root)
            .current_dir(root)
            .stdin(Stdio::null())
            .env("CI", "1")
            .args(task.args),
        64 * 1024,
        Duration::from_secs(120),
    );
    let output = match output {
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => {
            return Ok(json!({"ok":false, "error":"Délai maximal de la tâche dépassé (120 s)."}));
        }
        output => output.map_err(detail)?,
    };
    Ok(json!({
        "ok": output.status.success(),
        "code": output.status.code(),
        "stdout": String::from_utf8_lossy(&output.stdout),
        "stderr": String::from_utf8_lossy(&output.stderr),
    }))
}
