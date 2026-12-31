//! The microphone to the friend, the friend to the headset's ears. A thread of its own, so that no overlay work delays
//! a voice packet. PipeWire, Opus and OpenAL are the `vr-lobby-voice` crate of the native room client.

#[cfg(target_os = "linux")]
mod engine;
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod gate;
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod jitter;
#[cfg(target_os = "linux")]
mod playout;
pub mod seats;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use comm_lobby::LobbyCommand;
use tokio::sync::mpsc::UnboundedSender;

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) enum VoiceIn {
    /// Where the microphone goes.
    Lobby(UnboundedSender<LobbyCommand>),
    /// One Opus packet of the friend, with its number in the stream.
    Friend(u64, Vec<u8>),
    Muted(bool),
    /// Where the listener is and where the friend speaks from, in the room.
    Ears(seats::Ears),
    /// The friend arrived (`true`) or left.
    Earcon(bool),
    #[cfg(target_os = "linux")]
    Pipewire(vr_lobby_voice::PwEvent),
    Stop,
}

/// What the rest of the app reads of the audio.
#[derive(Default)]
pub(crate) struct Heard {
    pub talking: AtomicBool,
    /// The microphone's samples while an agent is spoken to (16 kHz, 16 bit); none of it reaches the friend.
    pub recording: Mutex<Option<Vec<u8>>>,
    /// Why there is no sound or no microphone; empty when fine.
    pub problem: Mutex<String>,
}

impl Heard {
    fn say(&self, problem: impl Into<String>) {
        if let Ok(mut text) = self.problem.lock() {
            *text = problem.into();
        }
    }
}

pub struct Voice {
    tx: Sender<VoiceIn>,
    heard: Arc<Heard>,
    thread: Option<JoinHandle<()>>,
}

/// Hands the audio thread the friend's packets from another thread.
#[derive(Clone)]
pub struct VoiceSender(Sender<VoiceIn>);

impl VoiceSender {
    pub fn friend(&self, number: u64, packet: Vec<u8>) {
        let _ = self.0.send(VoiceIn::Friend(number, packet));
    }
}

impl Voice {
    pub fn start() -> Voice {
        let (tx, rx) = mpsc::channel();
        let heard = Arc::new(Heard::default());
        let shared = heard.clone();
        let again = tx.clone();
        let thread = std::thread::Builder::new()
            .name("comm-voice".into())
            .spawn(move || {
                #[cfg(target_os = "linux")]
                engine::run(rx, again, &shared);
                #[cfg(not(target_os = "linux"))]
                {
                    drop(again);
                    shared.say("no audio on this system");
                    for message in rx {
                        if matches!(message, VoiceIn::Stop) {
                            break;
                        }
                    }
                }
            })
            .map_err(|error| log::error!("voice: no thread: {error}"))
            .ok();
        Voice { tx, heard, thread }
    }

    pub fn sender(&self) -> VoiceSender {
        VoiceSender(self.tx.clone())
    }

    pub fn send_to(&self, lobby: UnboundedSender<LobbyCommand>) {
        let _ = self.tx.send(VoiceIn::Lobby(lobby));
    }

    pub fn set_muted(&self, muted: bool) {
        let _ = self.tx.send(VoiceIn::Muted(muted));
    }

    pub fn ears(&self, ears: seats::Ears) {
        let _ = self.tx.send(VoiceIn::Ears(ears));
    }

    pub fn earcon(&self, arrived: bool) {
        let _ = self.tx.send(VoiceIn::Earcon(arrived));
    }

    pub fn start_recording(&self) {
        if let Ok(mut recording) = self.heard.recording.lock() {
            *recording = Some(Vec::new());
        }
    }

    /// What was said since [`Voice::start_recording`].
    pub fn stop_recording(&self) -> Vec<u8> {
        self.heard.recording.lock().ok().and_then(|mut r| r.take()).unwrap_or_default()
    }

    pub fn recording_has_sound(&self) -> bool {
        self.heard.recording.lock().is_ok_and(|r| r.as_ref().is_some_and(|pcm| !pcm.is_empty()))
    }

    pub fn talking(&self) -> bool {
        self.heard.talking.load(Ordering::Relaxed)
    }

    pub fn problem(&self) -> String {
        self.heard.problem.lock().map(|p| p.clone()).unwrap_or_default()
    }
}

impl Drop for Voice {
    fn drop(&mut self) {
        let _ = self.tx.send(VoiceIn::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}
