//! The OpenAI Realtime protocol for transcription, in its three dialects: OpenAI's own (`ga`),
//! its earlier form (`beta`, which several local servers still speak) and vLLM's.

use std::sync::Arc;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Map, Value, json};
use tokio::time::{Instant, sleep_until};
use tokio_tungstenite::tungstenite::Message;

use super::audio::Resampler;
use super::deepgram::connect;
use super::utterance::Utterance;
use super::{MIN_BYTES, Sink, SttError, SttRouter};
use crate::config::RealtimeDialect;

/// OpenAI's own current transcription model, when the configuration names none.
const DEFAULT_GA_MODEL: &str = "gpt-live-transcribe";

fn session(router: &SttRouter, language: Option<&str>) -> Value {
    let settings = &router.settings;
    let cloud =
        url::Url::parse(&settings.url).is_ok_and(|u| u.host_str() == Some("api.openai.com"));
    let model = settings
        .model
        .as_deref()
        .or((cloud && settings.dialect == RealtimeDialect::Ga).then_some(DEFAULT_GA_MODEL));
    let mut transcription = Map::new();
    if let Some(model) = model {
        transcription.insert("model".into(), model.into());
    }
    if let Some(language) = language {
        // This one model takes a list.
        if model == Some(DEFAULT_GA_MODEL) {
            transcription.insert("languages".into(), json!([language]));
        } else {
            transcription.insert("language".into(), language.into());
        }
    }
    match settings.dialect {
        RealtimeDialect::Ga => json!({
            "type": "session.update",
            "session": {
                "type": "transcription",
                "audio": { "input": {
                    "format": { "type": "audio/pcm", "rate": settings.sample_rate },
                    "transcription": transcription,
                    "turn_detection": null,
                } },
            },
        }),
        RealtimeDialect::Beta => json!({
            "type": "transcription_session.update",
            "session": {
                "input_audio_format": "pcm16",
                "input_audio_transcription": transcription,
                "turn_detection": null,
            },
        }),
        RealtimeDialect::Vllm => {
            let mut update = Map::from_iter([("type".to_owned(), json!("session.update"))]);
            update.extend(transcription);
            Value::Object(update)
        }
    }
}

enum Heard {
    More,
    Done(String),
}

/// One message of the server, `said` growing with each delta.
fn hear(message: &Value, said: &mut String) -> Result<Heard, SttError> {
    let kind = message["type"].as_str().unwrap_or_default();
    match kind {
        "conversation.item.input_audio_transcription.delta" | "transcription.delta" => {
            said.push_str(message["delta"].as_str().unwrap_or_default());
        }
        "conversation.item.input_audio_transcription.completed" => {
            return Ok(Heard::Done(
                message["transcript"].as_str().unwrap_or_default().into(),
            ));
        }
        "transcription.done" => {
            return Ok(Heard::Done(
                message["text"].as_str().unwrap_or_default().into(),
            ));
        }
        "conversation.item.input_audio_transcription.failed" | "error" => {
            let error = &message["error"];
            // Nothing was in the buffer: nothing was said.
            if error["code"] == "input_audio_buffer_commit_empty" {
                return Ok(Heard::Done(String::new()));
            }
            let why = error["message"]
                .as_str()
                .or_else(|| error.as_str())
                .unwrap_or("no reason given");
            let detail = format!("the server says: {why:.200}");
            return Err(if error["type"] == "invalid_request_error" {
                SttError::fatal(detail)
            } else {
                SttError::transient(detail)
            });
        }
        _ => {}
    }
    Ok(Heard::More)
}

pub(super) async fn attempt(
    router: &SttRouter,
    utterance: &Arc<Utterance>,
    language: Option<&str>,
    sink: &Sink,
) -> Result<String, SttError> {
    let settings = &router.settings;
    let vllm = settings.dialect == RealtimeDialect::Vllm;
    let mut headers = Vec::new();
    if let Some(secret) = &settings.secret {
        headers.push(("authorization", format!("Bearer {}", secret.expose())));
    }
    if settings.dialect == RealtimeDialect::Beta {
        headers.push(("openai-beta", "realtime=v1".to_owned()));
    }
    let socket = connect(&settings.url, &headers).await?;
    let (mut send, mut receive) = socket.split();
    let gone = |e: tokio_tungstenite::tungstenite::Error| {
        SttError::transient(format!("lost the server: {e}"))
    };
    let text = |value: Value| Message::text(value.to_string());

    send.send(text(session(router, language)))
        .await
        .map_err(gone)?;
    if vllm {
        // vLLM's sign that sound is about to come.
        let start = json!({ "type": "input_audio_buffer.commit" });
        send.send(text(start)).await.map_err(gone)?;
    }
    let mut resampler = Resampler::new(16_000, settings.sample_rate);
    let mut reader = utterance.reader();
    let mut said = String::new();
    let mut committed = false;
    let mut until = Instant::now();
    loop {
        tokio::select! {
            piece = reader.next(), if !committed => match piece {
                Some(piece) => {
                    let piece = match &mut resampler {
                        Some(r) => r.push(&piece),
                        None => piece,
                    };
                    let append = json!({ "type": "input_audio_buffer.append", "audio": STANDARD.encode(piece) });
                    send.send(text(append)).await.map_err(gone)?;
                }
                None => {
                    // A server refuses to transcribe next to nothing.
                    if utterance.len() < MIN_BYTES {
                        return Ok(String::new());
                    }
                    committed = true;
                    let mut commit = json!({ "type": "input_audio_buffer.commit" });
                    if vllm {
                        commit["final"] = true.into();
                    }
                    send.send(text(commit)).await.map_err(gone)?;
                    until = Instant::now() + router.timing.attempt_for(utterance.len());
                }
            },
            message = receive.next() => {
                let message = match message {
                    Some(Ok(Message::Close(_))) | None => {
                        return Err(SttError::transient("the server closed the connection"));
                    }
                    Some(Ok(message)) => message,
                    Some(Err(error)) => return Err(gone(error)),
                };
                let Message::Text(body) = message else { continue };
                let Ok(body) = serde_json::from_str::<Value>(&body) else { continue };
                let before = said.len();
                match hear(&body, &mut said)? {
                    // vLLM may finish a stretch before the recording is over.
                    Heard::Done(all) if committed => return Ok(all),
                    Heard::Done(_) | Heard::More => {}
                }
                if said.len() != before {
                    sink.partial(said.clone());
                }
            }
            () = sleep_until(until), if committed => return Err(SttError::timeout()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_of_the_server() {
        let mut said = String::new();
        let delta = json!({ "type": "transcription.delta", "delta": "Hel" });
        assert!(matches!(hear(&delta, &mut said), Ok(Heard::More)));
        assert_eq!(said, "Hel");
        let empty =
            json!({ "type": "error", "error": { "code": "input_audio_buffer_commit_empty" } });
        assert!(matches!(hear(&empty, &mut said), Ok(Heard::Done(t)) if t.is_empty()));
        let bad = json!({ "type": "error", "error": { "type": "invalid_request_error", "message": "no such model" } });
        assert!(hear(&bad, &mut said).is_err_and(|e| !e.transient));
        let busy = json!({ "type": "error", "error": "overloaded" });
        assert!(hear(&busy, &mut said).is_err_and(|e| e.transient));
    }
}
