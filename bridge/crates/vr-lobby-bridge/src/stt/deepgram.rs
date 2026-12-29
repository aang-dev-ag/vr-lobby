//! A server that speaks Deepgram's streaming protocol itself: Deepgram, WhisperLiveKit, or
//! another bridge. What the client says is passed on as it comes.

use std::sync::Arc;

use futures_util::{SinkExt, StreamExt};
use tokio::time::{Instant, sleep_until};
use tokio_tungstenite::tungstenite::Message;
use vr_lobby_bridge_proto::stt::{ListenControl, ListenEvent};

use super::audio::Resampler;
use super::utterance::Utterance;
use super::{MIN_BYTES, Sink, SttError, SttRouter};

pub(super) type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Connects a WebSocket with the given headers. A refused key is not worth another try.
pub(super) async fn connect(
    url: &str,
    headers: &[(&'static str, String)],
) -> Result<Socket, SttError> {
    use tokio_tungstenite::tungstenite::Error;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut request = url
        .into_client_request()
        .map_err(|e| SttError::fatal(format!("stt.url: {e}")))?;
    for (name, value) in headers {
        let value = value
            .parse()
            .map_err(|_| SttError::fatal("the secret cannot be sent in a header"))?;
        request.headers_mut().insert(*name, value);
    }
    let connecting = tokio_tungstenite::connect_async(request);
    match tokio::time::timeout(std::time::Duration::from_secs(10), connecting).await {
        Ok(Ok((socket, _))) => Ok(socket),
        Ok(Err(Error::Http(response))) => {
            let status = response.status().as_u16();
            let detail = format!("the server refused the connection with {status}");
            Err(match status {
                401 | 403 | 404 => SttError::fatal(detail),
                _ => SttError::transient(detail),
            })
        }
        Ok(Err(error)) => Err(SttError::transient(format!("cannot connect: {error}"))),
        Err(_) => Err(SttError::timeout()),
    }
}

/// `stt.url` with what the server has to know about the sound, unless the address says it.
fn address(router: &SttRouter, language: Option<&str>) -> Result<String, SttError> {
    let settings = &router.settings;
    let mut url =
        url::Url::parse(&settings.url).map_err(|e| SttError::fatal(format!("stt.url: {e}")))?;
    let given: Vec<String> = url.query_pairs().map(|(k, _)| k.into_owned()).collect();
    let rate = settings.sample_rate.to_string();
    let wanted = [
        ("encoding", Some("linear16")),
        ("sample_rate", Some(rate.as_str())),
        ("channels", Some("1")),
        ("interim_results", Some("true")),
        ("model", settings.model.as_deref()),
        ("language", language),
    ];
    for (key, value) in wanted {
        if let Some(value) = value
            && !given.iter().any(|g| g == key)
        {
            url.query_pairs_mut().append_pair(key, value);
        }
    }
    Ok(url.into())
}

fn control(message: ListenControl) -> Message {
    Message::text(serde_json::to_string(&message).unwrap_or_default())
}

/// Whether the server has written down anything at all. If not, giving up on it is a failure,
/// not a recording without words.
fn heard(interim: &str, sink: &Sink) -> bool {
    !interim.is_empty() || sink.committed()
}

/// What a server that is a bridge says when its own backend failed. It has made its retries.
fn refused(code: &str, message: &str) -> SttError {
    let error = if code == "stt_timeout" {
        SttError::timeout()
    } else {
        SttError::fatal(String::new())
    };
    SttError {
        detail: format!("the server answered {code:?}: {message:?}"),
        transient: false,
        ..error
    }
}

pub(super) async fn attempt(
    router: &SttRouter,
    utterance: &Arc<Utterance>,
    language: Option<&str>,
    sink: &Sink,
) -> Result<String, SttError> {
    let secret = router.settings.secret.as_ref();
    let headers: Vec<(&str, String)> = secret
        .map(|s| ("authorization", format!("Token {}", s.expose())))
        .into_iter()
        .collect();
    let socket = connect(&address(router, language)?, &headers).await?;
    let (mut send, mut receive) = socket.split();
    let mut resampler = Resampler::new(16_000, router.settings.sample_rate);
    let mut reader = utterance.reader();
    let gone = |e: tokio_tungstenite::tungstenite::Error| {
        SttError::transient(format!("lost the server: {e}"))
    };

    // The text that is not yet final, which is all there is if the server never says so.
    let mut interim = String::new();
    let (mut finalized, mut closing) = (false, false);
    // Once finalized: when to ask the server to close, and then when to give up on it.
    let mut until = Instant::now();
    loop {
        tokio::select! {
            piece = reader.next(), if !finalized => match piece {
                Some(piece) => {
                    let piece = match &mut resampler {
                        Some(r) => r.push(&piece),
                        None => piece,
                    };
                    send.send(Message::binary(piece)).await.map_err(gone)?;
                }
                None => {
                    if utterance.len() < MIN_BYTES {
                        return Ok(String::new());
                    }
                    finalized = true;
                    send.send(control(ListenControl::Finalize)).await.map_err(gone)?;
                    until = Instant::now() + router.timing.flush;
                }
            },
            message = receive.next() => {
                let message = match message {
                    Some(Ok(Message::Close(_))) | None if closing => return Ok(interim),
                    Some(Ok(Message::Close(_))) | None => {
                        return Err(SttError::transient("the server closed the connection"));
                    }
                    Some(Ok(message)) => message,
                    Some(Err(_)) if closing && heard(&interim, sink) => return Ok(interim),
                    Some(Err(error)) => return Err(gone(error)),
                };
                if finalized && !closing {
                    until = Instant::now() + router.timing.flush;
                }
                // Other messages (metadata, speech events) say nothing that is needed.
                let Message::Text(text) = message else { continue };
                let (is_final, from_finalize, channel) = match serde_json::from_str(&text) {
                    Ok(ListenEvent::Results { is_final, from_finalize, channel, .. }) => {
                        (is_final, from_finalize, channel)
                    }
                    Ok(ListenEvent::Error { code, message }) => return Err(refused(&code, &message)),
                    Err(_) => continue,
                };
                let transcript = channel
                    .alternatives
                    .into_iter()
                    .next()
                    .map(|a| a.transcript)
                    .unwrap_or_default();
                if finalized && from_finalize {
                    return Ok(transcript);
                }
                if is_final {
                    interim.clear();
                    if !transcript.is_empty() {
                        sink.segment(transcript);
                    }
                } else {
                    interim.clone_from(&transcript);
                    sink.partial(transcript);
                }
            }
            () = sleep_until(until), if finalized => {
                if closing {
                    return if heard(&interim, sink) { Ok(interim) } else { Err(SttError::timeout()) };
                }
                // A server that does not answer Finalize still flushes when it is closed. One
                // that is silent because it is still at work (another bridge whose program is
                // starting) closes when it is done, and is given as long as any other backend.
                closing = true;
                send.send(control(ListenControl::CloseStream)).await.map_err(gone)?;
                until = Instant::now() + router.timing.attempt_for(utterance.len());
            }
        }
    }
}
