//! An answer as it is written, cut into what can be said of it already: whole sentences, so that
//! the first is heard while the rest is still being written.

use std::sync::atomic::{AtomicU64, Ordering};

use super::text::{MAX_SPOKEN_CHARS, spoken_text};
use vr_lobby_agent_ui::utf16_prefix;

static NEXT: AtomicU64 = AtomicU64::new(1);

/// One answer. What it gives out belongs together: it is said in order, and dropped as one.
pub struct Sentences {
    id: u64,
    /// Written, and not yet given out.
    pending: String,
    /// Characters that may still be said: as much of an answer as one said at once.
    left: usize,
}

impl Default for Sentences {
    fn default() -> Self {
        Self {
            id: NEXT.fetch_add(1, Ordering::Relaxed),
            pending: String::new(),
            left: MAX_SPOKEN_CHARS,
        }
    }
}

/// Whether what is cut off here ends outside a code block.
fn outside_code(text: &str) -> bool {
    text.matches("```").count().is_multiple_of(2)
}

/// `1.` of a numbered list is not a sentence.
fn list_number(before: &str) -> bool {
    let line = before.rsplit('\n').next().unwrap_or(before).trim_start();
    line.strip_suffix('.')
        .is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
}

/// Where the sentences that are certainly over end: at a line's end, after `。！？`, or after
/// `.`, `!`, `?` or `…` once the next word is there and does not go on in small letters.
fn ends(text: &str) -> impl Iterator<Item = usize> + '_ {
    text.char_indices().filter_map(move |(at, c)| {
        let after = at + c.len_utf8();
        let rest = &text[after..];
        let over = match c {
            '\n' | '。' | '！' | '？' => true,
            '.' | '!' | '?' | '…' => {
                let next = rest.trim_start_matches(['"', '\'', ')', '*', '_']);
                next.starts_with(char::is_whitespace)
                    && next
                        .trim_start()
                        .chars()
                        .next()
                        .is_some_and(|n| !n.is_lowercase())
                    && !list_number(&text[..after])
            }
            _ => false,
        };
        (over && outside_code(&text[..after])).then_some(after)
    })
}

impl Sentences {
    pub fn id(&self) -> u64 {
        self.id
    }

    /// Takes the next piece of the answer and gives the sentences that are now whole.
    pub fn push(&mut self, piece: &str) -> Option<String> {
        self.pending.push_str(piece);
        let cut = ends(&self.pending).last()?;
        self.take(cut)
    }

    /// The agent stops writing for now, or for good: what there is can be said.
    pub fn flush(&mut self) -> Option<String> {
        self.take(self.pending.len())
    }

    fn take(&mut self, cut: usize) -> Option<String> {
        let written: String = self.pending.drain(..cut).collect();
        let words = utf16_prefix(&spoken_text(&written), self.left).to_owned();
        self.left -= words.encode_utf16().count().min(self.left);
        (!words.is_empty()).then_some(words)
    }

    /// A whole answer as its first sentence and the rest: the first is made, and heard, sooner.
    pub fn split(text: &str) -> (u64, Vec<String>) {
        let mut answer = Self {
            pending: text.to_owned(),
            ..Self::default()
        };
        let first = ends(&answer.pending).next();
        let parts = [first.and_then(|cut| answer.take(cut)), answer.flush()];
        (answer.id, parts.into_iter().flatten().collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pieces(all: &[&str]) -> Vec<String> {
        let mut answer = Sentences::default();
        let mut given: Vec<String> = all.iter().filter_map(|p| answer.push(p)).collect();
        given.extend(answer.flush());
        given
    }

    #[test]
    fn a_sentence_is_given_once_the_next_one_starts() {
        assert_eq!(
            pieces(&["Sure", ".", " Let me", " look. ", "It is 3", ".14 long."]),
            ["Sure.", "Let me look.", "It is 3.14 long."]
        );
        assert_eq!(pieces(&["Use e.g. this one."]), ["Use e.g. this one."]);
        assert_eq!(
            pieces(&["Steps:\n1. Go", " now."]),
            ["Steps:", "1. Go now."]
        );
    }

    #[test]
    fn code_is_not_said_however_it_arrives() {
        assert_eq!(
            pieces(&["Run this:\n``", "`sh\nrm -r x. Done\n", "```\nThen look."]),
            ["Run this:", "Then look."]
        );
    }

    #[test]
    fn no_more_of_an_answer_is_said_than_of_one_said_at_once() {
        let long = "word. ".repeat(20) + "\n";
        let said: usize = pieces(&[long.as_str(); 10])
            .iter()
            .map(|p| p.chars().count())
            .sum();
        assert!(said <= MAX_SPOKEN_CHARS, "{said}");
    }

    #[test]
    fn a_whole_answer_is_its_first_sentence_and_the_rest() {
        assert_eq!(
            Sentences::split("One. Two. Three.").1,
            ["One.", "Two. Three."]
        );
        assert_eq!(Sentences::split("Just one").1, ["Just one"]);
        assert!(Sentences::split("```\ncode\n```").1.is_empty());
    }
}
