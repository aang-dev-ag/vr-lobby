//! Speech from a Wyoming server (`synthesize`, then `audio-start`, `audio-chunk`s and
//! `audio-stop`), such as wyoming-piper. The framing is the one speech-to-text uses.

use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::BufReader;
use tokio::net::TcpStream;
use tokio::time::timeout;

use super::{MAX_VOICE_BYTES, wav};
use crate::stt::wyoming::{read, write};

const CONNECT: Duration = Duration::from_secs(10);
const WAV_HEADER: usize = 44;

/// The sample rate, bytes a sample and channels of an audio event, if they make sense.
fn format(data: &Value) -> Option<(u32, u16, u16)> {
    let number = |name: &str| data[name].as_u64();
    let rate = u32::try_from(number("rate")?).ok()?;
    let width = u16::try_from(number("width")?).ok()?;
    let channels = u16::try_from(number("channels")?).ok()?;
    ((8_000..=192_000).contains(&rate) && (1..=4).contains(&width) && (1..=2).contains(&channels))
        .then_some((rate, width, channels))
}

pub(super) async fn synthesize(
    url: &str,
    text: &str,
    voice: Option<&str>,
) -> Result<Vec<u8>, String> {
    let url = url::Url::parse(url).map_err(|e| format!("tts.url: {e}"))?;
    let (Some(host), Some(port)) = (url.host_str(), url.port()) else {
        return Err("tts.url needs a host and a port".into());
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let stream = timeout(CONNECT, TcpStream::connect((host, port)))
        .await
        .map_err(|_| "cannot connect: no answer".to_owned())?
        .map_err(|e| format!("cannot connect: {e}"))?;
    let mut stream = BufReader::new(stream);
    let lost = |e: std::io::Error| format!("lost the server: {e}");

    let mut ask = json!({ "text": text });
    if let Some(voice) = voice {
        ask["voice"] = json!({ "name": voice });
    }
    write(&mut stream, "synthesize", ask, &[])
        .await
        .map_err(lost)?;
    let mut sound = Vec::new();
    let mut shape = None;
    loop {
        let Some((kind, data, payload)) = read(&mut stream).await.map_err(lost)? else {
            return Err("the server closed the connection".into());
        };
        match kind.as_str() {
            "audio-start" => shape = format(&data).or(shape),
            "audio-chunk" => {
                shape = shape.or_else(|| format(&data));
                sound.extend_from_slice(&payload);
                if sound.len() > MAX_VOICE_BYTES - WAV_HEADER {
                    return Err(format!("more than {MAX_VOICE_BYTES} bytes of sound"));
                }
            }
            "audio-stop" => break,
            // A voice that the server does not have, among others.
            "error" => {
                let said = |name: &str| data[name].as_str().unwrap_or_default().to_owned();
                return Err(format!(
                    "the server says: {}",
                    crate::text::clean_line(&format!("{} {}", said("code"), said("text")), 200)
                ));
            }
            _ => {}
        }
    }
    let Some((rate, width, channels)) = shape.filter(|_| !sound.is_empty()) else {
        return Err("no sound came back".into());
    };
    Ok(wav::wrap(rate, width, channels, &sound))
}
