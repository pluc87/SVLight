use super::*;
use crate::{
    platform,
    process_job::ProcessJob,
    update_coordinator::{
        maintenance::{
            FirstLaunch, HealthAck, InstanceLease, MaintenanceLease, observe_first_launch,
        },
        recovery::{Journal, Maintenance, Phase, Recovery},
    },
};
use std::{
    env,
    fs::File,
    path::Path,
    process::Stdio,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const KEY: &str = include_str!("update-public-key.txt");
const BASE: &str = match option_env!("SVLIGHT_UPDATE_BASE_URL") {
    Some(v) => v,
    None => "https://github.com/pluc87/SVLight/releases/latest/download",
};
const VERSION: &str = env!("CARGO_PKG_VERSION");
const CHANNEL: &str = "SVLIGHT_UPDATE_SESSION";
const PROBE: &str = "SVLIGHT_UPDATE_PROBE";

fn configured() -> bool {
    KEY.trim().len() == 512
        && BASE.starts_with("https://")
        && BASE.len() > 8
        && !BASE.contains(['?', '#', '@', '\\'])
}

fn version(raw: &str) -> io::Result<[u16; 3]> {
    let bad = || io::Error::other("Version incompatible.");
    let mut parts = raw.split('.');
    let mut next = || {
        let v = parts.next().ok_or_else(bad)?;
        let n = v.parse::<u16>().map_err(|_| bad())?;
        if n.to_string() != v {
            return Err(bad());
        }
        Ok(n)
    };
    let result = [next()?, next()?, next()?];
    if parts.next().is_some() {
        return Err(bad());
    }
    Ok(result)
}

fn package(file: &Path, later: Option<&str>) -> io::Result<Option<Candidate>> {
    let mut child = crate::command(platform::system_shell().map_err(io::Error::other)?)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            include_str!("update-package.ps1"),
        ])
        .current_dir(file.parent().unwrap())
        .env("SVU_MODE", if later.is_some() { "check" } else { "verify" })
        .env("SVU_FILE", file)
        .env("SVU_KEY", KEY.trim())
        .env("SVU_BASE", BASE)
        .env("SVU_CURRENT", VERSION)
        .env("SVU_LATER", later.unwrap_or_default())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let job = ProcessJob::for_child(&mut child)?;
    let start = Instant::now();
    while child.try_wait()?.is_none() {
        if start.elapsed() > Duration::from_secs(60) {
            job.stop();
            child.wait()?;
            return Err(io::Error::from(io::ErrorKind::TimedOut));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let out = child.wait_with_output()?;
    if !out.status.success() {
        return Err(io::Error::other("Paquet SVLight refusé."));
    }
    let line = String::from_utf8_lossy(&out.stdout);
    if line.trim().is_empty() && later.is_some() {
        return Ok(None);
    }
    let (release, hash) = line
        .trim()
        .split_once(' ')
        .ok_or_else(|| io::Error::other("Paquet absent."))?;
    if hash.len() != 64
        || !hash.bytes().all(|v| v.is_ascii_hexdigit())
        || (later.is_some() && version(release)? <= version(VERSION)?)
    {
        return Err(io::Error::other("Paquet invalide."));
    }
    version(release)?;
    Ok(Some(Candidate {
        version: release.into(),
        package_id: hash.into(),
        notes: String::new(),
    }))
}

impl Updates {
    pub(super) fn check(&self, manual: bool) -> io::Result<Option<Candidate>> {
        let later = if manual {
            String::new()
        } else {
            fs::read_to_string(self.directory.join("later")).unwrap_or_default()
        };
        let temp = tempfile::tempdir_in(&self.handoff)?;
        let download = temp.path().join("download.exe");
        let offer = package(&download, Some(&later))?;
        if offer.is_some() {
            fs::rename(download, self.handoff.join("candidate.exe"))?;
        }
        Ok(offer)
    }
}

fn verified(path: &Path) -> io::Result<Candidate> {
    package(path, None)?.ok_or_else(|| io::Error::other("Signature manquante."))
}

struct Installer {
    lease: MaintenanceLease,
    binary: PathBuf,
    backup: PathBuf,
    candidate: PathBuf,
}

// Replace only the executable. The passive startup probe uses a disposable
// data directory, so no profile migration precedes the health acknowledgement.
fn replace(source: &Path, target: &Path, expected: &str) -> io::Result<()> {
    let mut tmp = tempfile::Builder::new()
        .suffix(".exe")
        .tempfile_in(target.parent().unwrap())?;
    io::copy(&mut File::open(source)?, tmp.as_file_mut())?;
    tmp.as_file().sync_all()?;
    let tmp = tmp.into_temp_path();
    if verified(&tmp)?.package_id != expected {
        return Err(io::Error::other("Paquet différent."));
    }
    tmp.persist(target).map_err(|e| e.error)?;
    Ok(())
}

impl Maintenance for Installer {
    type Error = io::Error;
    fn read_journal(&mut self) -> io::Result<Option<Journal>> {
        self.lease.read_journal()
    }
    fn write_journal(&mut self, j: &Journal) -> io::Result<()> {
        self.lease.write_journal(j)
    }
    fn version_suppressed(&mut self, v: &str) -> io::Result<bool> {
        self.lease.version_suppressed(v)
    }
    fn backup(&mut self, r: &Replacement) -> io::Result<String> {
        let old = verified(&self.binary)?;
        let new = verified(&self.candidate)?;
        if new.package_id != r.package_id
            || new.version != r.new_version
            || version(&new.version)? <= version(&old.version)?
        {
            return Err(io::Error::other("Version refusée."));
        }
        replace(&self.binary, &self.backup, &old.package_id)?;
        Ok(old.package_id)
    }
    fn install(&mut self, r: &Replacement) -> io::Result<()> {
        replace(&self.candidate, &self.binary, &r.package_id)
    }
    fn restore(&mut self, j: &Journal) -> io::Result<()> {
        replace(&self.backup, &self.binary, &j.backup_id)
    }
}

fn probe(binary: &Path, dir: &Path, r: &Replacement) -> io::Result<bool> {
    let temp = tempfile::tempdir_in(dir)?;
    let mut child = crate::command(binary)
        .current_dir(dir)
        .env_remove(CHANNEL)
        .env(PROBE, "1")
        .env("VSLIGHT_DATA_DIR", temp.path())
        .stdin(Stdio::null())
        .spawn()?;
    let job = ProcessJob::for_child(&mut child)?;
    let result =
        observe_first_launch(
            &mut child,
            r,
            Duration::from_secs(45),
            || match fs::read_to_string(temp.path().join("probe-ok")) {
                Ok(v) => Ok(Some(HealthAck {
                    operation: r.operation,
                    version: v,
                })),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(e),
            },
        );
    job.stop();
    child.wait()?;
    Ok(result? == FirstLaunch::Healthy)
}

fn maintain(
    binary: &Path,
    dir: &Path,
    session: &Path,
    request: Option<Replacement>,
) -> io::Result<()> {
    let lease = match MaintenanceLease::try_acquire(dir) {
        Ok(v) => v,
        Err(fs::TryLockError::WouldBlock) => return Ok(()),
        Err(fs::TryLockError::Error(e)) => return Err(e),
    };
    let mut recovery = Recovery(Installer {
        lease,
        binary: binary.into(),
        backup: dir.join("previous.exe"),
        candidate: session.join("candidate.exe"),
    });
    recovery.recover_interrupted()?;
    if let Some(update) = request {
        recovery
            .replace(update)
            .map_err(|e| io::Error::other(format!("{e:?}")))?;
    }
    if let Some(j) = recovery.0.read_journal()?
        && j.phase == Phase::AwaitingLaunch
    {
        let r = j.replacement;
        if !recovery.begin_launch(r.operation)? {
            return Err(io::Error::other("Opération périmée."));
        }
        if probe(binary, dir, &r).unwrap_or(false) {
            if !recovery.healthy(r.operation, &r.new_version)? {
                return Err(io::Error::other("Version inattendue."));
            }
        } else {
            recovery.recover_interrupted()?;
            persist(&dir.join("later"), &r.new_version)?;
        }
    }
    Ok(())
}

// The fixed launcher waits outside the WebView process. It never replaces
// a live image and takes no installation path or package URL from IPC.
fn supervise(binary: &Path, dir: &Path) -> io::Result<i32> {
    let session = tempfile::Builder::new().prefix("launch-").tempdir_in(dir)?;
    maintain(binary, dir, session.path(), None)?;
    let lease = InstanceLease::try_acquire(dir).map_err(io::Error::other)?;
    let mut child = crate::command(binary)
        .args(env::args_os().skip(1))
        .env(CHANNEL, session.path())
        .env_remove(PROBE)
        .spawn()?;
    let job = ProcessJob::for_child(&mut child)?;
    let result = child.wait()?;
    drop(job);
    drop(lease);
    if result.success()
        && let Ok(data) = fs::read(session.path().join("ready.json"))
    {
        let request = serde_json::from_slice::<Replacement>(&data)?;
        if let Err(e) = maintain(binary, dir, session.path(), Some(request)) {
            let _ = persist(&dir.join("last-error"), &e.to_string());
        }
    }
    Ok(result.code().unwrap_or(1))
}

pub fn is_probe() -> bool {
    env::var_os(PROBE).is_some() && env::var_os("VSLIGHT_DATA_DIR").is_some()
}
pub fn acknowledge(data: &Path) -> io::Result<()> {
    use std::io::Write;
    File::create_new(data.join("probe-ok"))?.write_all(VERSION.as_bytes())
}

pub fn bootstrap() -> io::Result<Option<Updates>> {
    if !configured() || env::var_os("VSLIGHT_DATA_DIR").is_some() {
        return Ok(None);
    }
    let Some(local) = env::var_os("LOCALAPPDATA").map(PathBuf::from) else {
        return Ok(None);
    };
    let base = local.join("Programs/SVLight");
    let dir = local.join("com.vslight.desktop-maintenance");
    let exe = env::current_exe()?;
    let binary = base.join("svlight.exe");
    if exe == base.join("svlight-launcher.exe") {
        fs::create_dir_all(&dir)?;
        std::process::exit(supervise(&binary, &dir)?);
    }
    if exe != binary {
        return Ok(None);
    }
    let lease = InstanceLease::try_acquire(&dir).map_err(io::Error::other)?;
    let Some(handoff) = env::var_os(CHANNEL)
        .map(PathBuf::from)
        .filter(|p| p.parent() == Some(&dir) && p.is_dir())
    else {
        // A direct launch must also prevent replacement while in use.
        static DIRECT: std::sync::OnceLock<InstanceLease> = std::sync::OnceLock::new();
        let _ = DIRECT.set(lease);
        return Ok(None);
    };
    let mut session = Session::new(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos() as u64,
    );
    if let Ok(v) = fs::read_to_string(dir.join("later")) {
        session.coordinator.restore_later(v);
    }
    Ok(Some(Updates {
        session: Mutex::new(session),
        directory: dir,
        handoff,
        _lease: lease,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_stable_versions_are_ordered() {
        assert!(version("1.10.0").unwrap() > version("1.9.9").unwrap());
        for v in ["", "1.2", "1.2.3.4", "1.0.0-beta", "01.2.0", "../1.2.3"] {
            assert!(version(v).is_err());
        }
    }
}
