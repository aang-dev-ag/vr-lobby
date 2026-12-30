//! One configured source: its stream, who watches it, and what the page holds down on it.

use tokio::task::JoinHandle;
use vr_lobby_minimal_bridge_proto::{BridgeFrame, VideoStreamState};
use vr_lobby_proto::ipc::DaemonToSidecar;

use super::stream::{Live, Stream};
use crate::contracts::VideoSourceConfig;
use crate::video::held::Held;
use crate::video::peer::Peer;

pub(super) struct Source {
    pub(super) config: VideoSourceConfig,
    pub(super) state: VideoStreamState,
    pub(super) detail: Option<String>,
    pub(super) stream: Option<Stream>,
    /// The sidecar that was told to end; the next one waits for it, as the host has one session.
    pub(super) leaving: Option<JoinHandle<()>>,
    /// Viewers of the WebCodecs socket.
    pub(super) sockets: usize,
    /// The page's WebRTC connection, and which one it is. Empty while its offer is made.
    pub(super) peer: Option<(u64, Option<Peer>)>,
    pub(super) held: Held,
}

impl Source {
    pub(super) fn new(config: VideoSourceConfig) -> Self {
        Self {
            config,
            state: VideoStreamState::Idle,
            detail: None,
            stream: None,
            leaving: None,
            sockets: 0,
            peer: None,
            held: Held::default(),
        }
    }

    /// What the stream is, as far as the configuration lets the page use it.
    pub(super) fn takes(&self) -> Option<Live> {
        let live = self.stream.as_ref().and_then(|s| s.live)?;
        let may = self.config.control;
        Some(Live {
            pointer: may && live.pointer,
            keyboard: may && live.keyboard,
            touch: may && live.touch,
            gamepad: may && live.gamepad,
            ..live
        })
    }

    pub(super) fn described(&self) -> BridgeFrame {
        let live = self.takes();
        BridgeFrame::VideoState {
            source_id: self.config.id.clone(),
            state: self.state,
            detail: self.detail.clone(),
            width: live.map(|l| l.width),
            height: live.map(|l| l.height),
            fps: live.map(|l| l.fps),
            pointer: live.is_some_and(|l| l.pointer),
            keyboard: live.is_some_and(|l| l.keyboard),
            audio: live.map(|l| l.audio),
            touch: live.map(|l| l.touch),
            gamepad: live.map(|l| l.gamepad),
        }
    }

    pub(super) fn send_input(&mut self, input: DaemonToSidecar) {
        if let Some(stream) = &self.stream {
            self.held.note(&input);
            // A sidecar that is ending takes nothing more.
            let _ = stream.input.send(input);
        }
    }

    /// The page stops watching: nothing it held stays down.
    pub(super) fn drop_peer(&mut self) {
        self.peer = None;
        for input in self.held.release() {
            self.send_input(input);
        }
    }

    /// Ends the sidecar. False if none ran.
    pub(super) fn halt(&mut self) -> bool {
        self.drop_peer();
        let Some(stream) = self.stream.take() else {
            return false;
        };
        stream.stop.cancel();
        self.leaving = Some(stream.task);
        self.state = VideoStreamState::Idle;
        self.detail = None;
        true
    }
}
