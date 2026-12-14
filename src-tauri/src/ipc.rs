use crate::Result;

pub fn workspace_operation(route: &str) -> bool {
    matches!(
        route,
        "files"
            | "files/watch"
            | "files/create"
            | "files/rename"
            | "files/quick"
            | "file"
            | "save"
            | "review/export"
            | "session/export"
            | "resolve-file"
            | "semantic-project"
            | "search"
            | "history/list"
            | "history/read"
            | "image/preview"
            | "history/restore"
            | "replace/preview"
            | "replace/apply"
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
            | "files/create"
            | "files/rename"
            | "files/quick"
            | "file"
            | "save"
            | "review/export"
            | "session/export"
            | "resolve-file"
            | "file/open-reference"
            | "debug/memory"
            | "updates/ready"
            | "profile/shortcuts/read"
            | "profile/shortcuts/save"
            | "history/list"
            | "history/read"
            | "image/preview"
            | "replace/preview"
            | "replace/apply"
            | "semantic-project"
            | "search"
    );
    let privileged = workspace_operation(route)
        || match route.split_once('/') {
            Some(("agent", "tab/open" | "tab/close" | "tab/request")) => true,
            Some(("workspace", "restore")) => true,
            Some(("conversations", "load" | "save")) => true,
            Some(("threads", "store")) => true,
            Some(("updates", "check" | "schedule" | "later")) => true,
            Some(("profile", action)) => {
                matches!(
                    action,
                    "select" | "identity" | "login" | "version" | "latest-version" | "upgrade"
                )
            }
            Some(("codex", action)) => matches!(
                action,
                "start"
                    | "stop"
                    | "prompt"
                    | "steer"
                    | "interrupt"
                    | "approve"
                    | "models"
                    | "usage"
                    | "sessions"
                    | "open"
                    | "history"
                    | "compact"
                    | "new"
                    | "prepare-thread"
                    | "worktrees"
            ),
            Some(("vibe", "authenticate")) => true,
            Some(("claude" | "vibe" | "opencode" | "zcode", action)) => matches!(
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
            Some(("shell", "reveal" | "open-url" | "executable-reference" | "open-reference")) => {
                true
            }
            Some(("tasks", action)) => matches!(action, "list" | "run" | "cancel"),
            Some(("git", action)) => matches!(
                action,
                "branches"
                    | "switch"
                    | "pull"
                    | "fetch"
                    | "tags"
                    | "tag/create"
                    | "clean/preview"
                    | "push"
                    | "push/info"
                    | "staged"
                    | "gutter"
                    | "hunk"
                    | "repositories"
                    | "commits"
                    | "pull-requests"
                    | "review"
                    | "worktree/create"
                    | "worktree/open"
                    | "worktree/list"
                    | "worktree/review"
                    | "worktree/merge"
                    | "worktree/remove"
                    | "conflicts"
                    | "conflict"
                    | "conflict/resolve"
                    | "merge/finish"
                    | "blame"
                    | "cherry-pick"
                    | "revert"
                    | "stash/list"
                    | "stash/push"
                    | "stash/pop"
            ),
            Some(("review-turn", action)) => {
                matches!(
                    action,
                    "start" | "finish" | "list" | "diff" | "decide" | "restore-head"
                )
            }
            Some(("terminal", action)) => {
                matches!(action, "start" | "close" | "input" | "resize" | "elevated")
            }
            Some(("notebook", action)) => matches!(
                action,
                "diff" | "environment" | "run" | "interrupt" | "stop"
            ),
            Some(("lsp", action)) => {
                matches!(
                    action,
                    "start"
                        | "stop"
                        | "sync"
                        | "query"
                        | "close-file"
                        | "environment"
                        | "rename-preview"
                )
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
            "updates/ready",
            "session/export",
            "file",
            "save",
            "files/watch",
            "files/create",
            "files/rename",
            "history/list",
            "history/read",
            "image/preview",
            "profile/shortcuts/read",
            "profile/shortcuts/save",
            "replace/preview",
            "replace/apply",
            "file/open-reference",
            "debug/memory",
            "files/quick",
            "semantic-project",
            "search",
        ] {
            assert!(authorize(route, false).is_ok(), "{route}");
        }
        for route in [
            "profile/select",
            "history/restore",
            "profile/identity",
            "profile/login",
            "shell/open-url",
            "shell/executable-reference",
            "shell/open-reference",
            "profile/version",
            "git",
            "diff",
            "commit",
            "stage",
            "git/hunk",
            "git/push",
            "git/fetch",
            "git/tags",
            "git/tag/create",
            "git/clean/preview",
            "git/push/info",
            "git/worktree/create",
            "git/worktree/open",
            "git/worktree/list",
            "git/worktree/review",
            "git/worktree/merge",
            "git/worktree/remove",
            "git/conflicts",
            "git/conflict",
            "git/conflict/resolve",
            "git/merge/finish",
            "tasks/list",
            "tasks/run",
            "tasks/cancel",
            "git/repositories",
            "workspace/restore",
            "conversations/load",
            "conversations/save",
            "threads/store",
            "updates/check",
            "updates/schedule",
            "updates/later",
            "git/commits",
            "git/pull-requests",
            "git/review",
            "git/blame",
            "git/cherry-pick",
            "git/revert",
            "git/stash/list",
            "git/stash/push",
            "git/stash/pop",
            "review-turn/decide",
            "review-turn/restore-head",
            "terminal/start",
            "terminal/input",
            "terminal/elevated",
            "shell/reveal",
            "editor/models",
            "editor/act",
            "notebook/run",
            "notebook/diff",
            "lsp/start",
            "lsp/environment",
            "lsp/rename-preview",
            "codex/start",
            "codex/prepare-thread",
            "codex/worktrees",
            "agent/tab/open",
            "vibe/authenticate",
            "agent/tab/close",
            "agent/tab/request",
            "codex/usage",
            "codex/steer",
            "claude/start",
            "zcode/start",
            "zcode/list",
            "zcode/prompt",
            "zcode/approve",
            "profile/latest-version",
            "profile/upgrade",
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
            "threads/store/more",
            "updates/install",
        ] {
            for trusted in [true, false] {
                assert_eq!(authorize(route, trusted).unwrap_err(), "Action inconnue.");
            }
        }
    }
}
