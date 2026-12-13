use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;

use crate::{Result, cli_for_workspace, detail, required, scoped_command};

const FILE_LIMIT: u64 = 2 * 1024 * 1024;
const FILE_NOT_FOUND: &str = "Fichier introuvable.";
const PRIVATE_PATHS: [&str; 4] = [".git", ".vslight-state", ".npm-cache", ".cargo-cache"];

#[derive(Clone)]
pub struct Workspace {
    pub root: PathBuf,
    pub git_enabled: bool,
    pub thread_file: PathBuf,
    pub(crate) history_dir: PathBuf,
}

impl Workspace {
    pub fn open(path: &Path, data: &Path) -> Result<Self> {
        let root = dunce::canonicalize(path).map_err(detail)?;
        if !root.is_dir() {
            return Err("Choisis un dossier de travail.".into());
        }
        let git_enabled = Self::has_git_marker(&root);
        let thread_file = data.join(format!(
            "{}.thread",
            version(root.as_os_str().as_encoded_bytes())
        ));
        let history_dir = data
            .join("local-history")
            .join(version(root.as_os_str().as_encoded_bytes()));
        Ok(Self {
            root,
            git_enabled,
            thread_file,
            history_dir,
        })
    }

    pub fn parent_repository(
        &self,
        data: &Path,
        jobs: &crate::process_job::CommandJobs,
    ) -> Option<Self> {
        if self.git_enabled {
            return None;
        }
        let home =
            crate::platform::home_directory().and_then(|path| dunce::canonicalize(path).ok());
        for parent in self.root.ancestors().skip(1) {
            if parent.parent().is_none() || home.as_deref() == Some(parent) {
                break;
            }
            let candidate = Workspace::open(parent, data).ok()?;
            if !candidate.git_enabled {
                continue;
            }
            let top =
                crate::git_workflow::command(jobs, &self.root, &["rev-parse", "--show-toplevel"])
                    .ok()?;
            let actual = dunce::canonicalize(top.trim_end_matches(['\r', '\n'])).ok()?;
            return (actual == candidate.root).then_some(candidate);
        }
        None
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

    pub fn git_review_repositories(&self) -> Value {
        let mut repositories = Vec::new();
        let mut folders = VecDeque::from([(self.root.clone(), 0)]);
        let mut remaining = 8_000;
        if self.git_enabled {
            repositories.push(String::new());
        }
        'scan: while let Some((folder, depth)) = folders.pop_front() {
            let Ok(entries) = fs::read_dir(folder) else {
                continue;
            };
            for entry in entries.flatten() {
                if remaining == 0 || repositories.len() == 100 {
                    break 'scan;
                }
                remaining -= 1;
                let name = entry.file_name();
                if name.to_string_lossy().starts_with('.')
                    || ["node_modules", "target", "dist", "vendor"]
                        .iter()
                        .any(|item| name.eq_ignore_ascii_case(item))
                    || !entry.file_type().is_ok_and(|kind| kind.is_dir())
                {
                    continue;
                }
                let path = entry.path();
                let Ok(relative) = path.strip_prefix(&self.root) else {
                    continue;
                };
                let Some(relative) = relative.to_str() else {
                    continue;
                };
                if self.local_path(relative).ok().as_ref() != Some(&path) {
                    continue;
                }
                if Self::has_git_marker(&path) {
                    repositories.push(relative.replace('\\', "/"));
                }
                if depth < 5 {
                    folders.push_back((path, depth + 1));
                }
            }
        }
        repositories.sort_unstable();
        json!({"repositories":repositories,"truncated": remaining == 0 || repositories.len() == 100})
    }

    fn has_git_marker(root: &Path) -> bool {
        fs::symlink_metadata(root.join(".git"))
            .is_ok_and(|entry| entry.file_type().is_dir() || entry.file_type().is_file())
    }

    pub fn git_review_root(&self, body: &Value) -> Result<PathBuf> {
        let repository = match body.get("repository") {
            None => "",
            Some(value) => value.as_str().ok_or("Chemin de dépôt invalide.")?,
        };
        let root = self.local_path(repository)?;
        if !root.is_dir() || !Self::has_git_marker(&root) {
            return Err("Ce dossier ne contient pas de dépôt Git.".into());
        }
        Ok(root)
    }

    pub fn trust_file(&self, data: &Path) -> PathBuf {
        data.join("trusted-workspaces")
            .join(version(self.root.as_os_str().as_encoded_bytes()))
    }

    pub fn profile_file(&self, data: &Path) -> PathBuf {
        data.join("workspace-profiles")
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
        let path = dunce::canonicalize(self.root.join(relative)).map_err(file_error)?;
        self.relative(&path)?;
        Ok(path)
    }

    fn relative<'a>(&self, path: &'a Path) -> Result<&'a Path> {
        let inside = path
            .strip_prefix(&self.root)
            .map_err(|_| "Chemin hors du dossier de travail.")?;
        if inside.iter().any(|part| {
            PRIVATE_PATHS
                .iter()
                .any(|reserved| part.eq_ignore_ascii_case(reserved))
        }) {
            return Err("Chemin hors du dossier de travail.".into());
        }
        Ok(inside)
    }

    pub fn reference_path(
        &self,
        name: &str,
        from: Option<&str>,
        allow_external: bool,
    ) -> Result<PathBuf> {
        let path = Path::new(name);
        if name.is_empty()
            || name.len() > 8192
            || name.starts_with("//")
            || name.contains('\\')
            || name.chars().any(char::is_control)
            || path.components().any(|part| match part {
                Component::Normal(part) => {
                    part.to_string_lossy().contains(':')
                        || PRIVATE_PATHS
                            .iter()
                            .any(|reserved| part.eq_ignore_ascii_case(reserved))
                }
                Component::Prefix(_) | Component::RootDir => !path.is_absolute(),
                _ => false,
            })
        {
            return Err("Lien de fichier invalide.".into());
        }
        let candidate = if path.is_absolute() {
            path.to_path_buf()
        } else if let Some(source) = from {
            self.local_path(source)?
                .parent()
                .ok_or("Dossier source introuvable.")?
                .join(path)
        } else {
            self.root.join(path)
        };
        if !allow_external {
            let relative = self.relative(&candidate)?;
            let mut depth = 0usize;
            for component in relative.components() {
                match component {
                    Component::Normal(_) => depth += 1,
                    Component::ParentDir => {
                        depth = depth
                            .checked_sub(1)
                            .ok_or("Lien hors du dossier de travail.")?
                    }
                    _ => {}
                }
            }
        }
        let file =
            dunce::canonicalize(candidate).map_err(|_| "Le fichier du lien est introuvable.")?;
        if !allow_external {
            self.relative(&file)?;
        }
        if !file.is_file()
            || file.components().any(|part| match part {
                Component::Normal(part) => PRIVATE_PATHS
                    .iter()
                    .any(|reserved| part.eq_ignore_ascii_case(reserved)),
                _ => false,
            })
        {
            return Err("Ce lien ne désigne pas un fichier que SVLight peut ouvrir.".into());
        }
        Ok(file)
    }

    pub fn reference_name(&self, path: &Path) -> Result<String> {
        Ok(self.relative(path)?.to_string_lossy().replace('\\', "/"))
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
        if fs::symlink_metadata(&file).is_ok_and(|entry| entry.file_type().is_symlink()) {
            self.relative(&dunce::canonicalize(&file).map_err(file_error)?)?;
        }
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
        let (text, version, _) = read_text(&self.local_path(name)?)?;
        Ok((text, version))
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

    pub(crate) fn save(&self, body: &Value) -> Result<Value> {
        let path = self.local_path(required(body, "name")?)?;
        let text = required(body, "text")?;
        let (previous, previous_version, previous_encoding) = read_text(&path)?;
        let encoding = body["encoding"]
            .as_str()
            .map(crate::file_encoding::Encoding::parse)
            .transpose()?
            .unwrap_or(previous_encoding);
        let expected = required(body, "version")?;
        if previous_version != expected {
            return Err(
                "Le fichier a changé sur disque. Utilise Comparer pour reprendre tes modifications."
                    .into(),
            );
        }
        let bytes = encoding.encode(text, file_limit(&path))?;
        if previous != text || encoding != previous_encoding {
            let mut temporary =
                tempfile::NamedTempFile::new_in(path.parent().ok_or("Chemin invalide.")?)
                    .map_err(detail)?;
            temporary
                .as_file()
                .set_permissions(path.metadata().map_err(detail)?.permissions())
                .map_err(detail)?;
            temporary.write_all(&bytes).map_err(detail)?;
            crate::local_history::record(self, &self.reference_name(&path)?, &previous)?;
            if read_text(&path)?.1 != expected {
                return Err("Le fichier a changé pendant l’enregistrement.".into());
            }
            temporary.persist(&path).map_err(detail)?;
        }
        Ok(json!({ "version": version(&bytes), "encoding": encoding.label() }))
    }

    pub(crate) fn new_entry_path(&self, name: &str) -> Result<(PathBuf, PathBuf)> {
        if name.contains('\\') || name.split('/').any(|part| matches!(part, "" | "." | "..")) {
            return Err("Chemin invalide.".into());
        }
        let (parent, path) = self.watch_path(name)?;
        let leaf = path
            .file_name()
            .and_then(|part| part.to_str())
            .ok_or("Nom invalide.")?;
        if leaf.ends_with(['.', ' '])
            || leaf
                .chars()
                .any(|ch| ch.is_control() || "<>\"|?*".contains(ch))
        {
            return Err("Nom de fichier ou de dossier invalide.".into());
        }
        Ok((parent, path))
    }

    fn rename_file(&self, body: &Value) -> Result<Value> {
        let old = required(body, "from")?;
        let name = required(body, "name")?;
        let (_, source) = self.watch_path(old)?;
        let (_, target) = self.new_entry_path(name)?;
        if source == target
            || !fs::symlink_metadata(&source)
                .map_err(detail)?
                .file_type()
                .is_file()
        {
            return Err("Choisis un autre nom pour un fichier ordinaire.".into());
        }
        if let Some(expected) = body["version"].as_str()
            && self.read(old)?.1 != expected
        {
            return Err("Le fichier a changé depuis son ouverture.".into());
        }
        crate::platform::rename_file(&source, &target).map_err(detail)?;
        Ok(json!({"name":name}))
    }

    fn create_entry(&self, body: &Value) -> Result<Value> {
        let name = required(body, "name")?;
        let (parent, path) = self.new_entry_path(name)?;
        let result = match required(body, "kind")? {
            "directory" => fs::create_dir(path),
            "file" if body["copyFrom"].is_string() => {
                self.copy_file(required(body, "copyFrom")?, &parent, &path)?;
                return Ok(json!({"name":name}));
            }
            "file" => {
                let text = required(body, "text")?;
                if text.len() as u64 > file_limit(&path) {
                    return Err("Fichier trop volumineux pour l’éditeur.".into());
                }
                let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(detail)?;
                temporary.write_all(text.as_bytes()).map_err(detail)?;
                temporary
                    .persist_noclobber(path)
                    .map(|_| ())
                    .map_err(|error| error.error)
            }
            _ => return Err("Type d’entrée inconnu.".into()),
        };
        result.map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                "Ce nom est déjà utilisé.".into()
            } else {
                detail(error)
            }
        })?;
        Ok(json!({
            "name": name,
            "version": body["text"].as_str().map(|text| version(text.as_bytes())),
        }))
    }

    fn copy_file(&self, name: &str, parent: &Path, destination: &Path) -> Result<()> {
        const LIMIT: u64 = 32 * 1024 * 1024;
        let file = fs::File::open(self.local_path(name)?).map_err(file_error)?;
        let metadata = file.metadata().map_err(detail)?;
        if !metadata.is_file() || metadata.len() > LIMIT {
            return Err("La duplication est limitée aux fichiers de 32 Mio.".into());
        }
        let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(detail)?;
        let copied = std::io::copy(&mut file.take(LIMIT + 1), &mut temporary).map_err(detail)?;
        if copied > LIMIT {
            return Err("La duplication est limitée aux fichiers de 32 Mio.".into());
        }
        temporary
            .as_file()
            .set_permissions(metadata.permissions())
            .map_err(detail)?;
        temporary
            .persist_noclobber(destination)
            .map_err(|error| detail(error.error))?;
        Ok(())
    }

    fn export_review(&self, body: &Value, prefix: &str) -> Result<Value> {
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
            let name = format!("{prefix}-{date}{suffix}.md");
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
        if !self.git_enabled && matches!(route, "diff" | "stage" | "unstage" | "commit") {
            return Err("Ce dossier ne contient pas de dépôt Git.".into());
        }
        match route {
            "files" => self.files(params["name"].as_str().unwrap_or_default()),
            "file" => match self
                .local_path(required(params, "name")?)
                .and_then(|path| read_text(&path))
            {
                Ok((text, version, encoding)) => {
                    Ok(json!({ "text": text, "version": version, "encoding": encoding.label() }))
                }
                Err(error) if params["disk"] == "1" && error == FILE_NOT_FOUND => Ok(Value::Null),
                Err(error) => Err(error),
            },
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
            "history/list" | "history/read" | "history/restore" => {
                crate::local_history::request(self, route, body)
            }
            "replace/preview" | "replace/apply" => {
                crate::project_replace::request(self, route, body)
            }
            "files/create" => self.create_entry(body),
            "files/rename" => self.rename_file(body),
            "image/preview" => crate::image_preview::request(self, body),
            "review/export" => self.export_review(body, "revue"),
            "session/export" => self.export_review(body, "conversation"),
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
        if body["regex"] == true {
            return crate::project_replace::regex_search(self, body, false);
        }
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
                let Ok((text, _, _)) = read_text(&path) else {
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
        let merge_in_progress = git(
            &self.root,
            &["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
        )
        .is_ok();
        Ok(
            json!({ "enabled": true, "branch": branch, "changes": changes, "mergeInProgress": merge_in_progress }),
        )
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
        if body["regex"] == true {
            return crate::project_replace::regex_search(self, body, true);
        }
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

fn file_error(error: std::io::Error) -> String {
    if error.kind() == std::io::ErrorKind::NotFound {
        FILE_NOT_FOUND.into()
    } else {
        detail(error)
    }
}

fn read_text(path: &Path) -> Result<(String, String, crate::file_encoding::Encoding)> {
    let limit = file_limit(path);
    let file = fs::File::open(path).map_err(file_error)?;
    let metadata = file.metadata().map_err(detail)?;
    if !metadata.is_file() || metadata.len() > limit {
        return Err("Fichier trop volumineux pour l’éditeur.".into());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(detail)?;
    if bytes.len() as u64 > limit {
        return Err("Fichier binaire ou trop volumineux pour l’éditeur.".into());
    }
    let version = version(&bytes);
    let (text, encoding) = crate::file_encoding::Encoding::decode(&bytes)?;
    Ok((text, version, encoding))
}

pub(crate) fn file_limit(path: &Path) -> u64 {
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
    fn reviews_commits_from_the_selected_nested_repository_only() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("projects");
        let workspace_data = fixture.path().join("data");
        let first = root.join("first");
        let second = root.join("group/second");
        for (directory, title) in [(&first, "first change"), (&second, "second change")] {
            fs::create_dir_all(directory).unwrap();
            git(directory, &["init", "-b", "main"]).unwrap();
            fs::write(directory.join("test.txt"), title).unwrap();
            git(directory, &["add", "test.txt"]).unwrap();
            git(
                directory,
                &[
                    "-c",
                    "user.name=SVLight",
                    "-c",
                    "user.email=test@example.com",
                    "commit",
                    "-m",
                    title,
                ],
            )
            .unwrap();
        }
        let workspace = Workspace::open(&root, &workspace_data).unwrap();
        let jobs = crate::process_job::CommandJobs::default();
        let request = |route: &str, body: &Value| {
            crate::git_workflow::request(&workspace, route, body, &jobs)
        };
        assert_eq!(
            request("git/repositories", &Value::Null).unwrap()["repositories"],
            json!(["first", "group/second"])
        );
        let commits = request("git/commits", &json!({"repository":"group/second"})).unwrap();
        assert_eq!(commits[0]["title"], "second change");
        let body = json!({"repository":"group/second", "kind":"commit", "id":commits[0]["id"]});
        let review = request("git/review", &body).unwrap();
        assert!(review["diff"].as_str().unwrap().contains("+second change"));
        let mut wrong = body;
        wrong["repository"] = json!("first");
        assert!(request("git/review", &wrong).is_err());
        assert!(request("git/commits", &json!({"repository":"../projects/first"})).is_err());
    }

    #[test]
    fn saves_explicit_encoding_and_renames_without_overwriting() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("project");
        fs::create_dir(&root).unwrap();
        let workspace = Workspace::open(&root, fixture.path()).unwrap();
        fs::write(root.join("source.txt"), "🚀\r\n").unwrap();
        fs::write(root.join("existing.txt"), "keep").unwrap();
        let (_, before) = workspace.read("source.txt").unwrap();
        let converted = workspace.save(&json!({"name":"source.txt","text":"🚀\r\n","version":before,"encoding":"UTF-16 BE"})).unwrap();
        assert_ne!(converted["version"], before);
        assert_eq!(
            &fs::read(root.join("source.txt")).unwrap()[..2],
            &[0xfe, 0xff]
        );
        assert_eq!(workspace.read("source.txt").unwrap().0, "🚀\r\n");
        for (name, version) in [
            ("existing.txt", converted["version"].as_str().unwrap()),
            ("moved.txt", before.as_str()),
        ] {
            assert!(
                workspace
                    .rename_file(&json!({"from":"source.txt","name":name,"version":version}))
                    .is_err()
            );
        }
        workspace
            .rename_file(
                &json!({"from":"source.txt","name":"moved.txt","version":converted["version"]}),
            )
            .unwrap();
        assert!(!root.join("source.txt").exists());
        assert_eq!(workspace.read("existing.txt").unwrap().0, "keep");
        let file = workspace
            .request("file", &json!({"name":"moved.txt"}), &Value::Null)
            .unwrap();
        assert_eq!(file["encoding"], "UTF-16 BE");
        assert_eq!(file["text"], "🚀\r\n");
    }

    #[test]
    fn keeps_the_selected_directory_inside_a_parent_repository() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("repository");
        let selected = root.join("notes");
        fs::create_dir_all(&selected).unwrap();
        git(&root, &["init", "-b", "main"]).unwrap();
        let repository = Workspace::open(&root, fixture.path()).unwrap();
        let workspace = Workspace::open(&selected, fixture.path()).unwrap();

        assert_eq!(workspace.root, dunce::canonicalize(selected).unwrap());
        assert!(repository.git_enabled);
        assert!(!workspace.git_enabled);
        let suggested = workspace
            .parent_repository(fixture.path(), &crate::process_job::CommandJobs::default())
            .unwrap();
        assert_eq!(suggested.root, repository.root);
        assert_ne!(
            workspace.trust_file(fixture.path()),
            repository.trust_file(fixture.path())
        );
        assert!(
            workspace
                .request("commit", &Value::Null, &json!({"text":"test"}))
                .is_err()
        );
    }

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

    #[test]
    fn creates_entries_inside_the_workspace_without_overwriting() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("repo");
        fs::create_dir(&root).unwrap();
        let workspace = Workspace::open(&root, fixture.path()).unwrap();
        workspace
            .create_entry(&json!({ "kind": "directory", "name": "notes" }))
            .unwrap();
        let new_file = |name, text| json!({ "kind": "file", "name": name, "text": text });
        workspace
            .create_entry(&new_file("notes/main.md", "original"))
            .unwrap();
        assert!(
            workspace
                .create_entry(&new_file("notes/main.md", "other"))
                .is_err()
        );
        assert_eq!(workspace.read("notes/main.md").unwrap().0, "original");
        for name in [
            "../outside.md",
            ".git",
            "notes/.vslight-state",
            "notes/main.md:stream",
        ] {
            assert!(
                workspace.create_entry(&new_file(name, "")).is_err(),
                "{name}"
            );
        }
    }

    #[test]
    fn resolves_links_relative_to_the_source_file_or_workspace() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("workspace");
        let docs = root.join("docs");
        fs::create_dir_all(&docs).unwrap();
        fs::write(docs.join("guide.md"), "").unwrap();
        fs::write(root.join("config.txt"), "").unwrap();
        let other = fixture.path().join("external.md");
        fs::write(&other, "").unwrap();
        let workspace = Workspace::open(&root, fixture.path()).unwrap();
        let internal = workspace
            .reference_path("../config.txt", Some("docs/guide.md"), false)
            .unwrap();
        assert_eq!(workspace.reference_name(&internal).unwrap(), "config.txt");
        assert!(
            workspace
                .reference_path("../external.md", None, false)
                .is_err()
        );
        let external = workspace
            .reference_path("../external.md", None, true)
            .unwrap();
        assert_eq!(external, dunce::canonicalize(other).unwrap());
        assert!(workspace.reference_name(&external).is_err());
        assert!(
            workspace
                .reference_path(".git/config", None, false)
                .is_err()
        );
        assert!(workspace.reference_path("missing.md", None, false).is_err());
    }
}
