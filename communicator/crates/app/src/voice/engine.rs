//! Capture, encode, decode, play.

use std::sync::atomic::Ordering;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::Duration;

use comm_lobby::LobbyCommand;
use tokio::sync::mpsc::UnboundedSender;
use vr_lobby_voice::{
    default_handoff_config_path, load_or_create_handoff_config, start_pipewire_worker, OpusDecoder, OpusEncoder,
    PwEvent, SpatialPlayback,
};

use super::gate::Gate;
use super::playout::Playout;
use super::{Heard, VoiceIn};

const BITRATE: i32 = 40_000;
/// How often the speakers are looked at while the friend is heard.
const FEED_EVERY: Duration = Duration::from_millis(5);

struct Engine<'a> {
    heard: &'a Heard,
    lobby: Option<UnboundedSender<LobbyCommand>>,
    encoder: OpusEncoder,
    decoder: OpusDecoder,
    playback: Option<SpatialPlayback>,
    playout: Playout,
    gate: Gate,
    muted: bool,
    /// A game's own voice chat has the microphone.
    paused: bool,
}

/// A minute of 16 kHz, 16 bit.
const MAX_RECORDING: usize = 16_000 * 2 * 60;

/// 48 kHz down to the 16 kHz speech is written down at.
fn record(pcm: &mut Vec<u8>, samples: &[f32]) {
    for three in samples.as_chunks::<3>().0 {
        if pcm.len() >= MAX_RECORDING {
            return;
        }
        let mean = (three[0] + three[1] + three[2]) / 3.0;
        pcm.extend_from_slice(&((mean.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes());
    }
}

pub(super) fn run(rx: Receiver<VoiceIn>, tx: Sender<VoiceIn>, heard: &Heard) {
    let (encoder, decoder) = match (OpusEncoder::new_voip(BITRATE), OpusDecoder::new()) {
        (Ok(encoder), Ok(decoder)) => (encoder, decoder),
        (Err(error), _) | (_, Err(error)) => {
            log::error!("voice: no Opus: {error:#}");
            heard.say(format!("Opus: {error:#}"));
            return;
        }
    };
    let playback = SpatialPlayback::open()
        .inspect_err(|error| {
            log::error!("voice: no playback: {error:#}");
            heard.say(format!("no playback: {error:#}"));
        })
        .ok();
    let handoff = load_or_create_handoff_config(&default_handoff_config_path());
    let (worker, events) = start_pipewire_worker(handoff, true);
    let forward = std::thread::Builder::new().name("comm-voice-mic".into()).spawn(move || {
        while let Ok(event) = events.recv() {
            if tx.send(VoiceIn::Pipewire(event)).is_err() {
                break;
            }
        }
    });
    if let Err(error) = forward {
        log::error!("voice: no microphone thread: {error}");
        heard.say("no microphone");
    }
    let mut engine = Engine {
        heard,
        lobby: None,
        encoder,
        decoder,
        playback,
        playout: Playout::default(),
        gate: Gate::default(),
        muted: false,
        paused: false,
    };
    loop {
        let message = if engine.playout.idle() {
            rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
        } else {
            rx.recv_timeout(FEED_EVERY)
        };
        match message {
            Ok(VoiceIn::Stop) | Err(RecvTimeoutError::Disconnected) => break,
            Ok(message) => engine.take(message),
            Err(RecvTimeoutError::Timeout) => {}
        }
        if let Some(playback) = &mut engine.playback {
            engine.playout.feed(&mut engine.decoder, playback);
        }
    }
    heard.talking.store(false, Ordering::Relaxed);
    // The receiver goes first, so that the forwarder is not left waiting on it while the worker stops.
    drop(rx);
    drop(worker);
}

impl Engine<'_> {
    fn take(&mut self, message: VoiceIn) {
        match message {
            VoiceIn::Lobby(lobby) => self.lobby = Some(lobby),
            VoiceIn::Friend(number, packet) => {
                if !self.paused && self.playback.is_some() {
                    self.playout.push(number, packet);
                }
            }
            VoiceIn::Muted(muted) => self.muted = muted,
            VoiceIn::Ears(ears) => {
                if let Some(playback) = &mut self.playback {
                    playback.set_pose(ears.position, ears.forward, ears.up, ears.mouth);
                }
            }
            VoiceIn::Earcon(arrived) => {
                if let Some(playback) = &mut self.playback {
                    playback.play_earcon(arrived);
                }
            }
            VoiceIn::Pipewire(event) => self.pipewire(event),
            VoiceIn::Stop => {}
        }
    }

    fn pipewire(&mut self, event: PwEvent) {
        match event {
            PwEvent::MicFrame(samples) => self.mic(&samples),
            PwEvent::HandoffChanged(state) => {
                self.paused = state.paused;
                if state.paused {
                    self.playout.clear();
                }
                if let Some(playback) = &mut self.playback {
                    playback.set_silenced(state.paused);
                }
                let game = state.game_name.unwrap_or_default();
                let reason = state.reason.unwrap_or_default();
                self.heard.say(if state.paused { format!("{reason}: {game}") } else { String::new() });
            }
            PwEvent::AecUpdated { system_aec_active, .. } => {
                log::info!("voice: system echo cancelling is {}", if system_aec_active { "on" } else { "off" });
            }
            PwEvent::Status(status) => log::info!("voice: {status}"),
        }
    }

    fn mic(&mut self, samples: &[f32]) {
        if let Ok(mut recording) = self.heard.recording.lock() {
            if let Some(pcm) = recording.as_mut() {
                self.heard.talking.store(false, Ordering::Relaxed);
                record(pcm, samples);
                return;
            }
        }
        let live = !self.muted && !self.paused;
        let talking = self.gate.feed(samples) && live;
        self.heard.talking.store(talking, Ordering::Relaxed);
        let Some(lobby) = self.lobby.as_ref().filter(|_| live) else { return };
        let mut packet = [0u8; 4000];
        match self.encoder.encode_f32(samples, &mut packet) {
            Ok(length) => {
                let _ = lobby.send(LobbyCommand::Voice(packet[..length].to_vec()));
            }
            Err(error) => log::debug!("voice: not encoded: {error:#}"),
        }
    }
}
