use super::super::recovery::{Maintenance, Recovery};
use super::*;
use std::{
    env,
    process::{Command, Stdio},
};

const PROFILE_NAMES: [&str; 2] = ["profil été", "second profil"];
const PROFILE_BYTES: [&[u8]; 2] = [b"profile A\x00draft", b"profile B\xffthread"];
const FIXTURE_ENV: &str = "SVLIGHT_UPDATE_TEST_FIXTURE";

fn replacement() -> Replacement {
    Replacement {
        operation: OperationId {
            epoch: 17,
            sequence: 4,
        },
        package_id: "fixture-package".into(),
        new_version: "0.5.0".into(),
    }
}

fn sandbox() -> tempfile::TempDir {
    let temp = tempfile::Builder::new()
        .prefix("svlight-update-épreuve ")
        .tempdir()
        .unwrap();
    fs::write(temp.path().join("fixture-only"), b"svlight-update-test").unwrap();
    temp
}

struct TestChild(Child);

impl Drop for TestChild {
    fn drop(&mut self) {
        if self.0.try_wait().ok().flatten().is_none() {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

fn spawn(executable: &Path, root: &Path, role: &str) -> TestChild {
    let mut command = Command::new(executable);
    let (_, module) = module_path!().split_once("::").unwrap();
    command
        .args([
            "--exact",
            &format!("{module}::fixture_child"),
            "--nocapture",
        ])
        .env(FIXTURE_ENV, root)
        .env("SVLIGHT_UPDATE_TEST_ROLE", role)
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    windows::hide_fixture(&mut command);
    TestChild(command.spawn().unwrap())
}

fn wait_marker(child: &mut TestChild, marker: &Path) {
    let start = Instant::now();
    while !marker.is_file() {
        assert!(
            child.0.try_wait().unwrap().is_none(),
            "fixture stopped before {marker:?}"
        );
        assert!(
            start.elapsed() < Duration::from_secs(15),
            "missing {marker:?}"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

fn hold() -> ! {
    loop {
        thread::sleep(Duration::from_secs(1));
    }
}

#[test]
fn fixture_child() {
    let Some(root) = env::var_os(FIXTURE_ENV).map(PathBuf::from) else {
        return;
    };
    assert_eq!(
        fs::read(root.join("fixture-only")).unwrap(),
        b"svlight-update-test"
    );
    let role = env::var("SVLIGHT_UPDATE_TEST_ROLE").unwrap();
    match role.as_str() {
        "first" | "second" => {
            let _instance = InstanceLease::try_acquire(&root).unwrap();
            fs::write(root.join(role), b"ready").unwrap();
            hold();
        }
        "contender" => {
            assert!(matches!(
                InstanceLease::try_acquire(&root),
                Err(TryLockError::WouldBlock)
            ));
            assert!(matches!(
                MaintenanceLease::try_acquire(&root),
                Err(TryLockError::WouldBlock)
            ));
            fs::write(root.join("contender-rejected"), b"ready").unwrap();
        }
        "interrupt-replacement" => {
            let mut recovery = Recovery(FixtureAdapter::open(&root, true));
            let _ = recovery.replace(replacement());
            panic!("replacement was expected to pause before copying the new executable");
        }
        "failed-launch" => {
            fs::write(
                root.join("profiles").join(PROFILE_NAMES[0]),
                b"migration interrupted",
            )
            .unwrap();
            std::process::exit(23);
        }
        "healthy-launch" => {
            fs::write(root.join("probe-ready"), b"ready").unwrap();
            hold();
        }
        "previous-version" => fs::write(root.join("previous-ready"), b"ready").unwrap(),
        _ => panic!("unexpected fixture role"),
    }
}

#[test]
fn two_instances_block_exclusive_maintenance_until_both_exit() {
    let temp = sandbox();
    let executable = env::current_exe().unwrap();
    let mut first = spawn(&executable, temp.path(), "first");
    let mut second = spawn(&executable, temp.path(), "second");
    wait_marker(&mut first, &temp.path().join("first"));
    wait_marker(&mut second, &temp.path().join("second"));
    assert!(matches!(
        MaintenanceLease::try_acquire(temp.path()),
        Err(TryLockError::WouldBlock)
    ));
    first.0.kill().unwrap();
    first.0.wait().unwrap();
    assert!(matches!(
        MaintenanceLease::try_acquire(temp.path()),
        Err(TryLockError::WouldBlock)
    ));
    second.0.kill().unwrap();
    second.0.wait().unwrap();
    let maintenance = MaintenanceLease::try_acquire(temp.path()).unwrap();
    assert!(
        spawn(&executable, temp.path(), "contender")
            .0
            .wait()
            .unwrap()
            .success()
    );
    assert!(temp.path().join("contender-rejected").is_file());
    drop(maintenance);
    assert!(InstanceLease::try_acquire(temp.path()).is_ok());
}

struct FixtureAdapter {
    root: PathBuf,
    lease: MaintenanceLease,
    pause: bool,
}

impl FixtureAdapter {
    fn open(root: &Path, pause: bool) -> Self {
        Self {
            root: root.into(),
            lease: MaintenanceLease::try_acquire(root).unwrap(),
            pause,
        }
    }
}

impl Maintenance for FixtureAdapter {
    type Error = io::Error;

    fn read_journal(&mut self) -> io::Result<Option<Journal>> {
        self.lease.read_journal()
    }
    fn write_journal(&mut self, journal: &Journal) -> io::Result<()> {
        self.lease.write_journal(journal)
    }
    fn version_suppressed(&mut self, version: &str) -> io::Result<bool> {
        self.lease.version_suppressed(version)
    }

    fn backup(&mut self, _: &Replacement) -> io::Result<String> {
        let backup = self.root.join("backup");
        fs::create_dir(&backup)?;
        fs::copy(self.root.join("installed.exe"), backup.join("previous.exe"))?;
        for name in PROFILE_NAMES {
            fs::copy(self.root.join("profiles").join(name), backup.join(name))?;
        }
        Ok("backup".into())
    }

    fn install(&mut self, _: &Replacement) -> io::Result<()> {
        let installed = self.root.join("installed.exe");
        fs::remove_file(&installed)?;
        if self.pause {
            fs::write(self.root.join("replacement-paused"), b"ready")?;
            hold();
        }
        fs::copy(self.root.join("candidate.exe"), installed)?;
        Ok(())
    }

    fn restore(&mut self, journal: &Journal) -> io::Result<()> {
        assert_eq!(journal.backup_id, "backup");
        let backup = self.root.join("backup");
        let failed = self.root.join("failed-profiles");
        fs::create_dir_all(&failed)?;
        for name in PROFILE_NAMES {
            let profile = self.root.join("profiles").join(name);
            if !failed.join(name).exists() {
                fs::copy(&profile, failed.join(name))?;
            }
            fs::copy(backup.join(name), profile)?;
        }
        fs::copy(backup.join("previous.exe"), self.root.join("installed.exe"))?;
        Ok(())
    }
}

fn fixtures(root: &Path) {
    let executable = env::current_exe().unwrap();
    for (name, marker) in [
        ("installed.exe", b"previous!" as &[u8]),
        ("candidate.exe", b"candidate"),
    ] {
        let destination = root.join(name);
        fs::copy(&executable, &destination).unwrap();
        // Distinct PE overlays distinguish the executable bytes without a compiler per fixture.
        OpenOptions::new()
            .append(true)
            .open(destination)
            .unwrap()
            .write_all(marker)
            .unwrap();
    }
    let profiles = root.join("profiles");
    fs::create_dir(&profiles).unwrap();
    for (name, contents) in PROFILE_NAMES.into_iter().zip(PROFILE_BYTES) {
        fs::write(profiles.join(name), contents).unwrap();
    }
}

fn assert_restored(root: &Path, original: &[u8]) {
    assert_eq!(fs::read(root.join("installed.exe")).unwrap(), original);
    for (name, contents) in PROFILE_NAMES.into_iter().zip(PROFILE_BYTES) {
        assert_eq!(
            fs::read(root.join("profiles").join(name)).unwrap(),
            contents
        );
    }
    assert!(
        spawn(&root.join("installed.exe"), root, "previous-version")
            .0
            .wait()
            .unwrap()
            .success()
    );
    assert!(root.join("previous-ready").is_file());
}

#[test]
fn abrupt_exit_during_replacement_recovers_the_previous_executable_and_profiles() {
    let temp = sandbox();
    let root = temp.path();
    fixtures(root);
    let original = fs::read(root.join("installed.exe")).unwrap();
    let mut child = spawn(&env::current_exe().unwrap(), root, "interrupt-replacement");
    wait_marker(&mut child, &root.join("replacement-paused"));
    assert!(!root.join("installed.exe").exists());
    assert!(matches!(
        MaintenanceLease::try_acquire(root),
        Err(TryLockError::WouldBlock)
    ));
    child.0.kill().unwrap();
    child.0.wait().unwrap();
    let mut recovery = Recovery(FixtureAdapter::open(root, false));
    assert_eq!(
        recovery.0.read_journal().unwrap().unwrap().phase,
        Phase::Replacing
    );
    assert!(recovery.recover_interrupted().unwrap());
    assert!(!recovery.recover_interrupted().unwrap());
    assert_restored(root, &original);
    drop(recovery);
    assert!(
        MaintenanceLease::try_acquire(root)
            .unwrap()
            .version_suppressed("0.5.0")
            .unwrap()
    );
}

#[test]
fn failed_first_launch_restores_profiles_and_retains_failed_migration_bytes() {
    let temp = sandbox();
    let root = temp.path();
    fixtures(root);
    let original = fs::read(root.join("installed.exe")).unwrap();
    let mut recovery = Recovery(FixtureAdapter::open(root, false));
    let replacement = replacement();
    recovery.replace(replacement.clone()).unwrap();
    assert_eq!(
        fs::read(root.join("installed.exe")).unwrap(),
        fs::read(root.join("candidate.exe")).unwrap()
    );
    assert!(recovery.begin_launch(replacement.operation).unwrap());
    let mut launch = spawn(&root.join("installed.exe"), root, "failed-launch");
    let outcome =
        observe_first_launch(&mut launch.0, &replacement, Duration::from_secs(10), || {
            Ok(None)
        })
        .unwrap();
    assert!(matches!(outcome, FirstLaunch::Exited(status) if status.code() == Some(23)));
    assert!(recovery.recover_interrupted().unwrap());
    assert_restored(root, &original);
    assert_eq!(
        fs::read(root.join("failed-profiles").join(PROFILE_NAMES[0])).unwrap(),
        b"migration interrupted"
    );
}

#[test]
fn startup_needs_matching_health_ack_and_a_live_process() {
    let temp = sandbox();
    let replacement = replacement();
    let mut launch = spawn(&env::current_exe().unwrap(), temp.path(), "healthy-launch");
    wait_marker(&mut launch, &temp.path().join("probe-ready"));
    let wrong = || {
        Ok(Some(HealthAck {
            operation: OperationId {
                epoch: 999,
                ..replacement.operation
            },
            version: replacement.new_version.clone(),
        }))
    };
    assert_eq!(
        observe_first_launch(
            &mut launch.0,
            &replacement,
            Duration::from_millis(60),
            wrong
        )
        .unwrap(),
        FirstLaunch::TimedOut
    );
    let correct = || {
        Ok(Some(HealthAck {
            operation: replacement.operation,
            version: replacement.new_version.clone(),
        }))
    };
    assert_eq!(
        observe_first_launch(&mut launch.0, &replacement, Duration::from_secs(1), correct).unwrap(),
        FirstLaunch::Healthy
    );
    drop(launch);
    let mut exited = spawn(
        &env::current_exe().unwrap(),
        temp.path(),
        "previous-version",
    );
    assert!(matches!(
        observe_first_launch(&mut exited.0, &replacement, Duration::from_secs(5), || Ok(None))
            .unwrap(),
        FirstLaunch::Exited(status) if status.success()
    ));
}

#[test]
fn journal_ignores_staged_data_and_fails_closed_on_corruption() {
    let temp = sandbox();
    let mut lease = MaintenanceLease::try_acquire(temp.path()).unwrap();
    let mut journal = Journal {
        replacement: replacement(),
        backup_id: "backup".into(),
        phase: Phase::Replacing,
    };
    lease.write_journal(&journal).unwrap();
    let mut staged = tempfile::NamedTempFile::new_in(temp.path()).unwrap();
    staged.write_all(b"partial").unwrap();
    staged.as_file().sync_all().unwrap();
    assert_eq!(lease.read_journal().unwrap(), Some(journal.clone()));
    journal.phase = Phase::Restored;
    lease.write_journal(&journal).unwrap();
    drop(lease);
    let mut reopened = MaintenanceLease::try_acquire(temp.path()).unwrap();
    assert_eq!(reopened.read_journal().unwrap(), Some(journal.clone()));
    assert!(reopened.version_suppressed("0.5.0").unwrap());
    fs::write(temp.path().join(JOURNAL_NAME), b"{").unwrap();
    assert_eq!(
        reopened.write_journal(&journal).unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
    assert_eq!(fs::read(temp.path().join(JOURNAL_NAME)).unwrap(), b"{");
}

#[cfg(windows)]
#[test]
fn blocked_atomic_replacement_keeps_the_previous_journal_byte_for_byte() {
    let temp = sandbox();
    let mut lease = MaintenanceLease::try_acquire(temp.path()).unwrap();
    let mut journal = Journal {
        replacement: replacement(),
        backup_id: "backup".into(),
        phase: Phase::Replacing,
    };
    lease.write_journal(&journal).unwrap();
    let path = temp.path().join(JOURNAL_NAME);
    let original = fs::read(&path).unwrap();
    let mut options = OpenOptions::new();
    options.read(true);
    windows::protect_lock_path(&mut options);
    let blocking = options.open(&path).unwrap();
    journal.phase = Phase::Restored;
    assert!(lease.write_journal(&journal).is_err());
    assert_eq!(fs::read(&path).unwrap(), original);
    assert!(!lease.version_suppressed("0.5.0").unwrap());
    drop(blocking);
    lease.write_journal(&journal).unwrap();
    assert_eq!(lease.read_journal().unwrap(), Some(journal));
    assert!(lease.version_suppressed("0.5.0").unwrap());
}
