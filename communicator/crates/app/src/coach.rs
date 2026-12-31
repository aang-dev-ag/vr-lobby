//! The coach on the wrist: an agent on the computer the dictation bridge is on. What was said goes to it, its answer
//! is shown and, with a voice endpoint, read out.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result};
use comm_dictate::Client;
use comm_panel::config::Config;

use crate::app::App;
use crate::dictate::{bridge, Done, State};
use crate::wake::Wake;

/// An agent looks things up before it answers.
const ANSWER_WITHIN: Duration = Duration::from_secs(180);
const VOICE_WITHIN: Duration = Duration::from_secs(60);
/// No answer is read out beyond this; it was asked to be a few sentences.
const SPOKEN_CHARS: usize = 600;

fn spoken(answer: &str) -> String {
    answer.chars().take(SPOKEN_CHARS).collect()
}

fn voice_file() -> PathBuf {
    let dir = std::env::var_os("XDG_RUNTIME_DIR").map_or_else(std::env::temp_dir, PathBuf::from);
    dir.join("frame-communicator-coach.wav")
}

/// `--ask TEXT`: a question through the bridge, to check the way to the coach and its voice.
pub fn ask_once(config: &Config, config_path: &Path, text: &str) -> Result<()> {
    let coach = config.coach.clone();
    anyhow::ensure!(!coach.program.is_empty(), "coach.program is not set");
    let bridge = bridge(config, config_path)?;
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    runtime.block_on(async {
        let (client, line) = Client::new(bridge);
        tokio::spawn(line);
        let answer = client.ask(&coach.program, text, ANSWER_WITHIN).await?;
        println!("{answer}");
        if !coach.tts.is_empty() {
            let sound = client.speak(&coach.tts, &coach.voice, &spoken(&answer), VOICE_WITHIN).await?;
            println!("voice: {} bytes", sound.len());
        }
        Ok(())
    })
}

impl App {
    pub fn ask_coach(&mut self, question: String, now: f64) {
        let client = match self.line() {
            Ok(client) => client,
            Err(error) => return self.dictation.say(format!("{error:#}"), now),
        };
        let coach = self.config.coach.clone();
        self.dictation.asked += 1;
        let asked = self.dictation.asked;
        self.dictation.state = State::Thinking(asked, question.clone());
        let wake = self.wake.clone();
        self.dictation.waiting = Some(self.link.spawn(async move {
            let answer = client.ask(&coach.program, &question, ANSWER_WITHIN).await.map_err(|e| format!("{e:#}"));
            let words = answer.as_ref().ok().map(|a| spoken(a)).filter(|a| !a.is_empty() && !coach.tts.is_empty());
            // The words show at once; their sound takes longer.
            let _ = wake.send(Wake::Dictation(Done::Answered(asked, answer)));
            if let Some(words) = words {
                let sound = client.speak(&coach.tts, &coach.voice, &words, VOICE_WITHIN).await;
                let _ = wake.send(Wake::Dictation(Done::Voiced(asked, sound.map_err(|e| format!("{e:#}")))));
            }
        }));
    }

    pub fn coach_answered(&mut self, asked: u64, answer: Result<String, String>, now: f64) {
        if !matches!(self.dictation.state, State::Thinking(waiting, _) if waiting == asked) {
            return;
        }
        self.dictation.state = State::Idle;
        match answer {
            Ok(text) if text.is_empty() => self.dictation.say("No answer.", now),
            Ok(text) => self.dictation.state = State::Answered(text),
            Err(error) => {
                log::warn!("coach: {error}");
                self.dictation.say(format!("No answer: {error}"), now);
            }
        }
    }

    pub fn coach_voiced(&mut self, asked: u64, sound: Result<Vec<u8>, String>, now: f64) {
        // Closed or asked anew in the meantime: not to be heard any more.
        if asked != self.dictation.asked || !matches!(self.dictation.state, State::Answered(_)) {
            return;
        }
        if let Err(error) = sound.map_err(anyhow::Error::msg).and_then(|sound| self.play(&sound)) {
            log::warn!("coach: not read out: {error:#}");
            self.dictation.say("Not read out.", now);
        }
    }

    /// Plays on the headset's default output, beside whatever the game plays there.
    fn play(&mut self, sound: &[u8]) -> Result<()> {
        let file = voice_file();
        std::fs::write(&file, sound).with_context(|| format!("writing {}", file.display()))?;
        let player = Command::new("pw-play").arg(&file).stdin(Stdio::null()).stdout(Stdio::null()).spawn();
        self.dictation.player = Some(player.context("starting pw-play")?);
        Ok(())
    }
}
