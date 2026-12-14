use serde_json::Value;

use crate::acp_reply::AcpReply;

pub(in crate::acp) struct ZCodeTurn {
    pub(super) request: u64,
    pub(super) reply: AcpReply,
    session: String,
    query: String,
    turn: Option<String>,
    last_seq: Option<u64>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Event {
    Ignore,
    Started,
    Progress,
    Finished,
}

impl ZCodeTurn {
    pub(super) fn new(request: u64, session: &str, query: String) -> Self {
        Self {
            request,
            reply: AcpReply::default(),
            session: session.into(),
            query,
            turn: None,
            last_seq: None,
        }
    }

    pub(super) fn acknowledge(session: &str, reply: &Value) -> bool {
        reply["accepted"] == true && reply["sessionId"].as_str() == Some(session)
    }

    pub(super) fn observe(&mut self, params: &Value) -> Event {
        if params["sessionId"].as_str() != Some(&self.session)
            || params["deliveryKind"]
                .as_str()
                .is_some_and(|kind| kind != "desktop-continuous")
        {
            return Event::Ignore;
        }
        let Some(seq) = params["seq"].as_u64() else {
            return Event::Ignore;
        };
        let Some(turn) = params["turnId"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 512)
        else {
            return Event::Ignore;
        };
        if self.last_seq.is_some_and(|last| seq <= last) {
            return Event::Ignore;
        }
        let kind = params["type"].as_str();
        if self.turn.is_none()
            && kind == Some("turn.started")
            && params["payload"]["queryId"].as_str() == Some(&self.query)
        {
            self.turn = Some(turn.into());
            self.last_seq = Some(seq);
            return Event::Started;
        }
        if self.turn.as_deref() != Some(turn) {
            return Event::Ignore;
        }
        let result = match kind {
            Some("model.streaming" | "tool.updated") => Event::Progress,
            Some("turn.completed" | "turn.failed") => Event::Finished,
            _ => return Event::Ignore,
        };
        self.last_seq = Some(seq);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn frame(kind: &str, session: &str, turn: &str, query: &str, seq: u64) -> Value {
        json!({
            "type": kind, "sessionId": session, "turnId": turn, "seq": seq,
            "deliveryKind": "desktop-continuous", "payload": { "queryId": query }
        })
    }

    #[test]
    fn only_a_matching_start_binds_the_turn_before_or_after_ack() {
        let mut track = ZCodeTurn::new(1, "session", "query".into());
        assert_eq!(
            track.observe(&frame("turn.completed", "session", "right", "", 4)),
            Event::Ignore
        );
        assert_eq!(
            track.observe(&frame("turn.started", "other-session", "right", "query", 5)),
            Event::Ignore
        );
        assert_eq!(
            track.observe(&frame("turn.started", "session", "old", "other-query", 6)),
            Event::Ignore
        );
        let mut start = frame("turn.started", "session", "right", "query", 8);
        start["turnId"] = Value::Null;
        assert_eq!(track.observe(&start), Event::Ignore);
        assert_eq!(
            track.observe(&frame("turn.started", "session", "right", "query", 9)),
            Event::Started
        );
        assert!(!ZCodeTurn::acknowledge(
            "session",
            &json!({ "accepted": true, "sessionId": "elsewhere" })
        ));
        assert!(ZCodeTurn::acknowledge(
            "session",
            &json!({ "accepted": true, "sessionId": "session" })
        ));
        assert_eq!(
            track.observe(&frame("turn.completed", "session", "right", "", 10)),
            Event::Finished
        );
    }

    #[test]
    fn delayed_events_and_duplicates_do_not_advance_the_next_turn() {
        let mut track = ZCodeTurn::new(2, "session", "next-query".into());
        assert_eq!(
            track.observe(&frame("turn.completed", "session", "previous", "", 100)),
            Event::Ignore
        );
        assert_eq!(
            track.observe(&frame("turn.started", "session", "next", "next-query", 101)),
            Event::Started
        );
        assert_eq!(
            track.observe(&frame("turn.failed", "session", "previous", "", 120)),
            Event::Ignore
        );
        let progress = frame("model.streaming", "session", "next", "", 102);
        assert_eq!(track.observe(&progress), Event::Progress);
        assert_eq!(track.observe(&progress), Event::Ignore);
        assert_eq!(
            track.observe(&frame("turn.completed", "session", "next", "", 105)),
            Event::Finished
        );
        assert_eq!(
            track.observe(&frame("turn.completed", "session", "next", "", 105)),
            Event::Ignore
        );
    }

    #[test]
    fn a_reconnect_requires_a_new_input_match_even_for_the_same_session() {
        let mut previous = ZCodeTurn::new(1, "session", "old-query".into());
        assert_eq!(
            previous.observe(&frame("turn.started", "session", "old", "old-query", 1)),
            Event::Started
        );
        drop(previous);
        let mut recovered = ZCodeTurn::new(1, "session", "new-query".into());
        assert_eq!(
            recovered.observe(&frame("turn.started", "session", "old", "old-query", 1)),
            Event::Ignore
        );
        assert_eq!(
            recovered.observe(&frame("turn.failed", "session", "old", "", 2)),
            Event::Ignore
        );
        assert_eq!(
            recovered.observe(&frame("turn.started", "session", "new", "new-query", 3)),
            Event::Started
        );
        assert_eq!(
            recovered.observe(&frame("turn.failed", "session", "new", "", 4)),
            Event::Finished
        );
    }
}
