use crate::Result;

pub fn workspace_operation(route: &str) -> bool {
    matches!(
        route,
        "files"
            | "files/watch"
            | "files/quick"
            | "file"
            | "save"
            | "review/export"
            | "resolve-file"
            | "semantic-project"
            | "search"
            | "git"
            | "diff"
            | "stage"
            | "unstage"
            | "commit"
    )
}

pub fn authorize(route: &str, trusted: bool) -> Result<()> {
    let read = matches!(
        route,
        "files"
            | "files/watch"
            | "files/quick"
            | "file"
            | "save"
            | "review/export"
            | "resolve-file"
            | "semantic-project"
            | "search"
            | "profile/identity"
            | "profile/login"
            | "profile/version"
    );
    let privileged = workspace_operation(route)
        || match route.split_once('/') {
            Some(("codex", action)) => matches!(
                action,
                "start"
                    | "stop"
                    | "prompt"
                    | "interrupt"
                    | "approve"
                    | "models"
                    | "sessions"
                    | "open"
                    | "history"
                    | "compact"
                    | "new"
            ),
            Some(("claude" | "vibe" | "opencode", action)) => matches!(
                action,
                "start"
                    | "stop"
                    | "connect"
                    | "new"
                    | "load"
                    | "list"
                    | "config"
                    | "prompt"
                    | "cancel"
                    | "approve"
            ),
            Some(("editor", action)) => matches!(action, "act" | "cancel" | "models"),
            Some(("git", action)) => matches!(
                action,
                "branches" | "switch" | "pull" | "push" | "staged" | "gutter" | "hunk"
            ),
            Some(("review-turn", action)) => {
                matches!(action, "start" | "finish" | "list" | "diff" | "decide")
            }
            Some(("terminal", action)) => {
                matches!(action, "start" | "close" | "input" | "resize" | "elevated")
            }
            Some(("notebook", action)) => matches!(
                action,
                "diff" | "environment" | "run" | "interrupt" | "stop"
            ),
            Some(("lsp", action)) => {
                matches!(action, "start" | "stop" | "sync" | "query" | "close-file")
            }
            _ => false,
        };
    if read || trusted && privileged {
        Ok(())
    } else if privileged {
        Err("Cette action est désactivée en mode restreint.".into())
    } else {
        Err("Action inconnue.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restricted_mode_permits_editor_operations_only() {
        for route in [
            "files",
            "file",
            "save",
            "files/watch",
            "files/quick",
            "semantic-project",
            "search",
            "profile/identity",
        ] {
            assert!(authorize(route, false).is_ok(), "{route}");
        }
        for route in [
            "git",
            "diff",
            "commit",
            "stage",
            "git/hunk",
            "git/push",
            "review-turn/decide",
            "terminal/start",
            "terminal/input",
            "terminal/elevated",
            "editor/models",
            "editor/act",
            "notebook/run",
            "notebook/diff",
            "lsp/start",
            "codex/start",
            "claude/start",
            "vibe/prompt",
            "opencode/approve",
        ] {
            assert!(
                authorize(route, false).unwrap_err().contains("restreint"),
                "{route}"
            );
            assert!(authorize(route, true).is_ok(), "{route}");
        }
    }

    #[test]
    fn unknown_routes_are_rejected_even_in_trusted_workspaces() {
        for route in [
            "shell/run",
            "terminal/spawn",
            "git/commit",
            "codex/exec",
            "vibe/start/more",
        ] {
            for trusted in [true, false] {
                assert_eq!(authorize(route, trusted).unwrap_err(), "Action inconnue.");
            }
        }
    }
}
