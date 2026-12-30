//! Supervises the Moonlight sidecar and forwards its picture and the input
//! (protocol/minimal-bridge-v1.md §4.6 and §7).
//!
//! The configuration says which hosts there are and which may be controlled. What a stream looks
//! like comes from the page, with `video.start`.

mod forwarder;
pub mod h264;
mod held;
pub mod input;
mod listener;
pub mod peer;
pub mod sidecar;
mod socket;

use std::borrow::Cow;
use std::sync::Arc;

use anyhow::{Context, Result};
use tokio::sync::mpsc;
use vr_lobby_minimal_bridge_proto::{BridgeFrame, PageFrame};

use crate::contracts::{BridgeState, FeatureSeam, FrameSink};
use forwarder::Forwarder;
use sidecar::{Launch, StreamParams};

pub use crate::contracts::Refusal as Refused;

fn refused(code: &'static str, message: impl Into<Cow<'static, str>>) -> anyhow::Error {
    Refused::new(code, message).into()
}

/// What starting the sidecar for `host` takes.
fn launch(state: &BridgeState, host: &str) -> Result<Launch> {
    let video = &state.config.features.video;
    // `config::load` has made it absolute, and given it where none was configured.
    let identities = video.identities_dir.clone();
    let identities = identities.context("features.video.identities_dir is not set")?;
    Ok(Launch {
        program: sidecar::program(video.executable.as_deref()),
        identities,
        host: host.to_owned(),
        stripped_env: state.secrets.env_secret_names(),
    })
}

pub struct VideoFeature {
    pub state: BridgeState,
    forwarder: Arc<Forwarder>,
}

impl VideoFeature {
    pub fn new(state: BridgeState) -> Self {
        let forwarder = Forwarder::new(state.clone());
        let video = &state.config.features.video;
        for source in video.sources.iter().filter(|_| video.enabled) {
            state.video_sockets.register(
                source.id.clone(),
                Arc::new(socket::SocketHandler {
                    forwarder: Arc::downgrade(&forwarder),
                    source_id: source.id.clone(),
                }),
            );
        }
        Self { state, forwarder }
    }
}

impl FeatureSeam for VideoFeature {
    /// Must be called within the server's runtime.
    fn page_connected(&self, sink: FrameSink) {
        // The sink is bounded and nothing here may wait: a task of its own keeps the order.
        let (page, mut frames) = mpsc::unbounded_channel::<BridgeFrame>();
        tokio::spawn(async move {
            while let Some(frame) = frames.recv().await {
                if sink.send(frame).await.is_err() {
                    return;
                }
            }
        });
        self.forwarder.connected(page);
    }

    fn page_frame(&self, frame: PageFrame) -> Result<()> {
        if !self.state.config.features.video.enabled {
            return Err(refused("disabled", "video is not enabled"));
        }
        let forwarder = &self.forwarder;
        match frame {
            PageFrame::VideoStart {
                source_id,
                width,
                height,
                fps,
                bitrate_kbps,
                app,
                audio,
                codec,
                mute_host_audio,
                quit_on_stop,
            } => forwarder.start(
                &source_id,
                StreamParams {
                    width,
                    height,
                    fps,
                    bitrate_kbps,
                    app,
                    audio: audio.unwrap_or(false),
                    codec: codec.unwrap_or_default(),
                    mute_host_audio: mute_host_audio.unwrap_or(false),
                    quit_on_stop: quit_on_stop.unwrap_or(false),
                },
            ),
            PageFrame::VideoApps { req_id, source_id } => forwarder.apps(req_id, &source_id),
            PageFrame::VideoTouch { source_id, input } => forwarder.touch(&source_id, input),
            PageFrame::VideoGamepad { source_id, input } => forwarder.gamepad(&source_id, input),
            PageFrame::VideoAnswer { source_id, sdp } => forwarder.answer(&source_id, sdp),
            PageFrame::VideoKeyframe { source_id } => forwarder.keyframe(&source_id),
            PageFrame::VideoStop { source_id } => forwarder.stop(&source_id),
            PageFrame::VideoPointer { source_id, input } => forwarder.pointer(&source_id, input),
            PageFrame::VideoKeyboard { source_id, input } => forwarder.keyboard(&source_id, input),
            _ => Err(refused("invalid", "not a video frame")),
        }
    }

    fn page_disconnected(&self) {
        self.forwarder.disconnected();
    }
}

/// The `video pair|info|apps` commands of the terminal.
#[derive(Debug, Clone, PartialEq, Eq, clap::Subcommand)]
pub enum VideoCommand {
    Pair { source_id: String },
    Info { source_id: String },
    Apps { source_id: String },
}

/// Runs the sidecar with this terminal: what it prints and asks is the user's.
pub fn run_command(state: &BridgeState, command: VideoCommand) -> Result<()> {
    let (what, id) = match &command {
        VideoCommand::Pair { source_id } => ("pair", source_id),
        VideoCommand::Info { source_id } => ("info", source_id),
        VideoCommand::Apps { source_id } => ("apps", source_id),
    };
    let mut sources = state.config.features.video.sources.iter();
    let source = sources.find(|s| &s.id == id);
    let host = &source
        .with_context(|| format!("config.toml has no video source \"{id}\""))?
        .host;
    let launch = launch(state, host)?;
    let mut program = std::process::Command::new(&launch.program);
    program.args(sidecar::terminal_arguments(&launch.identities, what, host));
    for name in &launch.stripped_env {
        program.env_remove(name);
    }
    let status = program
        .status()
        .with_context(|| format!("cannot run {}", launch.program.display()))?;
    anyhow::ensure!(status.success(), "{what} failed ({status})");
    Ok(())
}
