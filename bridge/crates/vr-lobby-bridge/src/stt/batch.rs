//! Backends that take a whole recording: an OpenAI-compatible server (FluidVoice among them), or
//! a program.

use std::process::Stdio;
use std::sync::Arc;

use futures_util::StreamExt;
use reqwest::multipart::{Form, Part};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::time::{Instant, sleep, timeout};

use super::audio::{BYTES_PER_SECOND, cut_point, wav};
use super::utterance::Utterance;
use super::{MIN_BYTES, Sink, SttError, SttRouter};
use crate::config::SttProtocol;
use crate::process;

/// What a partial needs that the one before did not have.
const NEW_BYTES: usize = BYTES_PER_SECOND * 3 / 10;
/// Beyond this much, what comes before a pause is not sent again for partials.
const TAIL_BYTES: usize = 15 * BYTES_PER_SECOND;
const MIN_PART_BYTES: usize = 5 * BYTES_PER_SECOND;
const MAX_OUTPUT_BYTES: usize = 1024 * 1024;
const MAX_LOG_CHARS: usize = 2000;

pub(super) async fn run(
    router: &SttRouter,
    utterance: &Arc<Utterance>,
    language: Option<&str>,
    sink: &Sink,
) -> Result<String, SttError> {
    if router.settings.partials {
        previews(router, utterance, language, sink).await;
    }
    utterance.finished().await;
    let audio = utterance.all();
    if audio.len() < MIN_BYTES {
        return Ok(String::new());
    }
    // All of it at once, so that no word suffers from where a preview was cut.
    let deadline = Instant::now() + router.timing.retry_for(audio.len());
    let mut backoff = router.timing.backoff;
    loop {
        let result = {
            let _turn = router.upstream.acquire().await;
            transcribe(router, &audio, language).await
        };
        match result {
            Err(error) if error.transient && Instant::now() < deadline => {
                tracing::warn!("speech: {error}; trying again");
                sleep(backoff).await;
                backoff = (backoff * 2).min(std::time::Duration::from_secs(2));
            }
            result => return result,
        }
    }
}

fn join(a: &str, b: &str) -> String {
    let (a, b) = (a.trim(), b.trim());
    match (a.is_empty(), b.is_empty()) {
        (true, _) => b.into(),
        (_, true) => a.into(),
        _ => format!("{a} {b}"),
    }
}

/// Text while the player speaks: what was said so far is sent again and again, one request at a
/// time. Returns when the recording has ended. A failure here costs only the preview.
async fn previews(
    router: &SttRouter,
    utterance: &Arc<Utterance>,
    language: Option<&str>,
    sink: &Sink,
) {
    let (mut settled, mut from, mut sent) = (String::new(), 0, 0);
    loop {
        tokio::select! {
            biased;
            () = utterance.finished() => return,
            () = sleep(router.timing.partial_interval) => {}
        }
        let len = utterance.len();
        if len < MIN_BYTES || len < sent + NEW_BYTES {
            continue;
        }
        // Another recording is being written down: this one does not queue behind it.
        let Ok(_turn) = router.upstream.try_acquire() else {
            continue;
        };
        let tail = utterance.slice(from, len);
        let cut = (tail.len() > TAIL_BYTES)
            .then(|| {
                let forced = tail.len() > 2 * TAIL_BYTES;
                cut_point(&tail, MIN_PART_BYTES, tail.len() - BYTES_PER_SECOND, forced)
            })
            .flatten();
        let piece = &tail[..cut.unwrap_or(tail.len())];
        // Not abandoned when the recording ends meanwhile: the server would still be busy
        // with it when the whole recording arrives.
        match transcribe(router, piece, language).await {
            Ok(text) => match cut {
                // Settled without a word to the player: the line shown holds more than this.
                // What follows is sent at the next look.
                Some(cut) => {
                    settled = join(&settled, &text);
                    from += cut;
                    sent = from;
                }
                None => {
                    sent = len;
                    sink.partial(join(&settled, &text));
                }
            },
            Err(error) => tracing::debug!("speech preview: {error}"),
        }
    }
}

async fn transcribe(
    router: &SttRouter,
    audio: &[u8],
    language: Option<&str>,
) -> Result<String, SttError> {
    let work = async {
        match router.settings.protocol {
            SttProtocol::Cmd => command(router, audio).await,
            _ => upload(router, audio, language).await,
        }
    };
    timeout(router.timing.attempt_for(audio.len()), work)
        .await
        .unwrap_or_else(|_| Err(SttError::timeout()))
}

async fn upload(
    router: &SttRouter,
    audio: &[u8],
    language: Option<&str>,
) -> Result<String, SttError> {
    let settings = &router.settings;
    let file = Part::bytes(wav(audio))
        .file_name("speech.wav")
        .mime_str("audio/wav")
        .map_err(|e| SttError::fatal(e.to_string()))?;
    let mut form = Form::new().part("file", file);
    if let Some(model) = &settings.model {
        form = form.text("model", model.clone());
    }
    if let Some(language) = language {
        form = form.text("language", language.to_owned());
    }
    let mut request = router
        .http
        .post(&settings.url)
        .header("Accept", "application/json")
        .multipart(form);
    if let Some(secret) = &settings.secret {
        request = request.bearer_auth(secret.expose());
    }
    let response = request
        .send()
        .await
        .map_err(|e| SttError::transient(format!("cannot reach the server: {e}")))?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        let detail = format!("the server answered {status}");
        // 400 is what FluidVoice says while it is busy with another recording.
        return Err(match status {
            400 | 408 | 409 | 423 | 425 | 429 | 500.. => SttError::transient(detail),
            _ => SttError::fatal(detail),
        });
    }
    let mut body = Vec::new();
    let mut chunks = response.bytes_stream();
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk.map_err(|e| SttError::transient(format!("the answer broke off: {e}")))?;
        body.extend_from_slice(&chunk);
        if body.len() > MAX_OUTPUT_BYTES {
            return Err(SttError::fatal("the server sent too much"));
        }
    }
    let answer: serde_json::Value = serde_json::from_slice(&body)
        .map_err(|_| SttError::fatal("the server did not answer in JSON"))?;
    answer["text"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| SttError::fatal("the server answered without a \"text\""))
}

/// The first bytes, up to the limit; the rest is read and dropped so that the program is not
/// left blocked on a full pipe.
async fn drain(mut pipe: impl AsyncRead + Unpin) -> Vec<u8> {
    let mut kept = Vec::new();
    let mut buffer = [0; 8192];
    while let Ok(n) = pipe.read(&mut buffer).await {
        if n == 0 {
            break;
        }
        kept.extend_from_slice(&buffer[..n.min(MAX_OUTPUT_BYTES - kept.len())]);
    }
    kept
}

async fn command(router: &SttRouter, audio: &[u8]) -> Result<String, SttError> {
    let io = |e: std::io::Error| SttError::fatal(format!("cannot keep the recording: {e}"));
    let mut builder = tempfile::Builder::new();
    builder.prefix("lobby-speech-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let dir = builder.tempdir().map_err(io)?;
    let file = dir.path().join("speech.wav");
    crate::config_store::write_atomic(&file, &wav(audio)).map_err(io)?;
    let path = file.to_string_lossy();

    let [program, args @ ..] = router.settings.command.as_slice() else {
        return Err(SttError::fatal("there is no command"));
    };
    let mut command = Command::new(program);
    command
        .args(args.iter().map(|a| a.replace("{file}", &path)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    process::prepare(&mut command);
    let mut child = command
        .spawn()
        .map_err(|e| SttError::fatal(format!("could not start \"{program}\": {e}")))?;
    // Ends what it started as well, when this is dropped.
    let tree = process::Tree::of(&child);
    let (Some(out), Some(err)) = (child.stdout.take(), child.stderr.take()) else {
        return Err(SttError::fatal("the program has no output"));
    };
    let (out, err, status) = tokio::join!(drain(out), drain(err), child.wait());
    drop(tree);
    let said = String::from_utf8_lossy(&err);
    if !said.trim().is_empty() {
        let tail: Vec<char> = said.trim().chars().rev().take(MAX_LOG_CHARS).collect();
        let tail: String = tail.into_iter().rev().collect();
        // Debug form: it is a program's output, on its way to a terminal.
        tracing::info!(said = ?tail, "speech command");
    }
    let status = status.map_err(|e| SttError::fatal(format!("the command was lost: {e}")))?;
    if !status.success() {
        return Err(SttError::fatal(format!("the command ended with {status}")));
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}
