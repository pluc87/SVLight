//! Updates never request a shutdown. Only the user's last, checkpointed close
//! can hand a verified package to the launcher. All other exits fail closed.
use crate::update_coordinator::{Candidate, Coordinator, State, WindowId, recovery::Replacement};
use serde_json::{Value, json};
use std::{collections::HashMap, fs, io, path::PathBuf, sync::Mutex};

#[cfg(windows)]
#[path = "app_updates_windows.rs"]
mod windows;
#[cfg(windows)]
pub use windows::{acknowledge, bootstrap, is_probe};

struct Session {
    coordinator: Coordinator,
    windows: HashMap<String, WindowId>,
    failed_close: bool,
    checked: bool,
    completed: Option<Replacement>,
}

pub struct Updates {
    session: Mutex<Session>,
    directory: PathBuf,
    handoff: PathBuf,
    #[cfg(windows)]
    _lease: crate::update_coordinator::maintenance::InstanceLease,
}

fn persist(path: &std::path::Path, value: &str) -> io::Result<()> {
    use std::io::Write;
    let mut temp = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    temp.write_all(value.as_bytes())?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    Ok(())
}

impl Session {
    fn new(epoch: u64) -> Self {
        Self {
            coordinator: Coordinator::new(epoch),
            windows: HashMap::new(),
            failed_close: false,
            checked: false,
            completed: None,
        }
    }
    fn register(&mut self, label: &str) -> bool {
        if self.completed.is_some() {
            return false;
        }
        let Some(id) = self.coordinator.register_window() else {
            return false;
        };
        self.windows.insert(label.to_owned(), id);
        true
    }
    // A window is removed only after its own save and process cleanup.
    // No installation is allowed if even one window disappeared unexpectedly.
    fn closed(&mut self, label: &str, saved: bool) {
        let Some(id) = self.windows.remove(label) else {
            return;
        };
        self.failed_close |= !saved;
        let c = &mut self.coordinator;
        c.observe_idle(id, saved);
        if self.failed_close || !self.windows.is_empty() || c.status().0 != &State::Scheduled {
            c.window_closed(id, None);
            return;
        }
        let Some(request) = c.begin_shutdown() else {
            c.window_closed(id, None);
            return;
        };
        let op = request.operation;
        if request.windows != [id] || !c.saved(op, id, true) || !c.close_saved_windows(op) {
            c.timeout(op);
            return;
        }
        c.window_closed(id, Some(op));
        self.completed = c.take_installation(op).map(|op| Replacement {
            operation: op.id,
            package_id: op.candidate.package_id,
            new_version: op.candidate.version,
        });
    }
    fn view(&self) -> Value {
        let (phase, candidate) = self.coordinator.status();
        let phase = match phase {
            State::Available => "available",
            State::Scheduled => "scheduled",
            _ => return Value::Null,
        };
        candidate.map_or(Value::Null, |v| {
            json!({"phase":phase,"candidate":{
                "version":v.version,"packageId":v.package_id,"notes":v.notes
            }})
        })
    }
}

pub struct Activity<'a>(&'a Updates, WindowId, u64);

impl Drop for Activity<'_> {
    fn drop(&mut self) {
        self.0
            .session
            .lock()
            .unwrap()
            .coordinator
            .finish_activity(self.1, self.2);
    }
}

impl Updates {
    pub fn activity(&self, label: &str, route: &str) -> Option<Activity<'_>> {
        if route == "window/close" {
            return None;
        }
        let mut s = self.session.lock().unwrap();
        let id = *s.windows.get(label)?;
        let ticket = s.coordinator.start_activity(id)?;
        Some(Activity(self, id, ticket))
    }
    pub fn cancel_close(&self, label: &str) {
        let mut s = self.session.lock().unwrap();
        s.failed_close = true;
        if let Some(r) = s.completed.take() {
            s.coordinator.maintenance_finished(r.operation);
        }
        s.register(label);
    }
    pub fn register(&self, label: &str) -> bool {
        self.session.lock().unwrap().register(label)
    }
    pub fn closed(&self, label: &str, saved: bool) {
        self.session.lock().unwrap().closed(label, saved);
    }
    pub fn request(&self, route: &str, body: &Value) -> crate::Result<Value> {
        if route == "updates/check" {
            let manual = body["manual"] == true;
            let check = {
                let mut s = self.session.lock().unwrap();
                if manual && !s.coordinator.manual_check() {
                    return Err("Vérification déjà en cours.".into());
                }
                if s.checked && (!manual || s.coordinator.status().1.is_some()) {
                    return Ok(s.view());
                }
                s.checked = true;
                s.coordinator.begin_check()
            };
            if let Some(check) = check {
                let offer = self.check(manual);
                let failed = offer.is_err();
                self.session
                    .lock()
                    .unwrap()
                    .coordinator
                    .checked(check, offer.map_err(|_| ()));
                if failed && manual {
                    return Err("Vérification de la mise à jour impossible.".into());
                }
            }
        }
        let mut s = self.session.lock().unwrap();
        if matches!(route, "updates/schedule" | "updates/later") {
            let package = crate::required(body, "packageId")?;
            if s.failed_close
                || !matches!(
                    s.coordinator.status().0,
                    State::Available | State::Scheduled
                )
            {
                return Err("Mise à jour reportée au prochain démarrage.".into());
            }
            let c = &mut s.coordinator;
            let Some(v) = c.status().1.filter(|v| v.package_id == package) else {
                return Err("Cette mise à jour n’est plus disponible.".into());
            };
            let later = route == "updates/later";
            persist(
                &self.directory.join("later"),
                if later { &v.version } else { "" },
            )
            .map_err(crate::detail)?;
            if later {
                c.later(package);
            } else {
                c.schedule(package);
            }
        }
        Ok(s.view())
    }
    // Called on normal Tauri Exit. A request file alone is insufficient:
    // the launcher also requires a successful exit and an exclusive lease.
    pub fn finish(&self) -> io::Result<()> {
        let mut s = self.session.lock().unwrap();
        if let Some(job) = s.completed.take() {
            persist(
                &self.handoff.join("ready.json"),
                &serde_json::to_string(&job)?,
            )?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn scheduled() -> Session {
        let mut session = Session::new(1);
        for id in ["a", "b"] {
            assert!(session.register(id));
        }
        let c = &mut session.coordinator;
        let check = c.begin_check().unwrap();
        c.checked(
            check,
            Ok(Some(Candidate {
                version: "1.2.3".into(),
                notes: String::new(),
                package_id: "p".into(),
            })),
        );
        assert!(c.schedule("p"));
        session
    }
    #[test]
    fn only_last_clean_close_hands_off() {
        let mut s = scheduled();
        s.closed("b", true);
        assert!(s.completed.is_none());
        s.closed("b", false);
        s.closed("a", true);
        assert_eq!(s.completed.unwrap().new_version, "1.2.3");
    }
    #[test]
    fn no_install_after_lost_or_busy_window() {
        for failed in ["a", "b"] {
            let mut s = scheduled();
            for w in ["a", "b"] {
                s.closed(w, w != failed);
            }
            assert!(s.completed.is_none());
        }
    }

    #[test]
    fn active_request_prevents_installation_at_last_close() {
        let mut s = scheduled();
        s.closed("a", true);
        let window = s.windows["b"];
        let ticket = s.coordinator.start_activity(window).unwrap();
        s.closed("b", true);
        assert!(s.completed.is_none());
        assert!(!s.coordinator.finish_activity(window, ticket));
    }

    #[test]
    fn manual_check_reopens_a_deferred_offer_without_scheduling() {
        let mut s = scheduled();
        s.coordinator.later("p");
        assert!(s.view().is_null());
        assert!(s.coordinator.manual_check());
        assert_eq!(s.view()["phase"], "available");
        assert_eq!(s.view()["candidate"]["packageId"], "p");
    }

    #[test]
    fn only_a_current_offer_can_write_a_launch_request() {
        let root = tempfile::tempdir().unwrap();
        let service = Updates {
            session: Mutex::new(scheduled()),
            directory: root.path().into(),
            handoff: root.path().into(),
            _lease: crate::update_coordinator::maintenance::InstanceLease::try_acquire(root.path())
                .unwrap(),
        };
        assert!(
            service
                .request("updates/schedule", &json!({"packageId":"other"}))
                .is_err()
        );
        service.closed("a", true);
        service.finish().unwrap();
        let path = root.path().join("ready.json");
        assert!(!path.exists());
        service.closed("b", true);
        service.finish().unwrap();
        let request: Replacement = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(request.package_id, "p");
        assert_eq!(request.new_version, "1.2.3");
    }

    #[test]
    fn deferral_survives_exit_and_invalidates_the_visible_offer() {
        let root = tempfile::tempdir().unwrap();
        let service = Updates {
            session: Mutex::new(scheduled()),
            directory: root.path().into(),
            handoff: root.path().into(),
            _lease: crate::update_coordinator::maintenance::InstanceLease::try_acquire(root.path())
                .unwrap(),
        };
        let body = json!({"packageId":"p"});
        assert!(service.request("updates/later", &body).unwrap().is_null());
        assert!(service.request("updates/schedule", &body).is_err());
        assert_eq!(
            fs::read_to_string(root.path().join("later")).unwrap(),
            "1.2.3"
        );
        service.closed("a", true);
        service.closed("b", true);
        service.finish().unwrap();
        assert!(!root.path().join("ready.json").exists());
    }
}
