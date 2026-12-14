use super::*;
use std::sync::{Arc, Barrier, Mutex};
use std::thread;

fn offer(version: &str) -> Candidate {
    Candidate {
        version: version.into(),
        notes: "Notes de version".into(),
        package_id: format!("verified-{version}"),
    }
}

fn publish(coordinator: &mut Coordinator, version: &str) {
    let check = coordinator.begin_check().unwrap();
    assert!(coordinator.checked(check, Ok(Some(offer(version)))));
}

fn scheduled() -> (Coordinator, WindowId, WindowId) {
    let mut coordinator = Coordinator::new(1);
    publish(&mut coordinator, "1.1.0");
    let first = coordinator.register_window().unwrap();
    let second = coordinator.register_window().unwrap();
    coordinator.observe_idle(first, true);
    coordinator.observe_idle(second, true);
    assert!(coordinator.schedule("verified-1.1.0"));
    (coordinator, first, second)
}

#[test]
fn share_one_check_and_keep_the_verified_offer_on_transient_failure() {
    let mut coordinator = Coordinator::new(1);
    let first = coordinator.begin_check().unwrap();
    assert_eq!(coordinator.status().0, &State::Checking);
    assert!(coordinator.begin_check().is_none());
    assert!(coordinator.checked(first, Err(())));
    assert_eq!(coordinator.status().0, &State::Unavailable);
    publish(&mut coordinator, "1.1.0");
    let retry = coordinator.begin_check().unwrap();
    assert!(!coordinator.checked(first, Ok(None)));
    assert!(coordinator.checked(retry, Err(())));
    assert_eq!(
        coordinator.status(),
        (&State::Available, Some(&offer("1.1.0")))
    );
}

#[test]
fn later_is_scoped_to_the_version_after_restart_and_stale_actions_fail() {
    let mut coordinator = Coordinator::new(1);
    publish(&mut coordinator, "1.1.0");
    let deferred = coordinator.later("verified-1.1.0").unwrap().to_owned();
    let mut restarted = Coordinator::new(2);
    restarted.restore_later(deferred);
    publish(&mut restarted, "1.1.0");
    assert_eq!(restarted.status().0, &State::Deferred(Deferral::Later));
    publish(&mut restarted, "1.2.0");
    assert_eq!(restarted.status().0, &State::Available);
    assert!(!restarted.schedule("verified-1.1.0"));
    assert!(restarted.later("verified-1.1.0").is_none());
    assert!(restarted.schedule("verified-1.2.0"));
}

#[test]
fn task_and_shutdown_race_admit_at_most_one() {
    let (coordinator, _, second) = scheduled();
    let coordinator = Arc::new(Mutex::new(coordinator));
    let simultaneous = Arc::new(Barrier::new(2));
    let runner = Arc::clone(&coordinator);
    let start = Arc::clone(&simultaneous);
    let task = thread::spawn(move || {
        start.wait();
        runner.lock().unwrap().start_activity(second)
    });
    simultaneous.wait();
    let closing = coordinator.lock().unwrap().begin_shutdown();
    let activity = task.join().unwrap();
    assert_ne!(closing.is_some(), activity.is_some());
    let mut coordinator = coordinator.lock().unwrap();
    if let Some(ticket) = activity {
        assert_eq!(coordinator.status().0, &State::Deferred(Deferral::Busy));
        assert!(coordinator.finish_activity(second, ticket));
    } else {
        assert_eq!(coordinator.status().0, &State::Saving);
        assert!(coordinator.register_window().is_none());
    }
}

#[test]
fn unknown_and_late_external_activity_defer_without_installing() {
    let (mut coordinator, _, _) = scheduled();
    let new_window = coordinator.register_window().unwrap();
    assert!(coordinator.begin_shutdown().is_none());
    coordinator.observe_idle(new_window, true);
    assert!(coordinator.schedule("verified-1.1.0"));
    let request = coordinator.begin_shutdown().unwrap();
    coordinator.observe_idle(new_window, false);
    assert_eq!(coordinator.status().0, &State::Deferred(Deferral::Busy));
    assert!(!coordinator.close_saved_windows(request.operation));
    assert!(coordinator.take_installation(request.operation).is_none());
}

#[test]
fn save_refusal_releases_admission_and_invalidates_old_acknowledgements() {
    let (mut coordinator, first, second) = scheduled();
    let refused = coordinator.begin_shutdown().unwrap().operation;
    assert!(coordinator.saved(refused, first, true));
    assert!(coordinator.saved(refused, second, false));
    assert_eq!(
        coordinator.status().0,
        &State::Deferred(Deferral::SaveRefused)
    );
    let activity = coordinator.start_activity(second).unwrap();
    assert!(coordinator.finish_activity(second, activity));
    assert!(coordinator.schedule("verified-1.1.0"));
    let retry = coordinator.begin_shutdown().unwrap().operation;
    assert_ne!(refused, retry);
    assert!(!coordinator.saved(refused, second, true));
    assert!(!coordinator.close_saved_windows(retry));
}

#[test]
fn maintenance_takes_one_operation_only_after_every_ack_and_graceful_exit() {
    let (mut coordinator, first, second) = scheduled();
    let request = coordinator.begin_shutdown().unwrap();
    assert_eq!(request.windows, [first, second]);
    let id = request.operation;
    assert!(coordinator.saved(id, first, true));
    assert!(!coordinator.saved(id, first, true));
    assert!(!coordinator.close_saved_windows(id));
    assert!(coordinator.saved(id, second, true));
    assert!(coordinator.close_saved_windows(id));
    coordinator.window_closed(second, Some(id));
    assert!(coordinator.take_installation(id).is_none());
    coordinator.window_closed(first, Some(id));
    assert_eq!(
        coordinator.take_installation(id).unwrap().candidate,
        offer("1.1.0")
    );
    assert!(coordinator.take_installation(id).is_none());
    assert!(coordinator.register_window().is_none());
    assert!(!coordinator.maintenance_finished(OperationId { epoch: 2, ..id }));
    assert!(coordinator.maintenance_finished(id));
    assert!(coordinator.register_window().is_some());
}

#[test]
fn unexpected_window_exit_and_timeout_cancel_the_reservation() {
    let (mut coordinator, first, _) = scheduled();
    let id = coordinator.begin_shutdown().unwrap().operation;
    coordinator.window_closed(first, None);
    assert_eq!(
        coordinator.status().0,
        &State::Deferred(Deferral::WindowLost)
    );
    assert!(coordinator.schedule("verified-1.1.0"));
    let retry = coordinator.begin_shutdown().unwrap().operation;
    assert!(!coordinator.timeout(id));
    assert!(coordinator.timeout(retry));
    assert_eq!(coordinator.status().0, &State::Deferred(Deferral::Timeout));
    assert!(coordinator.register_window().is_some());
}
