//! The spoken commands as data: which words mean which action. What comes with the bridge is
//! `assets/commands.toml`; an extension's `commands.toml` has the same form.
//!
//! ```toml
//! [words]
//! pile = ["pile", "stack", "heap"]
//!
//! [[command]]
//! action = "conversation.new"
//! say = ["fresh {pile}", "clean slate"]
//! ```

use std::collections::HashMap;
use std::sync::LazyLock;

use serde::Deserialize;

use super::phrases::{Phrase, Taken, words};
use crate::host_commands;

pub const FILE: &str = "commands.toml";
/// What was said is no command when it is longer than this.
const MAX_CHARS: usize = 200;
const MAX_COMMANDS: usize = 64;
const MAX_PHRASES: usize = 16;
const MAX_ACK_CHARS: usize = 120;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileCommand {
    action: String,
    say: Vec<String>,
    /// What the conversation shows the lobby made of it. For an action of a script.
    ack: Option<String>,
    /// Instead of the ways of saying it that the layers below have, not beside them.
    #[serde(default)]
    replace: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    #[serde(default)]
    words: HashMap<String, Vec<String>>,
    #[serde(default)]
    command: Vec<FileCommand>,
}

#[derive(Debug, Clone)]
struct Command {
    action: String,
    phrases: Vec<Phrase>,
    ack: Option<String>,
}

/// One layer's commands, checked.
pub struct Layer {
    commands: Vec<(Command, bool)>,
}

impl Layer {
    pub fn len(&self) -> usize {
        self.commands.len()
    }

    pub fn is_empty(&self) -> bool {
        self.commands.is_empty()
    }
}

/// What was heard as a command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Heard {
    pub action: String,
    pub taken: Taken,
    pub ack: Option<String>,
}

/// Every command there is, in the order they are tried.
#[derive(Debug, Clone)]
pub struct Commands(Vec<Command>);

struct BuiltIn {
    words: HashMap<String, Vec<String>>,
    commands: Commands,
}

static BUILT_IN: LazyLock<BuiltIn> = LazyLock::new(|| {
    // The asset is compiled in and the tests read all of it.
    let text = include_str!("../../assets/commands.toml");
    let file: File = toml::from_str(text).expect("assets/commands.toml");
    let layer = checked(&file, &file.words, &|_| true).expect("assets/commands.toml");
    BuiltIn {
        commands: Commands(layer.commands.into_iter().map(|(c, _)| c).collect()),
        words: file.words,
    }
});

fn is_list(name: &str, list: &[String]) -> bool {
    let word = |w: &str| !w.is_empty() && w.chars().all(char::is_alphanumeric);
    word(name)
        && !["number", "text"].contains(&name)
        && (1..=32).contains(&list.len())
        && list.iter().all(|w| word(w) && w.to_lowercase() == *w)
}

fn checked(
    file: &File,
    lists: &HashMap<String, Vec<String>>,
    known: &dyn Fn(&str) -> bool,
) -> Result<Layer, String> {
    if let Some((name, _)) = file.words.iter().find(|(n, l)| !is_list(n, l)) {
        return Err(format!(
            "words.{name} has to be a list of 1 to 32 words in lower case"
        ));
    }
    if file.command.len() > MAX_COMMANDS {
        return Err(format!("at most {MAX_COMMANDS} commands in a file"));
    }
    let mut commands = Vec::new();
    for command in &file.command {
        let action = &command.action;
        let fail = |why: String| format!("command \"{action}\": {why}");
        if !known(action) {
            return Err(fail("there is no such action".into()));
        }
        if command.say.is_empty() || command.say.len() > MAX_PHRASES {
            return Err(fail(format!("say has 1 to {MAX_PHRASES} patterns")));
        }
        let ack = command.ack.as_deref().map(str::trim);
        if ack.is_some_and(|a| a.is_empty() || a.chars().count() > MAX_ACK_CHARS) {
            return Err(fail(format!("ack has 1 to {MAX_ACK_CHARS} characters")));
        }
        let mut phrases = Vec::new();
        for pattern in &command.say {
            let phrase = Phrase::parse(pattern, lists)
                .map_err(|why| fail(format!("\"{pattern}\": {why}")))?;
            if host_commands::needs_number(action) && !phrase.has_number() {
                return Err(fail(format!("\"{pattern}\" needs {{number}}")));
            }
            phrases.push(phrase);
        }
        commands.push((
            Command {
                action: action.clone(),
                phrases,
                ack: ack.map(str::to_owned),
            },
            command.replace,
        ));
    }
    Ok(Layer { commands })
}

/// An extension's file. `known`: whether there is an action of that name for it. A file is taken
/// whole or not at all.
pub fn parse(text: &str, known: &dyn Fn(&str) -> bool) -> Result<Layer, String> {
    let file: File = toml::from_str(text).map_err(|e| e.message().to_owned())?;
    // The lists that come with the bridge are there for it too.
    let mut lists = BUILT_IN.words.clone();
    lists.extend(file.words.clone());
    checked(&file, &lists, known)
}

impl Commands {
    /// Those that come with the bridge, and nothing else.
    pub fn built_in() -> Self {
        BUILT_IN.commands.clone()
    }

    /// With the layers above the built-in ones, lowest first. A higher one is tried first.
    pub fn with(layers: Vec<Layer>) -> Self {
        let mut all = BUILT_IN.commands.0.clone();
        for layer in layers {
            for (command, replace) in &layer.commands {
                if *replace {
                    all.retain(|c| c.action != command.action);
                }
            }
            let above = layer.commands.into_iter().map(|(c, _)| c);
            all.splice(0..0, above);
        }
        Self(all)
    }

    /// The command that the whole of `text` is, if it is one.
    pub fn read(&self, text: &str) -> Option<Heard> {
        if text.chars().count() > MAX_CHARS {
            return None;
        }
        let said = text.to_lowercase();
        let words = words(&said);
        self.0.iter().find_map(|command| {
            let taken = command.phrases.iter().find_map(|p| p.take(&words))?;
            Some(Heard {
                action: command.action.clone(),
                taken,
                ack: command.ack.clone(),
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(_: &str) -> bool {
        true
    }

    #[test]
    fn a_file_adds_ways_to_say_a_command_and_is_tried_first() {
        let layer = parse(
            "[words]\npile = [\"pile\", \"stack\"]\n[[command]]\naction = \"conversation.list\"\nsay = [\"fresh {pile}\", \"new {session}\"]\n",
            &all,
        )
        .unwrap();
        let commands = Commands::with(vec![layer]);
        let action = |said| commands.read(said).map(|h| h.action);
        assert_eq!(action("Fresh stack!").as_deref(), Some("conversation.list"));
        assert_eq!(action("new chat").as_deref(), Some("conversation.list"));
        assert_eq!(
            action("start a new chat").as_deref(),
            Some("conversation.new")
        );
        assert_eq!(action("fresh stack of paper"), None);
    }

    #[test]
    fn replace_takes_the_ways_below_away() {
        let text =
            "[[command]]\naction = \"conversation.new\"\nsay = [\"clean slate\"]\nreplace = true\n";
        let commands = Commands::with(vec![parse(text, &all).unwrap()]);
        assert!(commands.read("clean slate").is_some());
        assert_eq!(commands.read("new conversation"), None);
        assert!(commands.read("list conversations").is_some());
    }

    #[test]
    fn a_file_that_cannot_work_is_refused_whole() {
        for (text, why) in [
            (
                "[[command]]\naction = \"fly\"\nsay = [\"fly\"]",
                "no such action",
            ),
            (
                "[[command]]\naction = \"conversation.new\"\nsay = []",
                "1 to 16",
            ),
            (
                "[[command]]\naction = \"conversation.new\"\nsay = [\"[a]\"]",
                "at least one word",
            ),
            (
                "[[command]]\naction = \"conversation.open\"\nsay = [\"go\"]",
                "needs {number}",
            ),
            (
                "[[command]]\naction = \"conversation.new\"\nsay = [\"go\"]\nrun = \"x\"",
                "unknown field",
            ),
            ("[words]\nnumber = [\"a\"]", "words.number"),
            ("[words]\nx = [\"Two Words\"]", "words.x"),
        ] {
            let known = |action: &str| action != "fly";
            let refused = parse(text, &known)
                .err()
                .unwrap_or_else(|| panic!("{text}"));
            assert!(refused.contains(why), "{refused}");
        }
    }
}
