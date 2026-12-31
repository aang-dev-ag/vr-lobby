//! One request over a minimal bridge: `hello`, then `http.request` to its speech endpoint. The bridge lets one client
//! in at a time, so the one asked here has to be a bridge of this app's own, never the lobby page's.

use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::AUTHORIZATION;
use tokio_tungstenite::tungstenite::Message;

/// The newest version we speak. `http.request` is as it was in the first, so any bridge from 2 on will do.
const VERSION: u64 = 3;
const BOUNDARY: &str = "frame-communicator-speech";

#[derive(Clone, Debug)]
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

/// The words of an `http.response`.
fn words(response: &Value) -> Result<String> {
    if response["ok"] != true {
        bail!("the speech server cannot be reached: {}", response["error"].as_str().unwrap_or("no answer"));
    }
    let status = response["status"].as_u64().unwrap_or(0);
    if !(200..300).contains(&status) {
        bail!("the speech server answered {status}");
    }
    let body = STANDARD.decode(response["body_b64"].as_str().unwrap_or_default()).context("the answer's body")?;
    let answer: Value = serde_json::from_slice(&body).context("the speech server's answer is not JSON")?;
    let text = answer["text"].as_str().context("the speech server answered without a text")?;
    Ok(text.trim().to_owned())
}

/// Sends 16 kHz mono 16 bit samples and returns what was said.
pub async fn transcribe(bridge: &Bridge, pcm: &[u8], within: Duration) -> Result<String> {
    tokio::time::timeout(within, ask(bridge, pcm, within)).await.map_err(|_| anyhow!("no answer in time"))?
}

async fn ask(bridge: &Bridge, pcm: &[u8], within: Duration) -> Result<String> {
    let mut request = bridge.url.as_str().into_client_request().context("the bridge's address")?;
    let header = format!("Bearer {}", bridge.token).parse().context("the bridge's token")?;
    request.headers_mut().insert(AUTHORIZATION, header);
    let (mut socket, _) =
        tokio_tungstenite::connect_async(request).await.context("the Mac's bridge does not answer")?;
    let hello = json!({ "type": "hello", "protocol": "minimal", "version": VERSION });
    socket.send(Message::text(hello.to_string())).await.context("saying hello")?;
    while let Some(message) = socket.next().await {
        let message = message.context("the bridge's line")?;
        let Message::Text(text) = message else {
            if let Message::Close(Some(close)) = message {
                bail!("the bridge closed: {} {}", u16::from(close.code), close.reason);
            }
            continue;
        };
        let frame: Value = serde_json::from_str(&text).context("a frame of the bridge")?;
        match frame["type"].as_str() {
            Some("welcome") => {
                let request = json!({
                    "type": "http.request", "req_id": 1, "id": bridge.endpoint, "method": "POST",
                    "headers": [{ "name": "content-type", "value": format!("multipart/form-data; boundary={BOUNDARY}") }],
                    "body_b64": STANDARD.encode(multipart(&wav(pcm))),
                    "timeout_ms": u64::try_from(within.as_millis()).unwrap_or(u64::MAX),
                });
                socket.send(Message::text(request.to_string())).await.context("sending the recording")?;
            }
            Some("http.response") if frame["req_id"] == 1 => {
                let text = words(&frame);
                let _ = socket.close(None).await;
                return text;
            }
            Some("error") => bail!("the bridge refused: {}", frame["message"].as_str().unwrap_or("?")),
            _ => {}
        }
    }
    bail!("the bridge closed the line")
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

    #[tokio::test]
    async fn asks_a_bridge_and_reads_the_words() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/minimal/v1", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            socket.next().await.unwrap().unwrap();
            let welcome = json!({ "type": "welcome", "protocol": "minimal", "version": 3 });
            socket.send(Message::text(welcome.to_string())).await.unwrap();
            let asked = socket.next().await.unwrap().unwrap().into_text().unwrap();
            assert!(asked.contains("\"id\":\"stt\""), "{asked}");
            let body = STANDARD.encode(r#"{"text":"heard"}"#);
            let answer = json!({ "type": "http.response", "req_id": 1, "ok": true, "status": 200, "body_b64": body });
            socket.send(Message::text(answer.to_string())).await.unwrap();
        });
        let bridge = Bridge { url, token: "t".into(), endpoint: "stt".into() };
        assert_eq!(transcribe(&bridge, &[0; 320], Duration::from_secs(5)).await.unwrap(), "heard");
    }
}
