//! `/minimal/v1/video/{source_id}`: for a page that decodes itself (WebCodecs). A text message
//! says the codec, then each binary message is one picture: its time in microseconds (u64, big
//! endian), one byte that is 1 for a keyframe, and the picture in Annex B form.

use std::sync::{Arc, Weak};

use axum::extract::ws::{Message, WebSocket};
use futures_util::future::BoxFuture;
use serde_json::json;
use tokio::sync::broadcast::error::RecvError;
use vr_lobby_minimal_bridge_proto::VideoCodec;

use super::forwarder::{Forwarder, Subscription};
use super::h264::{self, AccessUnit, KeyframeGate};
use crate::contracts::VideoSocketHandler;

/// The handler of one source. It holds the forwarder weakly: the forwarder's state holds the
/// registry that holds this.
pub(super) struct SocketHandler {
    pub forwarder: Weak<Forwarder>,
    pub source_id: String,
}

impl VideoSocketHandler for SocketHandler {
    fn accept(self: Arc<Self>, mut socket: WebSocket) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            let Some(forwarder) = self.forwarder.upgrade() else {
                return;
            };
            match forwarder.watch(&self.source_id) {
                Ok((subscription, watching)) => {
                    send(socket, subscription).await;
                    drop(watching);
                }
                Err(error) => {
                    let said = json!({ "type": "error", "message": error.to_string() });
                    let _ = socket.send(Message::Text(said.to_string().into())).await;
                }
            }
        })
    }
}

fn frame(unit: &AccessUnit) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(9 + unit.data.len());
    bytes.extend_from_slice(&unit.pts_us.to_be_bytes());
    bytes.push(u8::from(unit.keyframe));
    bytes.extend_from_slice(&unit.data);
    bytes
}

async fn send(mut socket: WebSocket, subscription: Subscription) {
    let Subscription {
        mut units,
        keyframes,
        codec: kind,
        ..
    } = subscription;
    let mut codec: Option<String> = None;
    let mut gate = KeyframeGate::default();
    loop {
        tokio::select! {
            unit = units.recv() => {
                let unit = match unit {
                    Ok(unit) => unit,
                    Err(RecvError::Lagged(_)) => {
                        gate.close();
                        let _ = keyframes.try_send(());
                        continue;
                    }
                    Err(RecvError::Closed) => return,
                };
                if !gate.admit(&unit) {
                    continue;
                }
                if unit.keyframe
                    && let Some(named) = match kind {
                        VideoCodec::H264 => h264::codec_string(&unit.data),
                        // Main profile at a level that covers every size the bridge asks for.
                        VideoCodec::H265 => Some("hev1.1.6.L183.B0".to_owned()),
                        VideoCodec::Av1 => Some("av01.0.16M.08".to_owned()),
                    }
                    && codec.as_ref() != Some(&named)
                {
                    let said = json!({ "type": "config", "codec": named }).to_string();
                    if socket.send(Message::Text(said.into())).await.is_err() {
                        return;
                    }
                    codec = Some(named);
                }
                if socket.send(Message::Binary(frame(&unit).into())).await.is_err() {
                    return;
                }
            }
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(text))) if text.as_str() == "keyframe" => {
                    let _ = keyframes.try_send(());
                }
                Some(Ok(Message::Close(_)) | Err(_)) | None => return,
                Some(Ok(_)) => {}
            },
        }
    }
}
