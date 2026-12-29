//! What each conversation thought and did, kept for the page's window of it: a page that
//! connects later is told it all.

use std::collections::VecDeque;

use vr_lobby_bridge_proto::v2_page::{TraceEntry, TraceKind};

use crate::acp::traced::Traced;

const MAX_ENTRIES: usize = 200;
/// Of a long thought the end is kept.
const MAX_TEXT_CHARS: usize = 4000;

#[derive(Default)]
pub(super) struct TraceLog {
    entries: VecDeque<Kept>,
    serial: u64,
}

struct Kept {
    entry: TraceEntry,
    turn: u64,
    tool: Option<String>,
    /// What the tool call is called, for news that does not say.
    title: String,
}

fn tail(text: &mut String) {
    if let Some((at, _)) = text.char_indices().rev().nth(MAX_TEXT_CHARS - 1) {
        text.drain(..at);
    }
}

impl TraceLog {
    /// Takes one in. Returns what the page is to be told of it, if anything changed.
    pub(super) fn push(&mut self, traced: Traced, at_ms: i64) -> Option<TraceEntry> {
        let Traced {
            kind,
            mut text,
            turn,
            tool,
        } = traced;
        if kind == TraceKind::Thought
            && let Some(last) = self.entries.back_mut()
            && last.turn == turn
            && last.entry.kind == TraceKind::Thought
        {
            last.entry.text.push_str(&text);
            tail(&mut last.entry.text);
            return Some(TraceEntry {
                text,
                append: true,
                ..last.entry.clone()
            });
        }
        if let Some(id) = &tool
            && let Some(known) = self
                .entries
                .iter_mut()
                .rev()
                .find(|k| k.turn == turn && k.tool.as_ref() == Some(id))
        {
            let now = match text.strip_prefix("· ") {
                Some(status) => format!("{} · {status}", known.title),
                None if text.is_empty() => return None,
                None => text,
            };
            if now == known.entry.text {
                return None;
            }
            if !now.starts_with(&known.title) {
                known.title.clone_from(&now);
            }
            known.entry.kind = kind;
            known.entry.text = now;
            return Some(known.entry.clone());
        }
        if text.is_empty() {
            return None;
        }
        // News of the end of a call that was never named says nothing.
        if tool.is_some() && text.starts_with("· ") {
            return None;
        }
        tail(&mut text);
        self.serial += 1;
        let entry = TraceEntry {
            seq: self.serial,
            at_ms,
            kind,
            text,
            append: false,
        };
        self.entries.push_back(Kept {
            title: entry.text.clone(),
            entry: entry.clone(),
            turn,
            tool,
        });
        while self.entries.len() > MAX_ENTRIES {
            self.entries.pop_front();
        }
        Some(entry)
    }

    pub(super) fn all(&self) -> Vec<TraceEntry> {
        self.entries.iter().map(|k| k.entry.clone()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn traced(kind: TraceKind, text: &str, turn: u64, tool: Option<&str>) -> Traced {
        Traced {
            kind,
            text: text.into(),
            turn,
            tool: tool.map(Into::into),
        }
    }

    #[test]
    fn a_thought_goes_on_within_its_turn() {
        let mut log = TraceLog::default();
        log.push(traced(TraceKind::Thought, "Let me ", 1, None), 1);
        let more = log
            .push(traced(TraceKind::Thought, "look.", 1, None), 2)
            .unwrap();
        assert!(more.append && more.text == "look." && more.seq == 1);
        log.push(traced(TraceKind::Thought, "Again.", 2, None), 3);
        let texts: Vec<_> = log.all().into_iter().map(|e| e.text).collect();
        assert_eq!(texts, ["Let me look.", "Again."]);
    }

    #[test]
    fn news_of_a_tool_call_takes_its_place() {
        let mut log = TraceLog::default();
        log.push(traced(TraceKind::Tool, "Read a file", 1, Some("t1")), 1);
        assert_eq!(
            log.push(traced(TraceKind::Tool, "", 1, Some("t1")), 2),
            None
        );
        let done = log
            .push(traced(TraceKind::Tool, "· completed", 1, Some("t1")), 3)
            .unwrap();
        assert_eq!(done.text, "Read a file · completed");
        assert_eq!((done.seq, done.at_ms), (1, 1));
        assert_eq!(
            log.push(traced(TraceKind::Tool, "· completed", 1, Some("t2")), 4),
            None
        );
        assert_eq!(log.all().len(), 1);
    }

    #[test]
    fn only_so_much_is_kept() {
        let mut log = TraceLog::default();
        for i in 0..MAX_ENTRIES + 3 {
            log.push(traced(TraceKind::Note, &i.to_string(), 1, None), 0);
        }
        assert_eq!(log.all().len(), MAX_ENTRIES);
        log.push(
            traced(TraceKind::Thought, &"é".repeat(2 * MAX_TEXT_CHARS), 2, None),
            0,
        );
        assert_eq!(
            log.all().last().unwrap().text.chars().count(),
            MAX_TEXT_CHARS
        );
    }
}
