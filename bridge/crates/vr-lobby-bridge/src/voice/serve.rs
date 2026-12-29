//! `POST /v1/audio/speech` in the shape of OpenAI's API: how a node on another computer has an
//! endpoint speak for it, whatever does the speaking there.

use std::sync::Arc;

use axum::body::Bytes;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::json;

use super::{MAX_SPOKEN_CHARS, Speaker, spoken_text};

/// What OpenAI's API takes at most.
/// What would be cut short is refused instead.
const MAX_INPUT_CHARS: usize = MAX_SPOKEN_CHARS;

/// What of the request is used; `model` is the business of the endpoint's own `[tts]`.
#[derive(Deserialize)]
struct SpeechRequest {
    input: String,
    response_format: Option<String>,
    voice: Option<String>,
}

fn refusal(status: StatusCode, code: &str, message: &str) -> Response {
    let body = json!({ "error": { "code": code, "message": message } });
    (status, axum::Json(body)).into_response()
}

pub async fn speech(speaker: Option<Arc<Speaker>>, body: Bytes) -> Response {
    let invalid = |why: &str| refusal(StatusCode::BAD_REQUEST, "invalid", why);
    let Some(speaker) = speaker else {
        return refusal(
            StatusCode::SERVICE_UNAVAILABLE,
            "tts_not_configured",
            "This endpoint has no [tts] in its config.toml.",
        );
    };
    let Ok(request) = serde_json::from_slice::<SpeechRequest>(&body) else {
        return invalid("Send a JSON object with \"input\", the text to speak.");
    };
    if request.input.chars().count() > MAX_INPUT_CHARS {
        return invalid("\"input\" is at most 600 characters.");
    }
    // OpenAI's own default is MP3; here it is what the backend makes, which is asked for WAV.
    if request.response_format.is_some_and(|f| f != "wav") {
        return invalid("The only \"response_format\" here is \"wav\".");
    }
    let words = spoken_text(&request.input);
    if words.is_empty() {
        return invalid("There is nothing to say in \"input\".");
    }
    let voice = match speaker.requested(request.voice.as_deref()) {
        Ok(voice) => voice,
        Err(why) => return invalid(&why),
    };
    match speaker.synthesize(&words, voice).await {
        Ok(sound) => ([(header::CONTENT_TYPE, sound.mime)], sound.audio).into_response(),
        Err(error) => {
            tracing::warn!("it could not be spoken: {error}");
            refusal(
                StatusCode::BAD_GATEWAY,
                "tts_failed",
                "It could not be spoken. The endpoint's log says why.",
            )
        }
    }
}
