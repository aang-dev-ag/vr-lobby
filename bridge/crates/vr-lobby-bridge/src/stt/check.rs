//! `stt-check`: one recording through a backend, the way a client's goes, printed as it comes.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::time::{Instant, sleep};
use vr_lobby_bridge_proto::stt::ListenEvent;

use super::audio::BYTES_PER_SECOND;
use super::{Input, SttRouter};

/// Sends `pcm` as fast as it was spoken, or at once with `fast`, and prints the partials (`…`),
/// the results (`=`) and how long the result took after the last of the sound.
pub async fn check(router: Arc<SttRouter>, pcm: Vec<u8>, fast: bool) -> Result<(), String> {
    let (input, received) = mpsc::unbounded_channel();
    let (output, mut events) = mpsc::channel(64);
    let session = tokio::spawn(router.session(None, received, output));
    let started = Instant::now();
    let feeding = tokio::spawn(async move {
        for tenth in pcm.chunks(BYTES_PER_SECOND / 10) {
            if input.send(Input::Audio(tenth.to_vec())).is_err() {
                break;
            }
            if !fast {
                sleep(Duration::from_millis(100)).await;
            }
        }
        let ended = Instant::now();
        let _ = input.send(Input::Finalize);
        let _ = input.send(Input::Close);
        ended
    });
    let mut failure = None;
    while let Some(event) = events.recv().await {
        let at = started.elapsed().as_secs_f64();
        match event {
            ListenEvent::Results {
                is_final, channel, ..
            } => {
                let text = channel.alternatives.first().map_or("", |a| &a.transcript);
                let mark = if is_final { '=' } else { '…' };
                // Debug form: a server's words, on their way to a terminal.
                println!("{at:6.2}s {mark} {text:?}");
            }
            ListenEvent::Error { code, message } => failure = Some(format!("{code}: {message}")),
        }
    }
    if let Ok(ended) = feeding.await {
        println!(
            "{:.2}s after the end of the recording",
            ended.elapsed().as_secs_f64()
        );
    }
    let _ = session.await;
    match failure {
        Some(failure) => Err(failure),
        None => Ok(()),
    }
}
