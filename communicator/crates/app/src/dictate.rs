//! Dictation from the wrist: record, have the Mac write it down, look at it, type it into the app in front.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result};
use comm_dictate::Bridge;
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

#[derive(Default)]
enum State {
    #[default]
    Idle,
    Listening,
    Writing(u64),
    Review(String),
}

#[derive(Default)]
pub struct Dictation {
    state: State,
    /// Tells the answer asked for from one given up on.
    asked: u64,
    note: Option<(String, f64)>,
}

impl Dictation {
    pub fn name(&self) -> &'static str {
        match self.state {
            State::Idle => "idle",
            State::Listening => "listening",
            State::Writing(_) => "writing",
            State::Review(_) => "review",
        }
    }

    fn say(&mut self, note: impl Into<String>, now: f64) {
        self.note = Some((note.into(), now + NOTE_S));
    }
}

/// What came back from another thread.
#[derive(Debug)]
pub enum Done {
    Heard(u64, Result<String, String>),
    Typed(Result<(), String>),
}

#[derive(Clone, Copy)]
enum Key {
    Dictate,
    Enter,
    Finish,
    Type,
    Cancel,
}

fn keys(state: &State) -> &'static [(Key, &'static str)] {
    match state {
        State::Idle => &[(Key::Dictate, "Dictate"), (Key::Enter, "Enter")],
        State::Listening => &[(Key::Finish, "Done"), (Key::Cancel, "Cancel")],
        State::Writing(_) => &[(Key::Cancel, "Cancel")],
        State::Review(_) => &[(Key::Type, "Type it"), (Key::Dictate, "Again"), (Key::Cancel, "Discard")],
    }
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
    runtime.block_on(comm_dictate::transcribe(&bridge, pcm, ANSWER_WITHIN))
}

impl App {
    /// The dictation row's buttons; none while no bridge is set.
    pub fn dictation_buttons(&self) -> Vec<MenuButton> {
        if self.config.dictation.url.is_empty() {
            return Vec::new();
        }
        keys(&self.dictation.state)
            .iter()
            .enumerate()
            .map(|(k, &(key, label))| MenuButton {
                label: label.into(),
                on: matches!(key, Key::Finish | Key::Type),
                hover: self.menu_hover == Some(Press::Dictate(k)),
            })
            .collect()
    }

    pub fn dictation_lines(&self, now: f64) -> Vec<String> {
        match &self.dictation.state {
            State::Listening if self.link.recording_has_sound() => vec!["Speak, then press Done.".into()],
            State::Listening => vec!["Opening the microphone…".into()],
            State::Writing(_) => vec!["Writing it down…".into()],
            State::Review(text) => wrap(text),
            State::Idle => match &self.dictation.note {
                Some((note, until)) if now < *until => wrap(note),
                _ => Vec::new(),
            },
        }
    }

    pub fn press_dictate(&mut self, k: usize, now: f64) {
        let Some(&(key, _)) = keys(&self.dictation.state).get(k) else { return };
        self.dictation.note = None;
        match key {
            // The one recording there is belongs to the agent being spoken to.
            Key::Dictate if self.link.chat.talking_to.is_some() => self.dictation.say("Send to the agent first.", now),
            Key::Dictate => {
                self.link.start_recording();
                self.dictation.state = State::Listening;
            }
            Key::Finish => self.write_down(now),
            Key::Cancel => {
                if matches!(self.dictation.state, State::Listening) {
                    self.link.stop_recording();
                }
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

    fn write_down(&mut self, now: f64) {
        let pcm = self.link.stop_recording();
        self.dictation.state = State::Idle;
        if pcm.len() < TOO_SHORT {
            return self.dictation.say("Too short.", now);
        }
        let bridge = match bridge(&self.config, self.watcher.path()) {
            Ok(bridge) => bridge,
            Err(error) => return self.dictation.say(format!("{error:#}"), now),
        };
        self.dictation.asked += 1;
        let asked = self.dictation.asked;
        self.dictation.state = State::Writing(asked);
        let wake = self.wake.clone();
        self.link.spawn(async move {
            let heard = comm_dictate::transcribe(&bridge, &pcm, ANSWER_WITHIN).await.map_err(|e| format!("{e:#}"));
            let _ = wake.send(Wake::Dictation(Done::Heard(asked, heard)));
        });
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
                if !matches!(self.dictation.state, State::Writing(waiting) if waiting == asked) {
                    return;
                }
                self.dictation.state = State::Idle;
                match heard {
                    Ok(text) if text.is_empty() => self.dictation.say("Nothing was heard.", now),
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
        }
    }
}
