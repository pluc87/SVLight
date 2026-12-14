use std::collections::{BTreeMap, BTreeSet};

#[path = "update_maintenance.rs"]
pub mod maintenance;
#[path = "update_recovery.rs"]
pub mod recovery;

pub type WindowId = u64;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct OperationId {
    pub epoch: u64,
    pub sequence: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Candidate {
    pub version: String,
    pub notes: String,
    // Opaque identity issued only after the backend has verified the package.
    pub package_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Deferral {
    Later,
    Busy,
    SaveRefused,
    WindowLost,
    Timeout,
}

#[derive(Default, Debug, PartialEq, Eq)]
pub enum State {
    #[default]
    Idle,
    Checking,
    Current,
    Unavailable,
    Available,
    Scheduled,
    Deferred(Deferral),
    Saving,
    Closing,
    Installing,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Operation {
    pub id: OperationId,
    pub candidate: Candidate,
}

#[derive(Debug, PartialEq, Eq)]
pub struct SaveRequest {
    pub operation: OperationId,
    pub windows: Vec<WindowId>,
}

#[derive(Default)]
struct Window {
    observed_idle: bool,
    activities: BTreeSet<u64>,
}

struct Reservation {
    operation: Operation,
    waiting_for_save: BTreeSet<WindowId>,
}

// All events and work admission must use the same authoritative lock. The
// caller performs I/O after releasing it and returns results with their IDs.
pub struct Coordinator {
    epoch: u64,
    serial: u64,
    state: State,
    candidate: Option<Candidate>,
    later_version: Option<String>,
    check: Option<u64>,
    windows: BTreeMap<WindowId, Window>,
    reservation: Option<Reservation>,
}

impl Coordinator {
    // The supervisor supplies an epoch unique across its restarts.
    pub fn new(epoch: u64) -> Self {
        Self {
            epoch,
            serial: 0,
            state: State::Idle,
            candidate: None,
            later_version: None,
            check: None,
            windows: BTreeMap::new(),
            reservation: None,
        }
    }

    fn next_id(&mut self) -> u64 {
        self.serial += 1;
        self.serial
    }

    fn reserved(&self) -> bool {
        self.reservation.is_some()
    }

    pub fn status(&self) -> (&State, Option<&Candidate>) {
        (&self.state, self.candidate.as_ref())
    }

    pub fn restore_later(&mut self, version: String) {
        if self.state == State::Idle {
            self.later_version = Some(version);
        }
    }

    pub fn manual_check(&mut self) -> bool {
        if self.reserved() || self.check.is_some() {
            return false;
        }
        self.later_version = None;
        if self.candidate.is_some() && self.state == State::Deferred(Deferral::Later) {
            self.state = State::Available;
        }
        true
    }

    pub fn begin_check(&mut self) -> Option<u64> {
        if self.check.is_some() || self.reserved() || self.state == State::Scheduled {
            return None;
        }
        let id = self.next_id();
        self.check = Some(id);
        if self.candidate.is_none() {
            self.state = State::Checking;
        }
        Some(id)
    }

    // A check may finish after a user action. A retry or network error
    // must not erase a verified candidate already scheduled for shutdown.
    pub fn checked(&mut self, id: u64, result: Result<Option<Candidate>, ()>) -> bool {
        if self.check != Some(id) {
            return false;
        }
        self.check = None;
        if self.reserved() || self.state == State::Scheduled {
            return false;
        }
        match result {
            Ok(Some(candidate)) => {
                if self.candidate.as_ref() != Some(&candidate) {
                    self.state = if self.later_version.as_ref() == Some(&candidate.version) {
                        State::Deferred(Deferral::Later)
                    } else {
                        State::Available
                    };
                    self.candidate = Some(candidate);
                }
            }
            Ok(None) => {
                self.candidate = None;
                self.state = State::Current;
            }
            Err(()) if self.candidate.is_none() => self.state = State::Unavailable,
            Err(()) => {}
        }
        true
    }

    // Both actions compare the identity rendered in the notification.
    pub fn schedule(&mut self, package_id: &str) -> bool {
        if self.reserved() || !self.matches_candidate(package_id) {
            return false;
        }
        self.later_version = None;
        self.state = State::Scheduled;
        true
    }

    pub fn later(&mut self, package_id: &str) -> Option<&str> {
        if self.reserved() || !self.matches_candidate(package_id) {
            return None;
        }
        self.state = State::Deferred(Deferral::Later);
        self.later_version = self.candidate.as_ref().map(|offer| offer.version.clone());
        self.later_version.as_deref()
    }

    fn matches_candidate(&self, package_id: &str) -> bool {
        self.candidate
            .as_ref()
            .is_some_and(|candidate| candidate.package_id == package_id)
    }

    pub fn register_window(&mut self) -> Option<WindowId> {
        if self.reserved() {
            return None;
        }
        let id = self.next_id();
        self.windows.insert(id, Window::default());
        Some(id)
    }

    // Use false also when the backend cannot establish inactivity.
    pub fn observe_idle(&mut self, window: WindowId, idle: bool) {
        if let Some(window) = self.windows.get_mut(&window) {
            window.observed_idle = idle;
            if !idle && matches!(self.state, State::Saving | State::Closing) {
                self.postpone(Deferral::Busy);
            }
        }
    }

    // Acquire before launching work, and keep the ticket until the work ends.
    pub fn start_activity(&mut self, window: WindowId) -> Option<u64> {
        if self.reserved() || !self.windows.contains_key(&window) {
            return None;
        }
        let ticket = self.next_id();
        self.windows.get_mut(&window)?.activities.insert(ticket);
        Some(ticket)
    }

    pub fn finish_activity(&mut self, window: WindowId, ticket: u64) -> bool {
        self.windows
            .get_mut(&window)
            .is_some_and(|window| window.activities.remove(&ticket))
    }

    pub fn begin_shutdown(&mut self) -> Option<SaveRequest> {
        if self.state != State::Scheduled {
            return None;
        }
        // Inspect every window while holding the same lock as start_activity.
        if self
            .windows
            .values()
            .any(|window| !window.observed_idle || !window.activities.is_empty())
        {
            self.postpone(Deferral::Busy);
            return None;
        }
        let candidate = self.candidate.clone()?;
        let operation = OperationId {
            epoch: self.epoch,
            sequence: self.next_id(),
        };
        let windows: Vec<_> = self.windows.keys().copied().collect();
        self.reservation = Some(Reservation {
            operation: Operation {
                id: operation,
                candidate,
            },
            waiting_for_save: windows.iter().copied().collect(),
        });
        self.state = State::Saving;
        Some(SaveRequest { operation, windows })
    }

    pub fn saved(&mut self, id: OperationId, window: WindowId, accepted: bool) -> bool {
        if self.state != State::Saving {
            return false;
        }
        let Some(reservation) = self.reservation.as_mut() else {
            return false;
        };
        if reservation.operation.id != id || !reservation.waiting_for_save.remove(&window) {
            return false;
        }
        if !accepted {
            self.postpone(Deferral::SaveRefused);
        }
        true
    }

    pub fn close_saved_windows(&mut self, id: OperationId) -> bool {
        if self.state != State::Saving
            || !self.reservation.as_ref().is_some_and(|reservation| {
                reservation.operation.id == id && reservation.waiting_for_save.is_empty()
            })
        {
            return false;
        }
        self.state = State::Closing;
        true
    }

    pub fn window_closed(&mut self, window: WindowId, graceful_operation: Option<OperationId>) {
        let Some(window) = self.windows.remove(&window) else {
            return;
        };
        if self.state == State::Scheduled
            && (!window.observed_idle || !window.activities.is_empty())
        {
            self.postpone(Deferral::WindowLost);
        }
        if matches!(self.state, State::Saving | State::Closing)
            && !(self.state == State::Closing && self.operation_id() == graceful_operation)
        {
            self.postpone(Deferral::WindowLost);
        }
    }

    pub fn timeout(&mut self, id: OperationId) -> bool {
        if self.operation_id() != Some(id) || !matches!(self.state, State::Saving | State::Closing)
        {
            return false;
        }
        self.postpone(Deferral::Timeout);
        true
    }

    pub fn take_installation(&mut self, id: OperationId) -> Option<Operation> {
        if self.state != State::Closing
            || !self.windows.is_empty()
            || self.operation_id() != Some(id)
        {
            return None;
        }
        self.state = State::Installing;
        self.reservation
            .as_ref()
            .map(|reserved| reserved.operation.clone())
    }

    // Apply only after the maintainer confirms Healthy, Restored, or that
    // replacement never started (for example, because backup failed).
    pub fn maintenance_finished(&mut self, id: OperationId) -> bool {
        if self.state != State::Installing || self.operation_id() != Some(id) {
            return false;
        }
        self.reservation = None;
        self.candidate = None;
        self.state = State::Idle;
        true
    }

    fn operation_id(&self) -> Option<OperationId> {
        self.reservation
            .as_ref()
            .map(|reserved| reserved.operation.id)
    }

    fn postpone(&mut self, reason: Deferral) {
        self.reservation = None;
        self.state = State::Deferred(reason);
    }
}

#[cfg(test)]
#[path = "update_coordinator_tests.rs"]
mod tests;
