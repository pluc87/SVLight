use super::{
    OperationId,
    recovery::{Journal, Phase, Replacement},
};
use std::{
    collections::BTreeSet,
    fs::{self, File, OpenOptions, TryLockError},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ExitStatus},
    thread,
    time::{Duration, Instant},
};

#[cfg(windows)]
#[path = "update_maintenance_windows.rs"]
mod windows;

const LOCK_NAME: &str = "maintenance.lock";
const JOURNAL_NAME: &str = "journal.json";
const JOURNAL_LIMIT: usize = 256 * 1024;
const SCHEMA: u32 = 1;

// Keep this handle alive from before opening application data until all of
// that instance's writers and child processes have stopped.
pub struct InstanceLease {
    _file: File,
}

impl InstanceLease {
    pub fn try_acquire(directory: &Path) -> Result<Self, TryLockError> {
        let (_, file) = open_lock(directory).map_err(TryLockError::Error)?;
        file.try_lock_shared()?;
        Ok(Self { _file: file })
    }
}

// Only this lease can access the journal. Keep it throughout replacement,
// the passive startup probe and any subsequent recovery.
pub struct MaintenanceLease {
    directory: PathBuf,
    _file: File,
}

impl MaintenanceLease {
    pub fn try_acquire(directory: &Path) -> Result<Self, TryLockError> {
        let (directory, file) = open_lock(directory).map_err(TryLockError::Error)?;
        file.try_lock()?;
        Ok(Self {
            directory,
            _file: file,
        })
    }

    pub fn read_journal(&self) -> io::Result<Option<Journal>> {
        Ok(self.read_document()?.journal)
    }

    pub fn version_suppressed(&self, version: &str) -> io::Result<bool> {
        Ok(self.read_document()?.suppressed.contains(version))
    }

    pub fn write_journal(&mut self, journal: &Journal) -> io::Result<()> {
        let mut document = self.read_document()?;
        document.journal = Some(journal.clone());
        if journal.phase == Phase::Restored {
            document
                .suppressed
                .insert(journal.replacement.new_version.clone());
        }
        let encoded = serde_json::to_vec(&document).map_err(invalid_data)?;
        if encoded.len() > JOURNAL_LIMIT {
            return Err(invalid_data("Journal de maintenance trop volumineux."));
        }
        let mut staging = tempfile::NamedTempFile::new_in(&self.directory)?;
        staging.write_all(&encoded)?;
        staging.as_file().sync_all()?;
        let staging = staging.into_temp_path();
        let target = self.directory.join(JOURNAL_NAME);
        #[cfg(windows)]
        windows::replace_journal(&staging, &target)?;
        #[cfg(not(windows))]
        {
            fs::rename(&staging, &target)?;
            File::open(&self.directory)?.sync_all()?;
        }
        Ok(())
    }

    fn read_document(&self) -> io::Result<Document> {
        let file = match File::open(self.directory.join(JOURNAL_NAME)) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(Document {
                    schema: SCHEMA,
                    journal: None,
                    suppressed: BTreeSet::new(),
                });
            }
            Err(error) => return Err(error),
        };
        let mut bytes = Vec::new();
        file.take(JOURNAL_LIMIT as u64 + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() > JOURNAL_LIMIT {
            return Err(invalid_data("Journal de maintenance trop volumineux."));
        }
        let document: Document = serde_json::from_slice(&bytes).map_err(invalid_data)?;
        if document.schema != SCHEMA || document.journal.is_none() {
            return Err(invalid_data(
                "Journal de maintenance incompatible ou incomplet.",
            ));
        }
        Ok(document)
    }
}

fn open_lock(directory: &Path) -> io::Result<(PathBuf, File)> {
    // The caller supplies one private installation directory, separate from
    // the replaceable binary and the state snapshot. Never unlink the lock.
    fs::create_dir_all(directory)?;
    let directory = fs::canonicalize(directory)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(windows)]
    windows::protect_lock_path(&mut options);
    let file = options.open(directory.join(LOCK_NAME))?;
    Ok((directory, file))
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Document {
    schema: u32,
    journal: Option<Journal>,
    suppressed: BTreeSet<String>,
}

fn invalid_data(error: impl std::fmt::Display) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, error.to_string())
}

pub struct HealthAck {
    pub operation: OperationId,
    pub version: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum FirstLaunch {
    Healthy,
    Exited(ExitStatus),
    TimedOut,
}

// The receiver must poll an authenticated private channel without blocking.
// On timeout or I/O error, stop and reap the probe and its children before
// calling recover_interrupted. This observer never transfers app authority.
pub fn observe_first_launch(
    child: &mut Child,
    replacement: &Replacement,
    timeout: Duration,
    mut receive: impl FnMut() -> io::Result<Option<HealthAck>>,
) -> io::Result<FirstLaunch> {
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(FirstLaunch::Exited(status));
        }
        if start.elapsed() >= timeout {
            return Ok(FirstLaunch::TimedOut);
        }
        if receive()?.is_some_and(|ack| {
            ack.operation == replacement.operation && ack.version == replacement.new_version
        }) {
            return Ok(match child.try_wait()? {
                Some(status) => FirstLaunch::Exited(status),
                None => FirstLaunch::Healthy,
            });
        }
        thread::sleep(
            timeout
                .saturating_sub(start.elapsed())
                .min(Duration::from_millis(20)),
        );
    }
}

#[cfg(test)]
#[path = "update_maintenance_tests.rs"]
mod tests;
