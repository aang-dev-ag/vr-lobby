//! Talking with the friend's agents: who is there, who is being spoken to, and the last words each way.

use comm_lobby::{Agent, AgentEvent};

/// Buttons there is room for.
pub const MAX_AGENTS: usize = 3;
/// How long the last words stay on the panel.
const KEEP_S: f64 = 90.0;
const LINE_CHARS: usize = 38;
const MAX_LINES: usize = 7;

#[derive(Default)]
pub struct Chat {
    pub agents: Vec<Agent>,
    /// The one being recorded for.
    pub talking_to: Option<String>,
    said: Vec<String>,
    until: f64,
}

impl Chat {
    /// True when there is something new to hear about.
    pub fn event(&mut self, event: AgentEvent, now: f64) -> bool {
        match event {
            AgentEvent::Agents(mut agents) => {
                agents.truncate(MAX_AGENTS);
                self.agents = agents;
                false
            }
            AgentEvent::Heard(Ok(text)) if text.is_empty() => {
                self.show("Nothing was heard.".into(), now);
                false
            }
            AgentEvent::Heard(Ok(text)) => {
                self.show(format!("You: {text}"), now);
                false
            }
            AgentEvent::Heard(Err(error)) => {
                self.show(format!("Not sent: {error}"), now);
                true
            }
            AgentEvent::Said { name, text } => {
                self.show(format!("{name}: {text}"), now);
                true
            }
        }
    }

    pub fn show(&mut self, text: String, now: f64) {
        self.said = wrap(&text);
        self.until = now + KEEP_S;
    }

    /// The lines on the panel now.
    pub fn lines(&self, now: f64) -> Vec<String> {
        if now < self.until {
            self.said.clone()
        } else {
            Vec::new()
        }
    }

    pub fn clear(&mut self) {
        *self = Chat::default();
    }
}

/// Words to lines of about the panel's width; what does not fit ends in "…".
pub(crate) fn wrap(text: &str) -> Vec<String> {
    let mut lines = vec![String::new()];
    for word in text.split_whitespace() {
        let mut word: String = word.into();
        loop {
            let line = lines.last_mut().expect("there is always one");
            let space = usize::from(!line.is_empty());
            if line.chars().count() + space + word.chars().count() <= LINE_CHARS {
                if space == 1 {
                    line.push(' ');
                }
                line.push_str(&word);
                break;
            }
            if line.is_empty() {
                *line = word.chars().take(LINE_CHARS).collect();
                word = word.chars().skip(LINE_CHARS).collect();
            }
            lines.push(String::new());
        }
    }
    if lines.len() > MAX_LINES {
        lines.truncate(MAX_LINES);
        lines[MAX_LINES - 1].push('…');
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_answers_are_cut_and_go_away() {
        let mut chat = Chat::default();
        assert!(chat.event(AgentEvent::Said { name: "Coach".into(), text: "swing wider ".repeat(60) }, 0.0));
        let lines = chat.lines(1.0);
        assert_eq!(lines.len(), MAX_LINES);
        assert!(lines.iter().all(|l| l.chars().count() <= LINE_CHARS + 1));
        assert!(lines[0].starts_with("Coach: swing") && lines[MAX_LINES - 1].ends_with('…'));
        assert!(chat.lines(100.0).is_empty());
    }
}
