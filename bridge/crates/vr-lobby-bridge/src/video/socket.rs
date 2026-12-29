//! `/v2/video/ws`: the fallback for a browser that would rather decode itself (WebCodecs). A text
//! message says the codec, then each binary message is one picture: its time in microseconds
//! (u64, big endian), one byte that is 1 for a keyframe, and the picture in Annex B form.

use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket};
use serde_json::json;
use tokio::sync::broadcast::error::RecvError;

use super::h264::{self, AccessUnit};
use super::{Forwarder, Subscription};

fn frame(unit: &AccessUnit) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(9 + unit.data.len());
    bytes.extend_from_slice(&unit.pts_us.to_be_bytes());
    bytes.push(u8::from(unit.keyframe));
    bytes.extend_from_slice(&unit.data);
    bytes
}

async fn send(mut socket: WebSocket, subscription: Subscription) {
    // This socket carries pictures only.
    let Subscription {
        mut units,
        keyframes,
        sound: _,
    } = subscription;
    let mut codec: Option<String> = None;
    let mut waiting = true;
    loop {
        tokio::select! {
            unit = units.recv() => {
                let unit: Arc<AccessUnit> = match unit {
                    Ok(unit) => unit,
                    Err(RecvError::Lagged(_)) => {
                        waiting = true;
                        let _ = keyframes.try_send(());
                        continue;
                    }
                    Err(RecvError::Closed) => return,
                };
                if waiting && !unit.keyframe {
                    continue;
                }
                waiting = false;
                if unit.keyframe
                    && let Some(named) = h264::codec_string(&unit.data)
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

/// Serves one viewer of source `id` until it leaves.
pub async fn serve(forwarder: Arc<Forwarder>, id: String, mut socket: WebSocket) {
    match forwarder.watch(&id) {
        Ok((subscription, watching)) => {
            send(socket, subscription).await;
            drop(watching);
        }
        Err(error) => {
            let said = json!({ "type": "error", "message": error.to_string() }).to_string();
            let _ = socket.send(Message::Text(said.into())).await;
        }
    }
}
