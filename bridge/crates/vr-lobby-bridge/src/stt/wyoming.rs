//! The Wyoming protocol (`rhasspy/wyoming`): over TCP, each event is a line of JSON, then
//! optionally `data_length` bytes of JSON and `payload_length` bytes of sound. It has neither a
//! key nor TLS, so it is for this computer and a private network only.
//!
//! The framing is written out here: the `wyoming` crate cannot build or read a message with data.

use std::sync::Arc;

use serde_json::{Map, Value, json};
use tokio::io::{
    self, AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::time::{Instant, sleep_until, timeout};
use tokio_util::task::AbortOnDropHandle;

use super::audio::Resampler;
use super::utterance::Utterance;
use super::{MIN_BYTES, Sink, SttError, SttRouter};

const MAX_LINE: u64 = 64 * 1024;
const MAX_DATA: u64 = 1024 * 1024;
const MAX_PAYLOAD: u64 = 4 * 1024 * 1024;

pub(crate) async fn write(
    out: &mut (impl AsyncWrite + Unpin),
    kind: &str,
    data: Value,
    payload: &[u8],
) -> io::Result<()> {
    let data = serde_json::to_vec(&data)?;
    let mut header = json!({ "type": kind, "data_length": data.len() });
    if !payload.is_empty() {
        header["payload_length"] = payload.len().into();
    }
    let mut message = serde_json::to_vec(&header)?;
    message.push(b'\n');
    message.extend_from_slice(&data);
    message.extend_from_slice(payload);
    out.write_all(&message).await
}

/// An event's type, its data, and its sound, empty where it has none.
pub(crate) type Event = (String, Value, Vec<u8>);

/// The next event; None at the end.
pub(crate) async fn read(input: &mut (impl AsyncBufRead + Unpin)) -> io::Result<Option<Event>> {
    let bad = |what| io::Error::new(io::ErrorKind::InvalidData, what);
    let mut line = Vec::new();
    (&mut *input)
        .take(MAX_LINE)
        .read_until(b'\n', &mut line)
        .await?;
    if line.is_empty() {
        return Ok(None);
    }
    if line.pop() != Some(b'\n') {
        return Err(bad("an event's first line is too long or cut off"));
    }
    let header: Value = serde_json::from_slice(&line)?;
    let length = |name: &str, max: u64| match header[name].as_u64().unwrap_or(0) {
        n if n <= max => Ok(n),
        _ => Err(bad("an event is too large")),
    };
    let mut data = header["data"].as_object().cloned().unwrap_or_default();
    let data_length = length("data_length", MAX_DATA)?;
    if data_length > 0 {
        let mut bytes = vec![0; data_length as usize];
        input.read_exact(&mut bytes).await?;
        data.extend(serde_json::from_slice::<Map<String, Value>>(&bytes)?);
    }
    let mut payload = vec![0; length("payload_length", MAX_PAYLOAD)? as usize];
    input.read_exact(&mut payload).await?;
    let kind = header["type"].as_str().unwrap_or_default().to_owned();
    Ok(Some((kind, Value::Object(data), payload)))
}

pub(super) async fn attempt(
    router: &SttRouter,
    utterance: &Arc<Utterance>,
    language: Option<&str>,
    sink: &Sink,
) -> Result<String, SttError> {
    let settings = &router.settings;
    let url =
        url::Url::parse(&settings.url).map_err(|e| SttError::fatal(format!("stt.url: {e}")))?;
    let (Some(host), Some(port)) = (url.host_str(), url.port()) else {
        return Err(SttError::fatal(
            "stt.url needs a host and a port, like tcp://127.0.0.1:10300",
        ));
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let stream = timeout(
        std::time::Duration::from_secs(10),
        TcpStream::connect((host, port)),
    )
    .await
    .map_err(|_| SttError::timeout())?
    .map_err(|e| SttError::transient(format!("cannot connect: {e}")))?;
    let (input, mut output) = stream.into_split();
    let gone = |e: io::Error| SttError::transient(format!("lost the server: {e}"));

    // Read beside the writing, so that partials come while the player speaks.
    let (events, mut received) = mpsc::channel(32);
    let _reading = AbortOnDropHandle::new(tokio::spawn(async move {
        let mut input = BufReader::new(input);
        while let Some(event) = read(&mut input).await.transpose() {
            let stop = event.is_err();
            if events.send(event).await.is_err() || stop {
                break;
            }
        }
    }));

    let mut ask = Map::new();
    if let Some(model) = &settings.model {
        ask.insert("name".into(), model.as_str().into());
    }
    if let Some(language) = language {
        ask.insert("language".into(), language.into());
    }
    let format = json!({ "rate": settings.sample_rate, "width": 2, "channels": 1 });
    write(&mut output, "transcribe", Value::Object(ask), &[])
        .await
        .map_err(gone)?;
    write(&mut output, "audio-start", format.clone(), &[])
        .await
        .map_err(gone)?;

    let mut resampler = Resampler::new(16_000, settings.sample_rate);
    let mut reader = utterance.reader();
    let mut said = String::new();
    let mut stopped = false;
    let mut until = Instant::now();
    loop {
        tokio::select! {
            piece = reader.next(), if !stopped => match piece {
                Some(piece) => {
                    let piece = match &mut resampler {
                        Some(r) => r.push(&piece),
                        None => piece,
                    };
                    write(&mut output, "audio-chunk", format.clone(), &piece).await.map_err(gone)?;
                }
                None => {
                    if utterance.len() < MIN_BYTES {
                        return Ok(String::new());
                    }
                    stopped = true;
                    write(&mut output, "audio-stop", json!({}), &[]).await.map_err(gone)?;
                    until = Instant::now() + router.timing.attempt_for(utterance.len());
                }
            },
            event = received.recv() => {
                let (kind, data, _) = match event {
                    Some(event) => event.map_err(gone)?,
                    None => return Err(SttError::transient("the server closed the connection")),
                };
                let text = data["text"].as_str().unwrap_or_default();
                match kind.as_str() {
                    "transcript-chunk" => {
                        said.push_str(text);
                        sink.partial(said.clone());
                    }
                    "transcript" if stopped => return Ok(text.into()),
                    _ => {}
                }
            }
            () = sleep_until(until), if stopped => return Err(SttError::timeout()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn events_there_and_back() {
        let mut bytes = Vec::new();
        write(
            &mut bytes,
            "audio-chunk",
            json!({ "rate": 16000 }),
            &[1, 2, 3],
        )
        .await
        .unwrap();
        bytes.extend_from_slice(b"{\"type\":\"transcript\",\"data\":{\"text\":\"hi\"}}\n");
        let mut input = BufReader::new(bytes.as_slice());
        let chunk = read(&mut input).await.unwrap().unwrap();
        assert_eq!(
            chunk,
            (
                "audio-chunk".into(),
                json!({ "rate": 16000 }),
                vec![1, 2, 3]
            )
        );
        let transcript = read(&mut input).await.unwrap().unwrap();
        assert_eq!(transcript.1["text"], "hi");
        assert!(read(&mut input).await.unwrap().is_none());
        let huge = b"{\"type\":\"x\",\"data_length\":99999999}\n";
        assert!(read(&mut BufReader::new(huge.as_slice())).await.is_err());
    }
}
