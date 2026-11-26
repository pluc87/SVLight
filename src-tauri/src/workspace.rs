use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;

use crate::{Result, cli_for_workspace, detail, required, scoped_command};

const FILE_LIMIT: u64 = 2 * 1024 * 1024;

#[derive(Clone)]
pub struct Workspace {
    pub root: PathBuf,
    pub git_enabled: bool,
    pub thread_file: PathBuf,
}

impl Workspace {
    pub fn open(path: &Path, data: &Path) -> Result<Self> {
        let mut root = dunce::canonicalize(path).map_err(detail)?;
        if !root.is_dir() {
            return Err("Choisis un dossier de travail.".into());
        }
        let repository = root
            .ancestors()
            .find(|directory| {
                fs::symlink_metadata(directory.join(".git"))
                    .is_ok_and(|entry| entry.file_type().is_dir() || entry.file_type().is_file())
            })
            .map(Path::to_path_buf);
        let git_enabled = repository.is_some();
        if let Some(repository) = repository {
            root = repository;
        }
        let thread_file = data.join(format!(
            "{}.thread",
            version(root.as_os_str().as_encoded_bytes())
        ));
        Ok(Self {
            root,
            git_enabled,
            thread_file,
        })
    }

    pub fn info(&self) -> Value {
        json!({
            "root": self.root,
            "name": self.root.file_name().unwrap_or(self.root.as_os_str()).to_string_lossy(),
            "resumable": self.thread_file.is_file(),
            "gitEnabled": self.git_enabled,
            "platform": std::env::consts::OS,
        })
    }

    pub fn trust_file(&self, data: &Path) -> PathBuf {
        data.join("trusted-workspaces")
            .join(version(self.root.as_os_str().as_encoded_bytes()))
    }

    pub fn trusted(&self, data: &Path) -> bool {
        self.trust_file(data).is_file()
    }

    pub fn for_window(mut self, label: &str) -> Self {
        self.thread_file.set_file_name(format!(
            "{}.{label}.thread",
            version(self.root.as_os_str().as_encoded_bytes())
        ));
        self
    }

    pub(crate) fn local_path(&self, name: &str) -> Result<PathBuf> {
        let relative = Path::new(name);
        if name.contains(':') || relative.components().any(
            |part| !matches!(part, Component::Normal(value) if !value.eq_ignore_ascii_case(".git")),
        ) {
            return Err("Chemin invalide.".into());
        }
        let path = dunce::canonicalize(self.root.join(relative)).map_err(detail)?;
        self.relative(&path)?;
        Ok(path)
    }

    fn relative<'a>(&self, path: &'a Path) -> Result<&'a Path> {
        let inside = path
            .strip_prefix(&self.root)
            .map_err(|_| "Chemin hors du dossier de travail.")?;
        if inside.iter().any(|part| {
            [".git", ".vslight-state", ".npm-cache", ".cargo-cache"]
                .iter()
                .any(|reserved| part.eq_ignore_ascii_case(reserved))
        }) {
            return Err("Chemin hors du dossier de travail.".into());
        }
        Ok(inside)
    }

    pub fn watch_path(&self, name: &str) -> Result<(PathBuf, PathBuf)> {
        let path = Path::new(name);
        let leaf = path.file_name().ok_or("Fichier invalide.")?;
        let parent = path
            .parent()
            .and_then(Path::to_str)
            .ok_or("Dossier invalide.")?;
        let parent = self.local_path(parent)?;
        let file = parent.join(leaf);
        self.relative(&file)?;
        if name.contains(':')
            || !path
                .components()
                .all(|part| matches!(part, Component::Normal(_)))
        {
            return Err("Chemin invalide.".into());
        }
        Ok((parent, file))
    }

    fn files(&self, name: &str) -> Result<Value> {
        let path = self.local_path(name)?;
        let mut entries = Vec::new();
        for entry in fs::read_dir(path).map_err(detail)? {
            let entry = entry.map_err(detail)?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if [
                ".git",
                ".cargo-cache",
                ".npm-cache",
                ".vslight-state",
                "node_modules",
                "dist",
                "target",
            ]
            .iter()
            .any(|hidden| name.eq_ignore_ascii_case(hidden))
            {
                continue;
            }
            let kind = entry.file_type().map_err(detail)?;
            if kind.is_dir() || kind.is_file() {
                entries.push((kind.is_dir(), name));
            }
        }
        entries.sort_unstable_by(|(dir, name), (other_dir, other_name)| {
            other_dir.cmp(dir).then_with(|| name.cmp(other_name))
        });
        Ok(json!(
            entries
                .into_iter()
                .map(|(directory, name)| { json!({ "name": name, "directory": directory }) })
                .collect::<Vec<_>>()
        ))
    }

    pub(crate) fn read(&self, name: &str) -> Result<(String, String)> {
        read_text(&self.local_path(name)?)
    }

    pub fn quick_files(&self, trusted: bool) -> Result<Value> {
        const LIMIT: usize = 25_000;
        if trusted
            && self.git_enabled
            && let Ok(output) = git(
                &self.root,
                &[
                    "ls-files",
                    "-z",
                    "--cached",
                    "--others",
                    "--exclude-standard",
                ],
            )
        {
            let names: Vec<_> = output
                .split_terminator('\0')
                .filter(|name| self.relative(&self.root.join(name)).is_ok())
                .take(LIMIT + 1)
                .collect();
            return Ok(
                json!({ "files": &names[..names.len().min(LIMIT)], "truncated": names.len() > LIMIT }),
            );
        }
        let mut pending = VecDeque::from([self.root.clone()]);
        let mut names = Vec::new();
        let mut visited = 0;
        while let Some(path) = pending.pop_front() {
            visited += 1;
            if visited >= LIMIT || names.len() >= LIMIT {
                break;
            }
            let Ok(entries) = fs::read_dir(path) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let Ok(relative) = self.relative(&path) else {
                    continue;
                };
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                if kind.is_dir()
                    && !["node_modules", "target", "dist"]
                        .iter()
                        .any(|directory| entry.file_name().eq_ignore_ascii_case(directory))
                {
                    pending.push_back(path);
                } else if kind.is_file() {
                    names.push(relative.to_string_lossy().replace('\\', "/"));
                    if names.len() >= LIMIT {
                        break;
                    }
                }
            }
        }
        Ok(json!({ "files": names, "truncated": visited >= LIMIT || names.len() >= LIMIT }))
    }

    fn save(&self, body: &Value) -> Result<Value> {
        let path = self.local_path(required(body, "name")?)?;
        let text = required(body, "text")?;
        if text.len() as u64 > file_limit(&path) {
            return Err("Fichier trop volumineux pour l’éditeur.".into());
        }
        let mut temporary =
            tempfile::NamedTempFile::new_in(path.parent().ok_or("Chemin invalide.")?)
                .map_err(detail)?;
        temporary
            .as_file()
            .set_permissions(path.metadata().map_err(detail)?.permissions())
            .map_err(detail)?;
        temporary.write_all(text.as_bytes()).map_err(detail)?;
        if read_text(&path)?.1 != required(body, "version")? {
            return Err(
                "Le fichier a changé sur disque. Utilise Comparer pour reprendre tes modifications."
                    .into(),
            );
        }
        temporary.persist(&path).map_err(detail)?;
        Ok(json!({ "version": version(text.as_bytes()) }))
    }

    fn export_review(&self, body: &Value) -> Result<Value> {
        let date = required(body, "date")?;
        if date.len() != 10
            || !date.bytes().enumerate().all(|(index, byte)| {
                if matches!(index, 4 | 7) {
                    byte == b'-'
                } else {
                    byte.is_ascii_digit()
                }
            })
        {
            return Err("Date de revue invalide.".into());
        }
        let text = required(body, "text")?;
        if text.is_empty() || text.len() as u64 > FILE_LIMIT {
            return Err("Taille du Markdown de revue invalide.".into());
        }
        let root = self.local_path("")?;
        let mut temporary = tempfile::NamedTempFile::new_in(&root).map_err(detail)?;
        temporary.write_all(text.as_bytes()).map_err(detail)?;
        for index in 1..=100 {
            let suffix = if index == 1 {
                String::new()
            } else {
                format!("-{index}")
            };
            let name = format!("revue-{date}{suffix}.md");
            match temporary.persist_noclobber(root.join(&name)) {
                Ok(_) => return Ok(json!({ "name": name })),
                Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                    temporary = error.file;
                }
                Err(error) => return Err(detail(error.error)),
            }
        }
        Err("Trop de rapports de revue pour cette date.".into())
    }

    pub fn request(&self, route: &str, params: &Value, body: &Value) -> Result<Value> {
        match route {
            "files" => self.files(params["name"].as_str().unwrap_or_default()),
            "file" => {
                let (text, version) = self.read(required(params, "name")?)?;
                Ok(json!({ "text": text, "version": version }))
            }
            "resolve-file" => {
                let path = Path::new(required(body, "name")?);
                if !crate::platform::same_volume(path, &self.root) {
                    return Err("Chemin hors du dossier de travail.".into());
                }
                if !path.is_absolute() || path.components().any(|part| {
                    matches!(part, Component::Normal(name) if name.to_string_lossy().contains(':'))
                }) {
                    return Err("Chemin invalide.".into());
                }
                let path = dunce::canonicalize(path).map_err(detail)?;
                let relative = self.relative(&path)?;
                Ok(json!(relative.to_string_lossy().replace('\\', "/")))
            }
            "save" => self.save(body),
            "review/export" => self.export_review(body),
            "search" => self.search(body),
            "semantic-project" => self.semantic_project(required(body, "name")?),
            "git" => self.git_status(),
            "diff" => self.diff(params),
            "stage" => git(&self.root, &["add", "--", git_name(body)?]).map(Value::String),
            "unstage" => {
                let name = git_name(body)?;
                let args = if git(&self.root, &["rev-parse", "--verify", "HEAD"]).is_ok() {
                    ["restore", "--staged", "--", name]
                } else {
                    ["rm", "--cached", "--", name]
                };
                git(&self.root, &args).map(Value::String)
            }
            "commit" => {
                let text = required(body, "text")?.trim();
                if text.is_empty() {
                    return Err("Indique un message de commit.".into());
                }
                git(&self.root, &["commit", "-m", text]).map(Value::String)
            }
            _ => Err("Action inconnue.".into()),
        }
    }

    pub fn search_restricted(&self, body: &Value) -> Result<Value> {
        let query = required(body, "text")?;
        if query.is_empty() || query.len() > 500 || query.contains(['\r', '\n', '\0']) {
            return Err("Saisis un texte à rechercher sur une seule ligne.".into());
        }
        let sensitive = body["caseSensitive"] == true;
        let needle = if sensitive {
            query.to_owned()
        } else {
            query.to_ascii_lowercase()
        };
        let mut folders = VecDeque::from([self.root.clone()]);
        let mut hits = Vec::new();
        let mut budget = 12 * 1024 * 1024;
        let mut visited = 0;
        while let Some(directory) = folders.pop_front() {
            let Ok(entries) = fs::read_dir(directory) else {
                continue;
            };
            for entry in entries.flatten() {
                visited += 1;
                if visited > 2000 || hits.len() == 200 || budget == 0 {
                    return Ok(json!({ "hits": hits, "truncated": true }));
                }
                let name = entry.file_name();
                if name.to_string_lossy().starts_with('.')
                    || ["node_modules", "target", "dist"]
                        .iter()
                        .any(|item| name.eq_ignore_ascii_case(item))
                {
                    continue;
                }
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                let Ok(path) = dunce::canonicalize(entry.path()) else {
                    continue;
                };
                let Ok(relative) = self.relative(&path) else {
                    continue;
                };
                if kind.is_dir() {
                    folders.push_back(path);
                    continue;
                }
                if !kind.is_file() {
                    continue;
                }
                let Ok(metadata) = path.metadata() else {
                    continue;
                };
                if metadata.len() > (256 * 1024).min(budget) {
                    continue;
                }
                let Ok((text, _)) = read_text(&path) else {
                    continue;
                };
                budget = budget.saturating_sub(text.len() as u64);
                let name = relative.to_string_lossy().replace('\\', "/");
                for (line_number, line) in text.lines().enumerate() {
                    let offset = if sensitive {
                        line.find(&needle)
                    } else {
                        line.to_ascii_lowercase().find(&needle)
                    };
                    if let Some(offset) = offset {
                        hits.push(json!({ "name": name, "line": line_number + 1, "column": line[..offset].encode_utf16().count() + 1,
                          "preview": line.trim().chars().take(250).collect::<String>() }));
                        if hits.len() == 200 {
                            return Ok(json!({ "hits": hits, "truncated": true }));
                        }
                    }
                }
            }
        }
        Ok(json!({ "hits": hits, "truncated": false }))
    }

    pub(crate) fn git_status(&self) -> Result<Value> {
        if !self.git_enabled {
            return Ok(json!({ "enabled": false, "changes": [] }));
        }
        let result = git(
            &self.root,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--branch",
                "--no-renames",
                "--untracked-files=all",
            ],
        )?;
        let mut entries = result.split_terminator('\0');
        let branch = entries
            .next()
            .and_then(|line| line.strip_prefix("## "))
            .unwrap_or_default();
        let changes: Vec<_> = entries
            .filter_map(|line| {
                Some(json!({
                    "index": line.get(..1)?,
                    "work": line.get(1..2)?,
                    "name": line.get(3..)?
                }))
            })
            .collect();
        Ok(json!({ "enabled": true, "branch": branch, "changes": changes }))
    }

    fn semantic_project(&self, source: &str) -> Result<Value> {
        let source = self.local_path(source)?;
        let mut queue = VecDeque::from([self.root.clone()]);
        if let Some(directory) = source.parent().filter(|directory| *directory != self.root) {
            queue.push_front(directory.to_path_buf());
        }
        let mut files = Vec::new();
        let mut bytes = 0;
        let mut visited = HashSet::new();
        let mut truncated = false;
        while let Some(directory) = queue.pop_front() {
            if visited.len() >= 2000 || files.len() >= 1200 || bytes >= 8 * 1024 * 1024 {
                truncated = true;
                break;
            }
            let Ok(directory) = dunce::canonicalize(directory) else {
                continue;
            };
            if self.relative(&directory).is_err() || !visited.insert(directory.clone()) {
                continue;
            }
            let Ok(entries) = fs::read_dir(directory) else {
                continue;
            };
            for entry in entries.filter_map(std::result::Result::ok) {
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                let name = entry.file_name();
                let name = name.to_string_lossy();
                let path = entry.path();
                if kind.is_dir() {
                    if !name.starts_with('.')
                        && ![
                            "node_modules",
                            "dist",
                            "target",
                            "build",
                            "coverage",
                            "vendor",
                        ]
                        .iter()
                        .any(|ignored| name.eq_ignore_ascii_case(ignored))
                    {
                        if queue.len() < 2000 {
                            queue.push_back(path);
                        } else {
                            truncated = true;
                        }
                    }
                } else if kind.is_file() && is_semantic_file(&path) {
                    if files.len() >= 1200 || bytes >= 8 * 1024 * 1024 {
                        truncated = true;
                        break;
                    }
                    let Ok(file) = fs::File::open(&path) else {
                        continue;
                    };
                    let mut text = String::new();
                    if file.take(384 * 1024 + 1).read_to_string(&mut text).is_err() {
                        continue;
                    }
                    if text.len() > 384 * 1024 || bytes + text.len() > 8 * 1024 * 1024 {
                        truncated = true;
                        continue;
                    }
                    bytes += text.len();
                    let relative = self.relative(&path)?.to_string_lossy().replace('\\', "/");
                    files.push(json!({ "name": relative, "text": text }));
                }
            }
        }
        Ok(json!({ "files": files, "truncated": truncated }))
    }

    fn search(&self, body: &Value) -> Result<Value> {
        let query = required(body, "text")?;
        if query.is_empty() || query.len() > 500 || query.contains(['\r', '\n', '\0']) {
            return Err("Saisis un texte à rechercher sur une seule ligne.".into());
        }
        let mut process = git_command(&self.root)?;
        process.current_dir(&self.root).args([
            "grep",
            "--no-index",
            "--exclude-standard",
            "-I",
            "-F",
            "-n",
            "--column",
            "-z",
            "--color=never",
            "--no-heading",
            "--no-break",
        ]);
        if body["caseSensitive"] != true {
            process.arg("-i");
        }
        let mut child = process
            .args(["-e", query, "--"])
            .args(
                [
                    ".git",
                    "node_modules",
                    "target",
                    "dist",
                    ".cargo-cache",
                    ".npm-cache",
                    ".vslight-state",
                ]
                .map(|name| format!(":(exclude,glob)**/{name}/**")),
            )
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(detail)?;
        let stdout = child
            .stdout
            .take()
            .ok_or("Sortie de recherche indisponible.")?;
        let mut reader = BufReader::new(stdout);
        let mut buffer = Vec::with_capacity(8192);
        let mut hits = Vec::new();
        let read = (|| -> std::io::Result<()> {
            while hits.len() <= 200 {
                buffer.clear();
                if (&mut reader).take(8192).read_until(b'\n', &mut buffer)? == 0 {
                    break;
                }
                if !buffer.ends_with(b"\n") {
                    reader.skip_until(b'\n')?;
                }
                let mut parts = buffer.splitn(4, |&byte| byte == 0);
                let (Some(name), Some(line), Some(column), Some(text)) =
                    (parts.next(), parts.next(), parts.next(), parts.next())
                else {
                    continue;
                };
                let name = String::from_utf8_lossy(name);
                let (Ok(line), Ok(byte_column)) = (
                    String::from_utf8_lossy(line).parse::<u32>(),
                    String::from_utf8_lossy(column).parse::<usize>(),
                ) else {
                    continue;
                };
                let text = String::from_utf8_lossy(text);
                let byte_offset =
                    text.floor_char_boundary(byte_column.saturating_sub(1).min(text.len()));
                let column = text[..byte_offset].encode_utf16().count() + 1;
                let preview: String = text.trim().chars().take(250).collect();
                hits.push(
                    json!({ "name": name, "line": line, "column": column, "preview": preview }),
                );
            }
            Ok(())
        })();
        let truncated = hits.len() > 200;
        if truncated || read.is_err() {
            let _ = child.kill();
        }
        let result = child.wait().map_err(detail)?;
        read.map_err(detail)?;
        if !truncated && !result.success() && result.code() != Some(1) {
            return Err("La recherche Git a échoué dans ce dossier.".into());
        }
        hits.truncate(200);
        Ok(json!({ "hits": hits, "truncated": truncated }))
    }

    pub(crate) fn diff(&self, params: &Value) -> Result<Value> {
        let name = git_name(params)?;
        if params.get("untracked").is_some() {
            let (text, _) = self.read(name)?;
            let count = text.lines().count();
            let mut diff = format!("+++ {name}\n@@ -0,0 +1,{count} @@\n");
            for line in text.lines().take(6001) {
                diff.push('+');
                diff.push_str(line);
                diff.push('\n');
            }
            return Ok(Value::String(diff));
        }
        let mut args = vec![
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
        ];
        if params["layer"] == "index" {
            args.push("--cached");
        }
        args.extend(["--", name]);
        git(&self.root, &args).map(Value::String)
    }
}

fn is_semantic_file(path: &Path) -> bool {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    matches!(
        extension,
        "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs"
    ) || name == "package.json"
        || name == "jsconfig.json"
        || (name.starts_with("tsconfig") && name.ends_with(".json"))
}

pub(crate) fn git_name(body: &Value) -> Result<&str> {
    let name = required(body, "name")?;
    if name.is_empty()
        || name.contains(':')
        || Path::new(name).components().any(
            |part| !matches!(part, Component::Normal(value) if !value.eq_ignore_ascii_case(".git")),
        )
    {
        return Err("Chemin Git invalide.".into());
    }
    Ok(name)
}

pub(crate) fn version(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn read_text(path: &Path) -> Result<(String, String)> {
    let limit = file_limit(path);
    let file = fs::File::open(path).map_err(detail)?;
    let metadata = file.metadata().map_err(detail)?;
    if !metadata.is_file() || metadata.len() > limit {
        return Err("Fichier trop volumineux pour l’éditeur.".into());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(detail)?;
    if bytes.len() as u64 > limit || bytes.contains(&0) {
        return Err("Fichier binaire ou trop volumineux pour l’éditeur.".into());
    }
    let version = version(&bytes);
    let text =
        String::from_utf8(bytes).map_err(|_| "L’éditeur prend en charge les fichiers UTF-8.")?;
    Ok((text, version))
}

fn file_limit(path: &Path) -> u64 {
    if path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("ipynb"))
    {
        crate::notebook::FILE_LIMIT
    } else {
        FILE_LIMIT
    }
}

pub(crate) fn git(root: &Path, args: &[&str]) -> Result<String> {
    let output = git_command(root)?
        .current_dir(root)
        .arg("--literal-pathspecs")
        .args(args)
        .output()
        .map_err(detail)?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

pub(crate) fn git_command(root: &Path) -> Result<std::process::Command> {
    let git = cli_for_workspace("git", Some(root))
        .ok_or("Git est introuvable hors du dossier de travail.")?;
    let mut process = scoped_command(git, root);
    process
        .args(["-c", "core.fsmonitor=false"])
        .env_remove("GIT_EXTERNAL_DIFF");
    Ok(process)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_paths_outside_the_workspace_and_private_state() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("repo");
        fs::create_dir(&root).unwrap();
        fs::create_dir(root.join(".vslight-state")).unwrap();
        fs::write(root.join("main.ts"), "hello").unwrap();
        fs::write(root.join(".vslight-state/auth.txt"), "test fixture").unwrap();
        fs::write(fixture.path().join("outside.txt"), "test fixture").unwrap();
        let workspace = Workspace::open(&root, fixture.path()).unwrap();
        assert!(workspace.read("main.ts").is_ok());
        for invalid in [
            "../outside.txt",
            ".git/config",
            "main.ts:stream",
            ".vslight-state/auth.txt",
        ] {
            assert!(workspace.read(invalid).is_err(), "{invalid}");
        }
        assert!(
            workspace
                .read(&fixture.path().join("outside.txt").to_string_lossy())
                .is_err()
        );
    }

    #[test]
    fn enforces_file_and_search_limits() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("repo");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("main.ts"), "hello").unwrap();
        fs::File::create(root.join("large.txt"))
            .unwrap()
            .set_len(FILE_LIMIT + 1)
            .unwrap();
        let workspace = Workspace::open(&root, fixture.path()).unwrap();
        assert!(workspace.read("large.txt").is_err());
        assert!(
            workspace
                .search_restricted(&json!({ "text": "a".repeat(501) }))
                .is_err()
        );
        assert_eq!(
            workspace
                .search_restricted(&json!({ "text": "hello" }))
                .unwrap()["hits"][0]["name"],
            "main.ts"
        );
        let (_, version) = workspace.read("main.ts").unwrap();
        assert!(
            workspace
                .save(&json!({ "name": "main.ts", "version": version,
            "text": "x".repeat(FILE_LIMIT as usize + 1) }))
                .is_err()
        );
        assert_eq!(workspace.read("main.ts").unwrap().0, "hello");
    }
}
