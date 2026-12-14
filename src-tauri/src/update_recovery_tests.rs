use super::*;
use std::collections::BTreeSet;

const OPERATION: OperationId = OperationId {
    epoch: 1,
    sequence: 42,
};
const UNKNOWN: OperationId = OperationId {
    epoch: 2,
    ..OPERATION
};

#[derive(Default)]
struct SimulatedMaintenance {
    journal: Option<Journal>,
    suppressed: BTreeSet<String>,
    applied: bool,
    restored: usize,
    fail_write: Option<Phase>,
    fail_install: bool,
    fail_restore: bool,
}

impl Maintenance for SimulatedMaintenance {
    type Error = &'static str;

    fn read_journal(&mut self) -> Result<Option<Journal>, Self::Error> {
        Ok(self.journal.clone())
    }

    fn write_journal(&mut self, journal: &Journal) -> Result<(), Self::Error> {
        if self.fail_write == Some(journal.phase) {
            return Err("journal indisponible");
        }
        self.journal = Some(journal.clone());
        if journal.phase == Phase::Restored {
            self.suppressed
                .insert(journal.replacement.new_version.clone());
        }
        Ok(())
    }

    fn version_suppressed(&mut self, version: &str) -> Result<bool, Self::Error> {
        Ok(self.suppressed.contains(version))
    }

    fn backup(&mut self, _replacement: &Replacement) -> Result<String, Self::Error> {
        Ok("profiles-and-old-package".into())
    }

    fn install(&mut self, _replacement: &Replacement) -> Result<(), Self::Error> {
        assert_eq!(self.journal.as_ref().unwrap().phase, Phase::Replacing);
        self.applied = true;
        if self.fail_install {
            return Err("installation interrompue");
        }
        Ok(())
    }

    fn restore(&mut self, journal: &Journal) -> Result<(), Self::Error> {
        assert_eq!(journal.phase, Phase::Restoring);
        assert_eq!(journal.backup_id, "profiles-and-old-package");
        if self.fail_restore {
            return Err("état inaccessible");
        }
        self.applied = false;
        self.restored += 1;
        Ok(())
    }
}

fn candidate() -> Replacement {
    Replacement {
        operation: OPERATION,
        package_id: "verified-package".into(),
        new_version: "1.1.0".into(),
    }
}

#[test]
fn failed_first_launch_restores_and_suppresses_that_version() {
    let mut recovery = Recovery(SimulatedMaintenance::default());
    recovery.replace(candidate()).unwrap();
    assert!(recovery.begin_launch(OPERATION).unwrap());
    let mut restarted = Recovery(recovery.0);
    assert!(restarted.recover_interrupted().unwrap());
    assert_eq!(restarted.0.restored, 1);
    assert!(!restarted.0.applied);
    assert!(!restarted.recover_interrupted().unwrap());
    assert_eq!(
        restarted.replace(candidate()),
        Err(Error::SuppressedVersion)
    );
}

#[test]
fn healthy_launch_requires_the_recorded_operation_and_version() {
    let mut recovery = Recovery(SimulatedMaintenance::default());
    recovery.replace(candidate()).unwrap();
    assert!(!recovery.begin_launch(UNKNOWN).unwrap());
    assert!(recovery.begin_launch(OPERATION).unwrap());
    assert!(!recovery.begin_launch(OPERATION).unwrap());
    assert!(!recovery.healthy(UNKNOWN, "1.1.0").unwrap());
    assert!(!recovery.healthy(OPERATION, "1.0.0").unwrap());
    assert!(recovery.healthy(OPERATION, "1.1.0").unwrap());
    assert_eq!(recovery.replace(candidate()), Err(Error::AlreadyApplied));
    assert!(!recovery.recover_interrupted().unwrap());
    assert!(recovery.0.applied);
}

#[test]
fn write_ahead_failure_prevents_replacement_and_partial_install_is_recovered() {
    let mut recovery = Recovery(SimulatedMaintenance {
        fail_write: Some(Phase::Replacing),
        ..Default::default()
    });
    assert_eq!(
        recovery.replace(candidate()),
        Err(Error::Io("journal indisponible"))
    );
    assert!(!recovery.0.applied);
    recovery.0.fail_write = Some(Phase::AwaitingLaunch);
    assert_eq!(
        recovery.replace(candidate()),
        Err(Error::Io("journal indisponible"))
    );
    assert!(recovery.0.applied);
    assert_eq!(recovery.replace(candidate()), Err(Error::PendingRecovery));
    recovery.0.fail_write = None;
    assert!(recovery.recover_interrupted().unwrap());
    assert!(!recovery.0.applied);
}

#[test]
fn a_failed_restore_can_be_resumed_from_its_durable_record() {
    let mut recovery = Recovery(SimulatedMaintenance {
        fail_install: true,
        fail_restore: true,
        ..Default::default()
    });
    assert_eq!(
        recovery.replace(candidate()),
        Err(Error::Io("état inaccessible"))
    );
    assert_eq!(recovery.0.journal.as_ref().unwrap().phase, Phase::Restoring);
    recovery.0.fail_restore = false;
    assert!(recovery.recover_interrupted().unwrap());
    assert_eq!(recovery.0.journal.as_ref().unwrap().phase, Phase::Restored);
}
