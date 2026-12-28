//! One recording: it grows while the player speaks, and is kept whole until it has been written
//! down, so that a backend that failed can be given all of it again.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use tokio::sync::watch;

#[derive(Debug, Clone, Copy)]
struct Progress {
    len: usize,
    done: bool,
}

#[derive(Debug)]
pub struct Utterance {
    audio: Mutex<Vec<u8>>,
    progress: watch::Sender<Progress>,
}

impl Utterance {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            audio: Mutex::default(),
            progress: watch::Sender::new(Progress {
                len: 0,
                done: false,
            }),
        })
    }

    fn audio(&self) -> MutexGuard<'_, Vec<u8>> {
        self.audio.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn push(&self, pcm: &[u8]) {
        let len = {
            let mut audio = self.audio();
            audio.extend_from_slice(pcm);
            audio.len()
        };
        self.progress.send_modify(|p| p.len = len);
    }

    /// The player let go of the button.
    pub fn finish(&self) {
        self.progress.send_modify(|p| p.done = true);
    }

    pub fn len(&self) -> usize {
        self.progress.borrow().len
    }

    pub fn done(&self) -> bool {
        self.progress.borrow().done
    }

    /// The bytes from `from` to `to`, or what there is of them.
    pub fn slice(&self, from: usize, to: usize) -> Vec<u8> {
        let audio = self.audio();
        let to = to.min(audio.len());
        audio[from.min(to)..to].to_vec()
    }

    pub fn all(&self) -> Vec<u8> {
        self.audio().clone()
    }

    /// Resolves once the recording has ended.
    pub async fn finished(&self) {
        let mut progress = self.progress.subscribe();
        // The sender is `self`, so this cannot fail.
        let _ = progress.wait_for(|p| p.done).await;
    }

    /// Reads the recording from its start, in pieces, as it grows.
    pub fn reader(self: &Arc<Self>) -> Reader {
        Reader {
            progress: self.progress.subscribe(),
            utterance: self.clone(),
            at: 0,
        }
    }
}

/// The most a [`Reader`] gives at once: half a second.
const PIECE: usize = 16_000;

pub struct Reader {
    utterance: Arc<Utterance>,
    progress: watch::Receiver<Progress>,
    at: usize,
}

impl Reader {
    /// The next piece, or None once the recording has ended and all of it has been read. It may be
    /// dropped while it waits without anything being lost.
    pub async fn next(&mut self) -> Option<Vec<u8>> {
        let at = self.at;
        // Whole samples only, until the end.
        let done = {
            let progress = self
                .progress
                .wait_for(|p| p.done || p.len >= at + 2)
                .await
                .ok()?;
            progress.done
        };
        let mut piece = self.utterance.slice(at, at + PIECE);
        piece.truncate(piece.len() & !1);
        if piece.is_empty() && done {
            return None;
        }
        self.at += piece.len();
        Some(piece)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_reader_follows_the_recording_and_can_start_again() {
        let utterance = Utterance::new();
        let mut reader = utterance.reader();
        utterance.push(&[1, 2, 3]);
        assert_eq!(reader.next().await, Some(vec![1, 2]));
        utterance.push(&[4]);
        utterance.finish();
        assert_eq!(reader.next().await, Some(vec![3, 4]));
        assert_eq!(reader.next().await, None);
        assert_eq!(utterance.reader().next().await, Some(vec![1, 2, 3, 4]));
    }
}
