use std::collections::VecDeque;

// Keep the opening directive, a 64 kB relay and the surrounding reply together.
const PART_LIMIT: usize = 96_000;
const REPLY_LIMIT: usize = 128_000;
const MAX_PARTS: usize = 20;

#[derive(Default)]
pub struct AcpReply {
    parts: VecDeque<(Option<String>, String)>,
    size: usize,
}

impl AcpReply {
    pub fn push(&mut self, id: Option<&str>, text: &str) {
        let id = id.filter(|id| id.len() <= 128);
        let index = self
            .parts
            .iter()
            .position(|(part_id, _)| part_id.as_deref() == id)
            .unwrap_or(self.parts.len());
        if index == self.parts.len() {
            self.parts.push_back((id.map(str::to_owned), String::new()));
        }
        let part = &mut self.parts[index].1;
        self.size -= part.len();
        part.push_str(&text[text.ceil_char_boundary(text.len().saturating_sub(PART_LIMIT))..]);
        if part.len() > PART_LIMIT {
            part.drain(..part.ceil_char_boundary(part.len() - PART_LIMIT));
        }
        self.size += part.len();
        while self.size > REPLY_LIMIT || self.parts.len() > MAX_PARTS {
            if let Some((_, oldest)) = self.parts.pop_front() {
                self.size -= oldest.len();
            }
        }
    }

    pub fn into_parts(self) -> Vec<String> {
        self.parts.into_iter().map(|(_, text)| text).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_relay_keeps_its_header_and_end() {
        let mut reply = AcpReply::default();
        let report = "é".repeat(30_000);
        reply.push(Some("answer"), "RELAIS FIL-1: ");
        reply.push(Some("answer"), &report);
        reply.push(Some("answer"), "\nFIN RELAIS");
        assert_eq!(
            reply.into_parts(),
            [format!("RELAIS FIL-1: {report}\nFIN RELAIS")]
        );
    }

    #[test]
    fn rebuilds_the_reply_from_stream_chunks_before_returning_it() {
        let mut reply = AcpReply::default();
        reply.push(Some("comment"), "État du projet.");
        reply.push(Some("answer"), "RELAIS FIL-");
        reply.push(Some("answer"), "2: Brief complet.\n\n- Dernier point");
        assert_eq!(
            reply.into_parts(),
            [
                "État du projet.",
                "RELAIS FIL-2: Brief complet.\n\n- Dernier point"
            ]
        );
    }

    #[test]
    fn bounds_each_part_on_a_utf8_boundary_and_keeps_recent_parts() {
        let mut reply = AcpReply::default();
        reply.push(None, &"é".repeat(PART_LIMIT));
        reply.push(Some("tail"), "RELAIS FIL-2: message");
        assert!(reply.into_parts()[0].len() <= PART_LIMIT);
    }
}
