//! What goes to the bridge and what comes back: a recording to its speech endpoint, words to its voice endpoint.

use anyhow::{bail, Context, Result};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};

const BOUNDARY: &str = "frame-communicator-speech";

#[derive(Clone, Debug, PartialEq)]
pub struct Bridge {
    /// `ws://<host>:<port>/minimal/v1`
    pub url: String,
    pub token: String,
    /// The id of the speech-to-text endpoint in the bridge's configuration.
    pub endpoint: String,
}

/// 16 kHz mono 16 bit samples, low byte first, as a WAV file.
pub fn wav(pcm: &[u8]) -> Vec<u8> {
    const RATE: u32 = 16_000;
    let length = u32::try_from(pcm.len()).unwrap_or(u32::MAX - 36);
    let mut out = Vec::with_capacity(pcm.len() + 44);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(length + 36).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    // PCM, one channel.
    out.extend_from_slice(&[1, 0, 1, 0]);
    out.extend_from_slice(&RATE.to_le_bytes());
    out.extend_from_slice(&(RATE * 2).to_le_bytes());
    out.extend_from_slice(&[2, 0, 16, 0]);
    out.extend_from_slice(b"data");
    out.extend_from_slice(&length.to_le_bytes());
    out.extend_from_slice(pcm);
    out
}

fn multipart(file: &[u8]) -> Vec<u8> {
    let mut body = format!(
        "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"speech.wav\"\r\n\
         Content-Type: audio/wav\r\n\r\n"
    )
    .into_bytes();
    body.extend_from_slice(file);
    body.extend_from_slice(format!("\r\n--{BOUNDARY}--\r\n").as_bytes());
    body
}

/// The `http.request` that has the speech endpoint write a recording down.
pub(crate) fn hearing(endpoint: &str, pcm: &[u8]) -> Value {
    json!({
        "id": endpoint, "method": "POST",
        "headers": [{ "name": "content-type", "value": format!("multipart/form-data; boundary={BOUNDARY}") }],
        "body_b64": STANDARD.encode(multipart(&wav(pcm))),
    })
}

/// The `http.request` that has a voice endpoint (OpenAI's `/v1/audio/speech`) say something.
pub(crate) fn speaking(endpoint: &str, voice: &str, text: &str) -> Value {
    let body = json!({ "input": text, "voice": voice });
    json!({
        "id": endpoint, "method": "POST",
        "headers": [{ "name": "content-type", "value": "application/json" }],
        "body_b64": STANDARD.encode(body.to_string()),
    })
}

/// The body of an `http.response`.
pub(crate) fn body(response: &Value, server: &str) -> Result<Vec<u8>> {
    if response["ok"] != true {
        bail!("the {server} cannot be reached: {}", response["error"].as_str().unwrap_or("no answer"));
    }
    let status = response["status"].as_u64().unwrap_or(0);
    if !(200..300).contains(&status) {
        bail!("the {server} answered {status}");
    }
    STANDARD.decode(response["body_b64"].as_str().unwrap_or_default()).context("the answer's body")
}

/// The words of the speech endpoint's answer.
pub(crate) fn words(response: &Value) -> Result<String> {
    let body = body(response, "speech server")?;
    let answer: Value = serde_json::from_slice(&body).context("the speech server's answer is not JSON")?;
    let text = answer["text"].as_str().context("the speech server answered without a text")?;
    Ok(text.trim().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_recording_becomes_a_wav_file() {
        let file = wav(&[1, 0, 2, 0]);
        assert_eq!((&file[..4], &file[8..16], file.len()), (&b"RIFF"[..], &b"WAVEfmt "[..], 48));
        assert_eq!(u32::from_le_bytes(file[24..28].try_into().unwrap()), 16_000);
        assert_eq!(u32::from_le_bytes(file[40..44].try_into().unwrap()), 4);
    }

    #[test]
    fn the_answer_is_read() {
        let body = STANDARD.encode(r#"{"text":" Hello there. "}"#);
        assert_eq!(words(&json!({ "ok": true, "status": 200, "body_b64": body })).unwrap(), "Hello there.");
        assert!(words(&json!({ "ok": true, "status": 400 })).is_err());
        assert!(words(&json!({ "ok": false, "error": "refused" })).is_err());
    }
}
