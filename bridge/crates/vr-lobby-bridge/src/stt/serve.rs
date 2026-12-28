//! The two ways in: `WS /v1/listen` while the player speaks, and an OpenAI-compatible upload.

use std::sync::Arc;

use axum::extract::Multipart;
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use axum::http::StatusCode;
use futures_util::StreamExt;
use tokio::sync::mpsc;
use tokio_util::task::AbortOnDropHandle;
use vr_lobby_bridge_proto::stt::{ListenControl, ListenEvent};

use super::audio::{BYTES_PER_SECOND, read_wav};
use super::{Input, SttRouter};

const NOT_CONFIGURED: &str = "Speech is not set up: add [stt] to the bridge's config.toml.";

fn text(event: &ListenEvent) -> Message {
    Message::Text(serde_json::to_string(event).unwrap_or_default().into())
}

async fn close(socket: &mut WebSocket, reason: &'static str) {
    let frame = CloseFrame {
        code: 1000,
        reason: reason.into(),
    };
    let _ = socket.send(Message::Close(Some(frame))).await;
}

/// Serves a client that has been let in. `router` is None when no backend is configured.
pub async fn socket(
    router: Option<Arc<SttRouter>>,
    language: Option<String>,
    mut socket: WebSocket,
) {
    let Some(router) = router else {
        let error = ListenEvent::Error {
            code: "stt_not_configured".into(),
            message: NOT_CONFIGURED.into(),
        };
        let _ = socket.send(text(&error)).await;
        close(&mut socket, "speech is not set up").await;
        return;
    };
    // Unbounded, so that reading the client never waits on the session, which may itself be
    // waiting for this task to take an event. The audio is kept either way.
    let (input, received) = mpsc::unbounded_channel();
    let (output, mut events) = mpsc::channel(64);
    let _session = AbortOnDropHandle::new(tokio::spawn(router.session(language, received, output)));
    loop {
        tokio::select! {
            message = socket.next() => {
                let sent = match message {
                    // Whole samples, or everything after it would be noise.
                    Some(Ok(Message::Binary(pcm))) if pcm.len() % 2 == 0 => {
                        input.send(Input::Audio(pcm.to_vec()))
                    }
                    Some(Ok(Message::Binary(_))) => break,
                    Some(Ok(Message::Text(body))) => match serde_json::from_str(&body) {
                        Ok(ListenControl::Finalize) => input.send(Input::Finalize),
                        Ok(ListenControl::CloseStream) => input.send(Input::Close),
                        Ok(ListenControl::KeepAlive) | Err(_) => Ok(()),
                    },
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => Ok(()),
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                };
                // Refused only once the session has ended, which ends this loop below.
                drop(sent);
            }
            event = events.recv() => match event {
                Some(event) => {
                    if socket.send(text(&event)).await.is_err() {
                        break;
                    }
                }
                None => {
                    close(&mut socket, "done").await;
                    // The closing handshake, so that what was sent arrives.
                    let wait = async { while let Some(Ok(_)) = socket.next().await {} };
                    let _ = tokio::time::timeout(std::time::Duration::from_secs(1), wait).await;
                    break;
                }
            },
        }
    }
}

/// The HTTP status of a refused upload.
pub fn status_of(code: &str) -> StatusCode {
    match code {
        "invalid" => StatusCode::BAD_REQUEST,
        "stt_not_configured" => StatusCode::SERVICE_UNAVAILABLE,
        "stt_timeout" => StatusCode::GATEWAY_TIMEOUT,
        _ => StatusCode::BAD_GATEWAY,
    }
}

/// `POST /v1/audio/transcriptions`: the multipart `file` of a WAV, answered with its text. The
/// error is a code and a message.
pub async fn transcribe_upload(
    router: Option<Arc<SttRouter>>,
    mut form: Multipart,
) -> Result<String, (String, String)> {
    let invalid = |m: &str| ("invalid".to_owned(), m.to_owned());
    let Some(router) = router else {
        return Err(("stt_not_configured".into(), NOT_CONFIGURED.into()));
    };
    let (mut pcm, mut language) = (None, None);
    while let Some(field) = form
        .next_field()
        .await
        .map_err(|_| invalid("the upload is not a form, or it is too large"))?
    {
        match field.name() {
            Some("file") => {
                let file = field.bytes().await.map_err(|_| {
                    invalid("the file did not arrive in one piece, or it is too large")
                })?;
                pcm = Some(read_wav(&file).map_err(invalid)?);
            }
            Some("language") => language = field.text().await.ok().filter(|l| !l.is_empty()),
            _ => {}
        }
    }
    let pcm = pcm.ok_or_else(|| invalid("there is no \"file\" in the form"))?;
    transcribe(router, language, &pcm).await
}

/// A whole recording through the same session a live one takes, so that a long one is cut into
/// parts the same way.
async fn transcribe(
    router: Arc<SttRouter>,
    language: Option<String>,
    pcm: &[u8],
) -> Result<String, (String, String)> {
    let (input, received) = mpsc::unbounded_channel();
    let (output, mut events) = mpsc::channel(64);
    let _session = AbortOnDropHandle::new(tokio::spawn(router.session(language, received, output)));
    for second in pcm.chunks(BYTES_PER_SECOND) {
        let _ = input.send(Input::Audio(second.to_vec()));
    }
    let _ = input.send(Input::Close);
    let mut parts = Vec::new();
    while let Some(event) = events.recv().await {
        match event {
            ListenEvent::Results {
                is_final: true,
                channel,
                ..
            } => parts.extend(
                channel
                    .alternatives
                    .into_iter()
                    .map(|a| a.transcript)
                    .filter(|t| !t.is_empty()),
            ),
            ListenEvent::Results { .. } => {}
            ListenEvent::Error { code, message } => return Err((code, message)),
        }
    }
    Ok(parts.join(" "))
}
