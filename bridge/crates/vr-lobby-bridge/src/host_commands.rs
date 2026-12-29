//! What the player can say to the lobby itself rather than to their agent. Only what was spoken is
//! looked at here: typed text never is, as there is a switch to press.

/// A command of the player's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostCommand {
    AutoApprove(bool),
    SessionNew,
    SessionList,
    /// The place in the list that `SessionList` reads out, from 1.
    SessionOpen(usize),
    /// Hand the conversation in front to the Claude desktop app.
    SessionDesktop,
}

const MAX_CHARS: usize = 200;
const SESSION: [&str; 3] = ["session", "conversation", "chat"];
const NUMBERS: [&str; 9] = [
    "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
];

fn session(word: &str) -> bool {
    SESSION.contains(&word)
}

fn sessions(word: &str) -> bool {
    word.strip_suffix('s').is_some_and(session)
}

/// `words` without `prefix`, when they begin with it.
fn after<'a, 'b>(words: &'b [&'a str], prefix: &str) -> Option<&'b [&'a str]> {
    let mut words = words;
    for expected in prefix.split(' ').filter(|w| !w.is_empty()) {
        match words.split_first() {
            Some((first, rest)) if *first == expected => words = rest,
            _ => return None,
        }
    }
    Some(words)
}

/// `words` without one of `prefixes`, or as they are.
fn after_any<'a, 'b>(words: &'b [&'a str], prefixes: &[&str]) -> &'b [&'a str] {
    prefixes
        .iter()
        .find_map(|p| after(words, p))
        .unwrap_or(words)
}

fn auto_approve(words: &[&str]) -> Option<bool> {
    let subject = |w: &[&str]| {
        matches!(
            w,
            ["auto" | "autoapprove", "approve" | "approval"] | ["autoapprove" | "autoapproval"]
        ) && w != ["autoapprove", "approve"]
            && w != ["autoapprove", "approval"]
    };
    match words {
        ["turn", "on", rest @ ..] | ["enable", rest @ ..] if subject(rest) => Some(true),
        ["turn", "off", rest @ ..] | ["disable", rest @ ..] if subject(rest) => Some(false),
        [rest @ .., "on"] if subject(rest) => Some(true),
        [rest @ .., "off"] if subject(rest) => Some(false),
        _ => None,
    }
}

fn new_session(words: &[&str]) -> bool {
    let words = after_any(words, &["start", "open", "begin", "make"]);
    let words = after_any(words, &["a"]);
    matches!(words, ["new", s] if session(s))
}

fn list(words: &[&str]) -> bool {
    match words {
        [s] | ["which", s] if sessions(s) => true,
        ["which", s] => session(s),
        ["what", s, rest @ ..] => {
            (session(s) || sessions(s))
                && matches!(rest, [] | ["are", "there"] | ["do", "i", "have"])
        }
        ["list" | "show", rest @ ..] => {
            let rest = after_any(rest, &["me"]);
            let rest = after_any(rest, &["my", "the"]);
            matches!(rest, [s] if sessions(s))
        }
        _ => false,
    }
}

/// "this", "it", "this conversation" or "the chat", and what follows.
fn this<'a, 'b>(words: &'b [&'a str]) -> Option<&'b [&'a str]> {
    match words {
        ["this" | "the", s, rest @ ..] if session(s) => Some(rest),
        ["this" | "it", rest @ ..] => Some(rest),
        _ => None,
    }
}

/// "the desktop", "my claude desktop app", …
fn app(words: &[&str]) -> bool {
    let words = after_any(words, &["the", "my"]);
    let words = after_any(words, &["claude"]);
    matches!(words, ["desktop"] | ["desktop", "app"])
}

fn desktop(words: &[&str]) -> bool {
    match words.split_first() {
        Some((&("open" | "show" | "continue" | "put"), rest)) => {
            matches!(this(rest), Some(["on" | "in", rest @ ..]) if app(rest))
        }
        Some((&("send" | "move" | "hand"), rest)) => this(rest).is_some_and(|rest| {
            let rest = after_any(rest, &["over"]);
            matches!(rest, ["to", rest @ ..] if app(rest))
        }),
        _ => false,
    }
}

fn open(words: &[&str]) -> Option<usize> {
    let words = after_any(
        words,
        &["open", "switch to", "go to", "use", "resume", "continue"],
    );
    let [s, rest @ ..] = words else {
        return None;
    };
    let rest = after_any(rest, &["number"]);
    let [number] = rest else {
        return None;
    };
    if !session(s) {
        return None;
    }
    NUMBERS
        .iter()
        .position(|n| n == number)
        .map(|i| i + 1)
        .or_else(|| {
            number
                .parse()
                .ok()
                .filter(|n| (1..=9).contains(n) && number.len() == 1)
        })
}

/// The whole of what was said has to be the command, in one of its few forms: speech can be
/// misheard, and a sentence that only mentions it is for the agent.
pub fn read(text: &str) -> Option<HostCommand> {
    if text.chars().count() > MAX_CHARS {
        return None;
    }
    let said = text.to_lowercase();
    let words: Vec<&str> = said
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    if let Some(on) = auto_approve(&words) {
        return Some(HostCommand::AutoApprove(on));
    }
    if new_session(&words) {
        return Some(HostCommand::SessionNew);
    }
    if list(&words) {
        return Some(HostCommand::SessionList);
    }
    if desktop(&words) {
        return Some(HostCommand::SessionDesktop);
    }
    open(&words).map(HostCommand::SessionOpen)
}

#[cfg(test)]
mod tests {
    use super::HostCommand::{AutoApprove, SessionDesktop, SessionList, SessionNew, SessionOpen};
    use super::read;

    #[test]
    fn the_few_forms_of_each_command_are_taken() {
        for (said, command) in [
            ("Auto-approve on.", AutoApprove(true)),
            ("turn on auto approval", AutoApprove(true)),
            ("Enable autoapprove", AutoApprove(true)),
            ("auto approve off", AutoApprove(false)),
            ("Disable auto approve!", AutoApprove(false)),
            ("New conversation.", SessionNew),
            ("start a new chat", SessionNew),
            ("list conversations", SessionList),
            ("Show me my sessions", SessionList),
            ("which conversation?", SessionList),
            ("what chats do I have", SessionList),
            ("conversations", SessionList),
            ("conversation two", SessionOpen(2)),
            ("Switch to conversation number 3.", SessionOpen(3)),
            ("open this on the desktop", SessionDesktop),
            ("send it over to my Claude desktop app", SessionDesktop),
            ("put the conversation in the desktop app", SessionDesktop),
        ] {
            assert_eq!(read(said), Some(command), "{said}");
        }
    }

    #[test]
    fn a_sentence_that_only_mentions_one_is_for_the_agent() {
        for said in [
            "should I turn on auto approve",
            "auto approve",
            "new conversation about boats",
            "conversation ten",
            "conversation 12",
            "what did we say in this conversation",
            "open the desktop",
            "",
        ] {
            assert_eq!(read(said), None, "{said}");
        }
        assert_eq!(read(&format!("new chat{}", " ".repeat(200))), None);
    }
}
