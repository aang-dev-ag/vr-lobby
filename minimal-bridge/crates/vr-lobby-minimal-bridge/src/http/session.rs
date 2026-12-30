//! One connection of `/minimal/v1`: the handshake, the one page at a time, and which feature
//! gets each frame.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use vr_lobby_minimal_bridge_proto::{
    BridgeFrame, CLOSE_PROTOCOL, CLOSE_REPLACED, Manifest, PROTOCOL_NAME, PROTOCOL_VERSION,
    PageFrame,
};

use super::{App, Features};
use crate::contracts::{FeatureSeam, FrameSink, Refusal, locked};
use crate::mcp::MAX_BODY_BYTES;

/// The largest frame of the page: the largest MCP message, and room for its envelope.
pub const MAX_FRAME_BYTES: usize = MAX_BODY_BYTES + 256 * 1024;
/// The oldest version that is spoken: one back, and never below the first.
const OLDEST_VERSION: u32 = if PROTOCOL_VERSION > 1 {
    PROTOCOL_VERSION - 1
} else {
    1
};
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
/// A page that takes this long for one frame is gone.
const SEND_TIMEOUT: Duration = Duration::from_secs(30);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(1);
const SINK_CAPACITY: usize = 256;

struct Current {
    generation: u64,
    replaced: oneshot::Sender<()>,
}

#[derive(Default)]
struct Slot {
    generations: u64,
    current: Option<Current>,
}

/// Which connection is the page's. The features are told under one lock, so that the end of an
/// old connection never reaches them after the start of a new one.
pub(super) struct Sessions {
    features: Features,
    manifest: Manifest,
    slot: Mutex<Slot>,
}

impl Sessions {
    pub(super) fn new(features: Features, manifest: Manifest) -> Self {
        Self {
            features,
            manifest,
            slot: Mutex::default(),
        }
    }

    fn slot(&self) -> MutexGuard<'_, Slot> {
        locked(&self.slot)
    }

    fn seams(&self) -> [&Arc<dyn FeatureSeam>; 5] {
        let f = &self.features;
        [&f.exec, &f.mcp, &f.endpoints, &f.optional, &f.video]
    }

    fn seam(&self, frame: &PageFrame) -> Option<&Arc<dyn FeatureSeam>> {
        use PageFrame as F;
        let f = &self.features;
        Some(match frame {
            F::Hello { .. } => return None,
            F::ExecSpawn { .. }
            | F::ExecAttach { .. }
            | F::ExecWrite { .. }
            | F::ExecWriteBytes { .. }
            | F::ExecResize { .. }
            | F::ExecClose { .. }
            | F::ExecList { .. }
            | F::ExecRun { .. } => &f.exec,
            F::McpResponse { .. } | F::McpNotifyClient { .. } => &f.mcp,
            F::HttpRequest { .. } | F::StreamOpen { .. } | F::StreamClose { .. } => &f.endpoints,
            F::VideoStart { .. }
            | F::VideoAnswer { .. }
            | F::VideoKeyframe { .. }
            | F::VideoStop { .. }
            | F::VideoPointer { .. }
            | F::VideoKeyboard { .. }
            | F::VideoApps { .. }
            | F::VideoTouch { .. }
            | F::VideoGamepad { .. } => &f.video,
            F::WebFetch { .. } | F::UrlOpen { .. } | F::FsRead { .. } | F::FsList { .. } => {
                &f.optional
            }
            // Told to every feature: whichever has that request gives it up.
            F::RequestCancel { .. } => return None,
        })
    }
}

impl App {
    fn page_gone(&self) {
        for seam in self.session.seams() {
            seam.page_disconnected();
        }
        self.state.streams.clear();
    }

    /// Makes this connection the page's, ending the one before.
    fn attach(&self, sink: FrameSink) -> (u64, oneshot::Receiver<()>) {
        let (replaced, was_replaced) = oneshot::channel();
        let mut slot = self.session.slot();
        if let Some(old) = slot.current.take() {
            self.page_gone();
            // Fails when that connection is ending anyway.
            let _ = old.replaced.send(());
        }
        slot.generations += 1;
        let generation = slot.generations;
        slot.current = Some(Current {
            generation,
            replaced,
        });
        for seam in self.session.seams() {
            seam.page_connected(sink.clone());
        }
        (generation, was_replaced)
    }

    fn detach(&self, generation: u64) {
        let mut slot = self.session.slot();
        if slot.current.as_ref().map(|c| c.generation) == Some(generation) {
            slot.current = None;
            self.page_gone();
        }
    }

    /// Gives a frame to its feature, and the answer to send where it was refused.
    fn dispatch(&self, generation: u64, text: &str) -> Option<BridgeFrame> {
        let raw: Value = serde_json::from_str(text).unwrap_or(Value::Null);
        let req_id = raw
            .get("req_id")
            .and_then(Value::as_u64)
            .and_then(|id| u32::try_from(id).ok());
        let refused = |code, message: &'static str| Some(Refusal::new(code, message).frame(req_id));
        // The parser's own message would repeat parts of the frame.
        let Ok(frame) = serde_json::from_value::<PageFrame>(raw) else {
            return refused("invalid", "not a frame of this protocol");
        };
        let slot = self.session.slot();
        if slot.current.as_ref().map(|c| c.generation) != Some(generation) {
            return None;
        }
        if let PageFrame::RequestCancel { req_id } = frame {
            for seam in self.session.seams() {
                seam.cancel(req_id);
            }
            return None;
        }
        let Some(seam) = self.session.seam(&frame) else {
            return refused("invalid", "hello is the first frame only");
        };
        match seam.page_frame(frame) {
            Ok(()) => None,
            // A feature that says why keeps its code.
            Err(error) => Some(match error.downcast::<Refusal>() {
                Ok(refusal) => refusal.frame(req_id),
                Err(error) => Refusal::new("failed", error.to_string()).frame(req_id),
            }),
        }
    }
}

pub(super) async fn close(mut socket: WebSocket, code: u16, reason: &'static str) {
    let frame = CloseFrame {
        code,
        reason: reason.into(),
    };
    let closing = async {
        if socket.send(Message::Close(Some(frame))).await.is_ok() {
            // Until the other end has answered, or the code may be lost.
            while let Some(Ok(_)) = socket.recv().await {}
        }
    };
    // A peer that does not answer is dropped.
    let _ = tokio::time::timeout(CLOSE_TIMEOUT, closing).await;
}

async fn send(socket: &mut WebSocket, frame: &BridgeFrame) -> anyhow::Result<()> {
    let text = serde_json::to_string(frame)?;
    tokio::time::timeout(SEND_TIMEOUT, socket.send(Message::Text(text.into()))).await??;
    Ok(())
}

/// The version of the connection, from the page's first frame.
async fn hello(socket: &mut WebSocket) -> Option<u32> {
    let first = async {
        loop {
            match socket.recv().await?.ok()? {
                Message::Ping(_) | Message::Pong(_) => {}
                message => return Some(message),
            }
        }
    };
    let Ok(Some(Message::Text(text))) = tokio::time::timeout(HELLO_TIMEOUT, first).await else {
        return None;
    };
    match serde_json::from_str(text.as_str()).ok()? {
        PageFrame::Hello {
            protocol, version, ..
        } if protocol == PROTOCOL_NAME && version >= OLDEST_VERSION => {
            Some(version.min(PROTOCOL_VERSION))
        }
        _ => None,
    }
}

pub(super) async fn run(app: Arc<App>, mut socket: WebSocket) {
    let Some(version) = hello(&mut socket).await else {
        let reason = "no hello of minimal/v1: update the lobby page or the bridge";
        return close(socket, CLOSE_PROTOCOL, reason).await;
    };
    let welcome = BridgeFrame::Welcome {
        protocol: PROTOCOL_NAME.to_owned(),
        version,
        server_version: env!("CARGO_PKG_VERSION").to_owned(),
        manifest: app.session.manifest.clone().for_version(version),
    };
    if send(&mut socket, &welcome).await.is_err() {
        return;
    }
    let (sink, mut frames) = mpsc::channel(SINK_CAPACITY);
    let (generation, mut replaced) = app.attach(sink);
    loop {
        let sent = tokio::select! {
            biased;
            _ = &mut replaced => {
                return close(socket, CLOSE_REPLACED, "another lobby page connected").await;
            }
            Some(frame) = frames.recv() => send(&mut socket, &frame).await,
            message = socket.recv() => {
                let answer = match message {
                    Some(Ok(Message::Text(text))) => app.dispatch(generation, text.as_str()),
                    Some(Ok(Message::Binary(_))) => {
                        Some(Refusal::new("invalid", "frames are text").frame(None))
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => None,
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                };
                match answer {
                    Some(answer) => send(&mut socket, &answer).await,
                    None => Ok(()),
                }
            }
        };
        if sent.is_err() {
            break;
        }
    }
    app.detach(generation);
}
