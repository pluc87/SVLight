use super::OperationId;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Replacement {
    pub operation: OperationId,
    pub package_id: String,
    pub new_version: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Phase {
    Replacing,
    AwaitingLaunch,
    Starting,
    Healthy,
    Restoring,
    Restored,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Journal {
    pub replacement: Replacement,
    pub backup_id: String,
    pub phase: Phase,
}

pub trait Maintenance {
    type Error;

    fn read_journal(&mut self) -> Result<Option<Journal>, Self::Error>;
    // Atomically and durably replace the journal for the installation.
    // A Restored write also records suppression of that version across updates.
    fn write_journal(&mut self, journal: &Journal) -> Result<(), Self::Error>;
    fn version_suppressed(&mut self, version: &str) -> Result<bool, Self::Error>;
    // Verify the previous package and capture the application state. The
    // adapter must hold the installation fence and wait for all writers.
    fn backup(&mut self, replacement: &Replacement) -> Result<String, Self::Error>;
    fn install(&mut self, replacement: &Replacement) -> Result<(), Self::Error>;
    // Preserve post-migration data and restore application + compatible state.
    // This must be idempotent by operation ID, including after a partial restore.
    fn restore(&mut self, journal: &Journal) -> Result<(), Self::Error>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error<E> {
    Io(E),
    PendingRecovery,
    SuppressedVersion,
    AlreadyApplied,
}

pub struct Recovery<M>(pub M);

impl<M: Maintenance> Recovery<M> {
    pub fn replace(&mut self, replacement: Replacement) -> Result<(), Error<M::Error>> {
        if let Some(previous) = self.0.read_journal().map_err(Error::Io)? {
            match previous.phase {
                Phase::Healthy if previous.replacement.operation == replacement.operation => {
                    return Err(Error::AlreadyApplied);
                }
                Phase::Healthy | Phase::Restored => {}
                _ => return Err(Error::PendingRecovery),
            }
        }
        if self
            .0
            .version_suppressed(&replacement.new_version)
            .map_err(Error::Io)?
        {
            return Err(Error::SuppressedVersion);
        }
        let backup_id = self.0.backup(&replacement).map_err(Error::Io)?;
        let journal = Journal {
            replacement,
            backup_id,
            phase: Phase::Replacing,
        };
        // A crash after this write leaves a record of what must be restored.
        self.0.write_journal(&journal).map_err(Error::Io)?;
        if let Err(failure) = self.0.install(&journal.replacement) {
            self.restore(journal).map_err(Error::Io)?;
            return Err(Error::Io(failure));
        }
        self.write_phase(journal, Phase::AwaitingLaunch)
            .map_err(Error::Io)
    }

    // Call before starting the process. A failure to persist prevents launch.
    pub fn begin_launch(&mut self, operation: OperationId) -> Result<bool, M::Error> {
        let Some(journal) = self.0.read_journal()? else {
            return Ok(false);
        };
        if journal.phase != Phase::AwaitingLaunch || journal.replacement.operation != operation {
            return Ok(false);
        }
        self.write_phase(journal, Phase::Starting)?;
        Ok(true)
    }

    pub fn healthy(&mut self, operation: OperationId, version: &str) -> Result<bool, M::Error> {
        let Some(journal) = self.0.read_journal()? else {
            return Ok(false);
        };
        if journal.phase != Phase::Starting
            || journal.replacement.operation != operation
            || journal.replacement.new_version != version
        {
            return Ok(false);
        }
        self.write_phase(journal, Phase::Healthy)?;
        Ok(true)
    }

    // Invoke after confirming the updater or first launch has stopped or the
    // maintenance fence has been recovered. Do not infer this from a timer.
    pub fn recover_interrupted(&mut self) -> Result<bool, M::Error> {
        let Some(journal) = self.0.read_journal()? else {
            return Ok(false);
        };
        if !matches!(
            journal.phase,
            Phase::Replacing | Phase::Starting | Phase::Restoring
        ) {
            return Ok(false);
        }
        self.restore(journal)?;
        Ok(true)
    }

    fn restore(&mut self, mut journal: Journal) -> Result<(), M::Error> {
        journal.phase = Phase::Restoring;
        self.0.write_journal(&journal)?;
        self.0.restore(&journal)?;
        self.write_phase(journal, Phase::Restored)
    }

    fn write_phase(&mut self, mut journal: Journal, phase: Phase) -> Result<(), M::Error> {
        journal.phase = phase;
        self.0.write_journal(&journal)
    }
}

#[cfg(test)]
#[path = "update_recovery_tests.rs"]
mod tests;
