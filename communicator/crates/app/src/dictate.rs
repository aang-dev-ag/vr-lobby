//! Speech from the wrist: record and have the Mac write it down, then look at it and type it into the app in front, or
//! say it to the coach (`coach.rs`).

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result};
use comm_dictate::{Bridge, Client};
use comm_panel::config::Config;
use comm_render::{MenuButton, Press};

use crate::app::App;
use crate::chat::wrap;
use crate::wake::Wake;

/// The bridge's token, beside the config file and only its owner's to read. Not in the config, which agents read.
const TOKEN_FILE: &str = "dictation.token";
const ANSWER_WITHIN: Duration = Duration::from_secs(60);
/// Less than this is a slip of the finger (a third of a second).
const TOO_SHORT: usize = 10_000;
const NOTE_S: f64 = 6.0;

/// What a recording is for.
#[derive(Clone, Copy, PartialEq)]
pub enum Aim {
    Typing,
    Coach,
}

#[derive(Default)]
pub enum State {
    #[default]
    Idle,
    Listening(Aim),
    Writing(u64, Aim),
    Review(String),
    /// The coach has the question.
    Thinking(u64, String),
    Answered(String),
}

#[derive(Default)]
pub struct Dictation {
    pub state: State,
    /// Tells the answer asked for from one given up on.
    pub asked: u64,
    /// The line to the bridge, kept while its settings are the same.
    line: Option<(Bridge, Client)>,
    /// What is waiting on the line; ended when it is given up.
    pub waiting: Option<tokio::task::AbortHandle>,
    /// The program reading an answer out.
    pub player: Option<std::process::Child>,
    note: Option<(String, f64)>,
}

impl Dictation {
    pub fn name(&self) -> &'static str {
        match self.state {
            State::Idle => "idle",
            State::Listening(_) => "listening",
            State::Writing(..) => "writing",
            State::Review(_) => "review",
            State::Thinking(..) => "thinking",
            State::Answered(_) => "answered",
        }
    }

    pub fn say(&mut self, note: impl Into<String>, now: f64) {
        self.note = Some((note.into(), now + NOTE_S));
    }
}

/// What came back from another thread.
#[derive(Debug)]
pub enum Done {
    Heard(u64, Result<String, String>),
    Typed(Result<(), String>),
    Answered(u64, Result<String, String>),
    /// The answer's sound.
    Voiced(u64, Result<Vec<u8>, String>),
}

#[derive(Clone, Copy)]
enum Key {
    Dictate,
    Enter,
    Ask,
    Finish,
    Type,
    Cancel,
}

fn keys(state: &State, coach: &str) -> Vec<(Key, String)> {
    let fixed: &[(Key, &str)] = match state {
        State::Idle => &[(Key::Dictate, "Dictate"), (Key::Enter, "Enter")],
        State::Listening(Aim::Typing) => &[(Key::Finish, "Done"), (Key::Cancel, "Cancel")],
        State::Listening(Aim::Coach) => &[(Key::Finish, "Send"), (Key::Cancel, "Cancel")],
        State::Writing(..) | State::Thinking(..) => &[(Key::Cancel, "Cancel")],
        State::Review(_) => &[(Key::Type, "Type it"), (Key::Dictate, "Again"), (Key::Cancel, "Discard")],
        State::Answered(_) => &[(Key::Ask, "Ask again"), (Key::Cancel, "Close")],
    };
    let mut keys: Vec<_> = fixed.iter().map(|&(key, label)| (key, label.to_owned())).collect();
    if matches!(state, State::Idle) && !coach.is_empty() {
        keys.push((Key::Ask, format!("Ask {coach}")));
    }
    keys
}

/// The bridge the settings name, if they name one.
pub fn bridge(config: &Config, config_path: &Path) -> Result<Bridge> {
    let settings = &config.dictation;
    anyhow::ensure!(!settings.url.is_empty(), "dictation.url is not set");
    let token = token_path(config_path);
    let token = std::fs::read_to_string(&token).with_context(|| format!("reading {}", token.display()))?;
    Ok(Bridge { url: settings.url.clone(), token: token.trim().to_owned(), endpoint: settings.endpoint.clone() })
}

fn token_path(config_path: &Path) -> PathBuf {
    config_path.with_file_name(TOKEN_FILE)
}

/// `--transcribe FILE`: a 16 kHz mono WAV file through the bridge, to check the way to it.
pub fn transcribe_file(config: &Config, config_path: &Path, file: &Path) -> Result<String> {
    let bytes = std::fs::read(file).with_context(|| format!("reading {}", file.display()))?;
    let pcm = bytes.get(44..).context("not a WAV file")?;
    let bridge = bridge(config, config_path)?;
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    runtime.block_on(async {
        let endpoint = bridge.endpoint.clone();
        let (client, line) = Client::new(bridge);
        tokio::spawn(line);
        client.transcribe(&endpoint, pcm, ANSWER_WITHIN).await
    })
}

impl App {
    /// The coach's name, empty while there is none to ask.
    fn coach(&self) -> &str {
        if self.config.coach.program.is_empty() {
            ""
        } else {
            &self.config.coach.name
        }
    }

    /// The dictation row's buttons; none while no bridge is set.
    pub fn dictation_buttons(&self) -> Vec<MenuButton> {
        if self.config.dictation.url.is_empty() {
            return Vec::new();
        }
        keys(&self.dictation.state, self.coach())
            .into_iter()
            .enumerate()
            .map(|(k, (key, label))| MenuButton {
                label,
                on: matches!(key, Key::Finish | Key::Type),
                hover: self.menu_hover == Some(Press::Dictate(k)),
            })
            .collect()
    }

    pub fn dictation_lines(&self, now: f64) -> Vec<String> {
        match &self.dictation.state {
            State::Listening(aim) if self.link.recording_has_sound() => {
                let button = if *aim == Aim::Coach { "Send" } else { "Done" };
                vec![format!("Speak, then press {button}.")]
            }
            State::Listening(_) => vec!["Opening the microphone…".into()],
            State::Writing(..) => vec!["Writing it down…".into()],
            State::Review(text) => wrap(text),
            State::Thinking(_, question) => {
                let mut lines = wrap(&format!("You: {question}"));
                lines.truncate(3);
                lines.push(format!("{} is thinking…", self.config.coach.name));
                lines
            }
            State::Answered(answer) => wrap(answer),
            State::Idle => match &self.dictation.note {
                Some((note, until)) if now < *until => wrap(note),
                _ => Vec::new(),
            },
        }
    }

    pub fn press_dictate(&mut self, k: usize, now: f64) {
        let Some((key, _)) = keys(&self.dictation.state, self.coach()).into_iter().nth(k) else { return };
        self.dictation.note = None;
        match key {
            // The one recording there is belongs to the agent being spoken to.
            Key::Dictate | Key::Ask if self.link.chat.talking_to.is_some() => {
                self.dictation.say("Send to the agent first.", now);
            }
            Key::Dictate => self.listen(Aim::Typing),
            Key::Ask => self.listen(Aim::Coach),
            Key::Finish => self.write_down(now),
            Key::Cancel => {
                if matches!(self.dictation.state, State::Listening(_)) {
                    self.link.stop_recording();
                }
                self.give_up();
                self.dictation.state = State::Idle;
            }
            Key::Type => {
                if let State::Review(text) = std::mem::take(&mut self.dictation.state) {
                    self.deliver(move || comm_dictate::type_text(&text));
                }
            }
            Key::Enter => self.deliver(comm_dictate::press_enter),
        }
    }

    fn listen(&mut self, aim: Aim) {
        self.give_up();
        self.link.start_recording();
        self.dictation.state = State::Listening(aim);
    }

    /// Stops what is being waited for and what is being read out.
    pub fn give_up(&mut self) {
        if let Some(waiting) = self.dictation.waiting.take() {
            waiting.abort();
        }
        if let Some(mut player) = self.dictation.player.take() {
            let _ = player.kill();
            let _ = player.wait();
        }
    }

    /// The line to the bridge, opened anew if its settings changed.
    pub fn line(&mut self) -> Result<Client> {
        let bridge = bridge(&self.config, self.watcher.path())?;
        match &self.dictation.line {
            Some((was, client)) if *was == bridge => Ok(client.clone()),
            _ => {
                let (client, line) = Client::new(bridge.clone());
                self.link.spawn(line);
                self.dictation.line = Some((bridge, client.clone()));
                Ok(client)
            }
        }
    }

    fn write_down(&mut self, now: f64) {
        let State::Listening(aim) = self.dictation.state else { return };
        let pcm = self.link.stop_recording();
        self.dictation.state = State::Idle;
        if pcm.len() < TOO_SHORT {
            return self.dictation.say("Too short.", now);
        }
        let client = match self.line() {
            Ok(client) => client,
            Err(error) => return self.dictation.say(format!("{error:#}"), now),
        };
        let endpoint = self.config.dictation.endpoint.clone();
        self.dictation.asked += 1;
        let asked = self.dictation.asked;
        self.dictation.state = State::Writing(asked, aim);
        let wake = self.wake.clone();
        self.dictation.waiting = Some(self.link.spawn(async move {
            let heard = client.transcribe(&endpoint, &pcm, ANSWER_WITHIN).await.map_err(|e| format!("{e:#}"));
            let _ = wake.send(Wake::Dictation(Done::Heard(asked, heard)));
        }));
    }

    /// Typing waits on the compositor, so it has a thread of its own.
    fn deliver(&self, what: impl FnOnce() -> Result<()> + Send + 'static) {
        let wake = self.wake.clone();
        std::thread::spawn(move || {
            let done = what().map_err(|e| format!("{e:#}"));
            let _ = wake.send(Wake::Dictation(Done::Typed(done)));
        });
    }

    pub fn dictated(&mut self, done: Done, now: f64) {
        match done {
            Done::Heard(asked, heard) => {
                let State::Writing(waiting, aim) = self.dictation.state else { return };
                if waiting != asked {
                    return;
                }
                self.dictation.state = State::Idle;
                match heard {
                    Ok(text) if text.is_empty() => self.dictation.say("Nothing was heard.", now),
                    Ok(text) if aim == Aim::Coach => self.ask_coach(text, now),
                    Ok(text) => self.dictation.state = State::Review(text),
                    Err(error) => {
                        log::warn!("dictation: {error}");
                        self.dictation.say(format!("Not written: {error}"), now);
                    }
                }
            }
            Done::Typed(Ok(())) => self.dictation.say("Typed.", now),
            Done::Typed(Err(error)) => {
                log::warn!("dictation: not typed: {error}");
                self.dictation.say(format!("Not typed: {error}"), now);
            }
            Done::Answered(asked, answer) => self.coach_answered(asked, answer, now),
            Done::Voiced(asked, sound) => self.coach_voiced(asked, sound, now),
        }
    }
}
