use crate::{Result, detail, workspace::version};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

const MAX_WINDOWS: usize = 64;
const MAX_LEGACY_FILE: u64 = 64 * 1024;
const MAX_FILE: u64 = 4 * 1024 * 1024;
static CHECKPOINTS: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Conversation {
    agent: String,
    id: String,
    title: Option<String>,
    #[serde(default)]
    selected: bool,
}

#[derive(Default, Deserialize, Serialize)]
struct Checkpoint {
    windows: BTreeMap<String, Vec<Conversation>>,
}

fn file(data: &Path, root: &Path, profile: &str) -> PathBuf {
    let workspace = version(root.as_os_str().as_encoded_bytes());
    data.join("conversation-checkpoints")
        .join(format!("{workspace}-{}.json", version(profile.as_bytes())))
}

fn window_file(data: &Path, root: &Path, profile: &str) -> PathBuf {
    file(data, root, profile).with_extension("windows.json")
}

fn valid_window(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn valid(records: &[Conversation]) -> bool {
    let mut identities = HashSet::new();
    let mut selected = HashSet::new();
    records.len() <= crate::agent_slots::LIMIT
        && records.iter().all(|entry| {
            valid_entry(entry)
                && identities.insert((&entry.agent, &entry.id))
                && (!entry.selected || selected.insert(&entry.agent))
        })
}

fn valid_entry(entry: &Conversation) -> bool {
    matches!(
        entry.agent.as_str(),
        "codex" | "claude" | "vibe" | "opencode" | "zcode"
    ) && !entry.id.is_empty()
        && entry.id.len() <= 512
        && entry.title.as_ref().is_none_or(|title| title.len() <= 2048)
}

fn read<T: serde::de::DeserializeOwned>(path: &Path, max: u64) -> Result<Option<T>> {
    let input = match fs::File::open(path) {
        Ok(input) => input,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(detail(error)),
    };
    let mut bytes = Vec::new();
    input
        .take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(detail)?;
    if bytes.len() as u64 > max {
        return Err("Sauvegarde des fils trop volumineuse.".into());
    }
    serde_json::from_slice(&bytes).map(Some).map_err(detail)
}

fn write(path: &Path, value: &impl Serialize, max: u64) -> Result<()> {
    let bytes = serde_json::to_vec(value).map_err(detail)?;
    if bytes.len() as u64 > max {
        return Err("Sauvegarde des fils trop volumineuse.".into());
    }
    let directory = path.parent().ok_or("Dossier de sauvegarde indisponible.")?;
    fs::create_dir_all(directory).map_err(detail)?;
    let mut temporary = tempfile::NamedTempFile::new_in(directory).map_err(detail)?;
    temporary.write_all(&bytes).map_err(detail)?;
    temporary.as_file().sync_all().map_err(detail)?;
    temporary.persist(path).map_err(detail)?;
    Ok(())
}

fn valid_legacy(records: &[Conversation]) -> bool {
    records.len() <= crate::agent_slots::LIMIT && records.iter().all(valid_entry)
}

pub fn load(data: &Path, root: &Path, profile: &str) -> Result<Option<Vec<Conversation>>> {
    let records = read::<Vec<Conversation>>(&file(data, root, profile), MAX_LEGACY_FILE)?;
    if records
        .as_deref()
        .is_some_and(|records| !valid_legacy(records))
    {
        return Err("Sauvegarde des fils illisible.".into());
    }
    Ok(records)
}

#[cfg(test)]
fn save(data: &Path, root: &Path, profile: &str, records: Vec<Conversation>) -> Result<()> {
    if !valid_legacy(&records) {
        return Err("Liste des fils à sauvegarder invalide.".into());
    }
    let _guard = CHECKPOINTS.lock().unwrap();
    if load(data, root, profile).ok().flatten().as_ref() == Some(&records) {
        return Ok(());
    }
    write(&file(data, root, profile), &records, MAX_LEGACY_FILE)
}

fn read_windows(path: &Path) -> Result<Option<Checkpoint>> {
    let checkpoint = read::<Checkpoint>(path, MAX_FILE)?;
    if checkpoint.as_ref().is_some_and(|checkpoint| {
        checkpoint.windows.len() > MAX_WINDOWS
            || checkpoint
                .windows
                .iter()
                .any(|(id, records)| !valid_window(id) || !valid(records))
    }) {
        return Err("Sauvegarde des fenêtres illisible.".into());
    }
    Ok(checkpoint)
}

pub fn restorable_windows(data: &Path, root: &Path, profile: &str) -> Result<Option<Vec<String>>> {
    Ok(read_windows(&window_file(data, root, profile))?
        .map(|checkpoint| checkpoint.windows.into_keys().collect()))
}

// A successful migration leaves the legacy file intact for rollback.
// None means that the primary window may import the legacy WebView state.
pub fn load_window(
    data: &Path,
    root: &Path,
    profile: &str,
    window: &str,
    migrate: bool,
    legacy_local: Option<Vec<Conversation>>,
    legacy_layout: Option<Vec<Conversation>>,
) -> Result<Option<Vec<Conversation>>> {
    if !valid_window(window) {
        return Err("Identifiant de fenêtre invalide.".into());
    }
    let path = window_file(data, root, profile);
    let _guard = CHECKPOINTS.lock().unwrap();
    if let Some(checkpoint) = read_windows(&path)? {
        let mut seen = HashSet::new();
        for (id, mut records) in checkpoint.windows {
            records.retain(|entry| seen.insert((entry.agent.clone(), entry.id.clone())));
            if id == window {
                return Ok(Some(records));
            }
        }
        return Ok(Some(Vec::new()));
    }
    if !migrate {
        return Ok(Some(Vec::new()));
    }
    let legacy = match legacy_local.filter(|records| valid_legacy(records)) {
        Some(records) => Some(records),
        None => load(data, root, profile)?
            .or_else(|| legacy_layout.filter(|records| valid_legacy(records))),
    };
    let Some(mut records) = legacy else {
        return Ok(None);
    };
    let mut seen = HashSet::new();
    let mut selected = HashSet::new();
    records.retain_mut(|entry| {
        if !seen.insert((entry.agent.clone(), entry.id.clone())) {
            return false;
        }
        entry.selected = entry.selected && selected.insert(entry.agent.clone());
        true
    });
    write_windows(&path, Checkpoint::default(), window, records.clone())?;
    Ok(Some(records))
}

pub fn save_window(
    data: &Path,
    root: &Path,
    profile: &str,
    window: &str,
    mut records: Vec<Conversation>,
) -> Result<()> {
    if !valid_window(window) || !valid(&records) {
        return Err("Liste des fils à sauvegarder invalide.".into());
    }
    let path = window_file(data, root, profile);
    let _guard = CHECKPOINTS.lock().unwrap();
    let stored = read_windows(&path)?;
    if records.is_empty() && stored.is_none() {
        return Ok(());
    }
    if let Some(checkpoint) = &stored {
        let owned_elsewhere: HashSet<_> = checkpoint
            .windows
            .iter()
            .filter(|(id, _)| id.as_str() != window)
            .flat_map(|(_, records)| records.iter().map(|entry| (&entry.agent, &entry.id)))
            .collect();
        records.retain(|entry| !owned_elsewhere.contains(&(&entry.agent, &entry.id)));
    }
    if stored.as_ref().is_some_and(|checkpoint| {
        checkpoint
            .windows
            .get(window)
            .map_or(records.is_empty(), |previous| previous == &records)
    }) {
        return Ok(());
    }
    write_windows(&path, stored.unwrap_or_default(), window, records)
}

fn write_windows(
    path: &Path,
    mut checkpoint: Checkpoint,
    window: &str,
    records: Vec<Conversation>,
) -> Result<()> {
    if !valid_window(window) || !valid(&records) {
        return Err("Liste des fils à sauvegarder invalide.".into());
    }
    if records.is_empty() {
        checkpoint.windows.remove(window);
    } else {
        checkpoint.windows.insert(window.to_owned(), records);
    }
    if checkpoint.windows.len() > MAX_WINDOWS {
        return Err("La sauvegarde a atteint la limite de 64 fenêtres.".into());
    }
    write(path, &checkpoint, MAX_FILE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{process::Command, thread};

    fn six(prefix: &str) -> Vec<Conversation> {
        (0..6)
            .map(|index| Conversation {
                agent: "codex".into(),
                id: format!("{prefix}-{index}"),
                title: None,
                selected: index == 2,
            })
            .collect()
    }

    #[test]
    fn twelve_conversations_survive_both_window_close_orders() {
        for order in [["one", "two"], ["two", "one"]] {
            let data = tempfile::tempdir().unwrap();
            let root = Path::new("workspace");
            thread::scope(|scope| {
                for window in order {
                    let data = data.path();
                    scope.spawn(move || save_window(data, root, "", window, six(window)).unwrap());
                }
            });
            for window in order {
                save_window(data.path(), root, "", window, six(window)).unwrap();
            }
            assert_eq!(
                restorable_windows(data.path(), root, "").unwrap(),
                Some(vec!["one".to_owned(), "two".to_owned()])
            );
            for window in order {
                assert_eq!(
                    load_window(data.path(), root, "", window, false, None, None).unwrap(),
                    Some(six(window))
                );
            }
            assert!(
                restorable_windows(data.path(), root, "other-account")
                    .unwrap()
                    .is_none()
            );
            assert!(
                restorable_windows(data.path(), Path::new("other-workspace"), "")
                    .unwrap()
                    .is_none()
            );
        }
    }

    #[test]
    fn legacy_checkpoint_is_preserved_and_closed_threads_do_not_return() {
        let data = tempfile::tempdir().unwrap();
        let data = data.path();
        let root = Path::new("workspace");
        let records = six("legacy");
        save(data, root, "", records.clone()).unwrap();
        let original = fs::read(file(data, root, "")).unwrap();
        assert_eq!(
            load_window(data, root, "", "secondary", false, None, None).unwrap(),
            Some(vec![])
        );
        assert_eq!(
            load_window(data, root, "", "initial", true, None, None).unwrap(),
            Some(records.clone())
        );
        let mut remaining = records;
        remaining.remove(1);
        save_window(data, root, "", "initial", remaining.clone()).unwrap();
        assert_eq!(
            load_window(data, root, "", "initial", true, None, None).unwrap(),
            Some(remaining)
        );
        save_window(data, root, "", "initial", vec![]).unwrap();
        assert_eq!(restorable_windows(data, root, "").unwrap(), Some(vec![]));
        assert_eq!(
            load_window(data, root, "", "reopened", true, None, None).unwrap(),
            Some(vec![])
        );
        assert_eq!(fs::read(file(data, root, "")).unwrap(), original);
    }

    #[test]
    fn migration_can_recover_legacy_layout_when_no_checkpoint_exists() {
        let data = tempfile::tempdir().unwrap();
        let data = data.path();
        let root = Path::new("workspace");
        save_window(data, root, "", "fresh", vec![]).unwrap();
        assert_eq!(restorable_windows(data, root, "").unwrap(), None);
        assert_eq!(
            load_window(data, root, "", "initial", true, None, Some(six("layout"))).unwrap(),
            Some(six("layout"))
        );
        assert_eq!(
            load_window(data, root, "", "initial", false, None, None).unwrap(),
            Some(six("layout"))
        );
    }

    #[test]
    fn legacy_local_close_takes_precedence_over_the_older_disk_checkpoint() {
        let data = tempfile::tempdir().unwrap();
        let data = data.path();
        let root = Path::new("workspace");
        save(data, root, "", six("legacy")).unwrap();
        assert_eq!(
            load_window(data, root, "", "initial", true, Some(vec![]), None).unwrap(),
            Some(vec![])
        );
        assert_eq!(restorable_windows(data, root, "").unwrap(), Some(vec![]));
        assert_eq!(load(data, root, "").unwrap(), Some(six("legacy")));
    }

    #[test]
    fn duplicate_thread_is_restorable_in_only_one_window() {
        let data = tempfile::tempdir().unwrap();
        let data = data.path();
        let root = Path::new("workspace");
        save_window(data, root, "", "owner", six("owner")).unwrap();
        let mut other = six("secondary");
        other.push(six("owner").remove(1));
        save_window(data, root, "", "secondary", other).unwrap();
        assert_eq!(
            load_window(data, root, "", "secondary", false, None, None).unwrap(),
            Some(six("secondary"))
        );
        save_window(data, root, "", "owner", vec![]).unwrap();
        assert_eq!(
            load_window(data, root, "", "secondary", false, None, None).unwrap(),
            Some(six("secondary"))
        );
    }

    #[test]
    fn checkpoint_writer_child() {
        let Some(data) = std::env::var_os("VSLIGHT_TEST_CHECKPOINT_WRITER") else {
            return;
        };
        let data = Path::new(&data);
        let root = Path::new("workspace");
        for window in ["one", "two"] {
            save_window(data, root, "", window, six(window)).unwrap();
        }
        let target = window_file(data, root, "");
        let mut staged = tempfile::NamedTempFile::new_in(target.parent().unwrap()).unwrap();
        staged.write_all(b"{\"windows\":").unwrap();
        staged.as_file().sync_all().unwrap();
        // Exit before the atomic replacement, bypassing Drop.
        std::process::exit(37);
    }

    #[test]
    fn both_windows_survive_interruption_before_atomic_replace() {
        let data = tempfile::tempdir().unwrap();
        let status = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "conversation_checkpoint::tests::checkpoint_writer_child",
            ])
            .env("VSLIGHT_TEST_CHECKPOINT_WRITER", data.path())
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(37));
        let root = Path::new("workspace");
        for window in ["one", "two"] {
            assert_eq!(
                load_window(data.path(), root, "", window, false, None, None).unwrap(),
                Some(six(window))
            );
        }
    }
}
