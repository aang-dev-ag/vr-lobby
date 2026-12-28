//! One tray per configuration folder. The first holds a lock; a later one leaves it a word and
//! ends.

use std::fs::{File, OpenOptions, TryLockError};
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::config_store::{create_private_dir, write_atomic};

const LOCK: &str = "tray.lock";
const SIGNAL: &str = "tray.signal";

/// What a word left for the running tray may say.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    /// Someone started another: it is there already.
    Show,
    Restart,
    Quit,
}

impl Signal {
    fn word(self) -> &'static str {
        match self {
            Self::Show => "show",
            Self::Restart => "restart",
            Self::Quit => "quit",
        }
    }

    fn of(word: &str) -> Option<Self> {
        [Self::Show, Self::Restart, Self::Quit]
            .into_iter()
            .find(|s| s.word() == word.trim())
    }
}

/// Held as long as the tray runs; the system lets go of it when the process ends.
#[derive(Debug)]
pub struct Instance {
    _lock: File,
    signal: PathBuf,
}

fn open(dir: &Path) -> io::Result<File> {
    create_private_dir(dir)?;
    OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join(LOCK))
}

impl Instance {
    /// None when another holds it. With `wait`, gives that one time to end: a restart starts the
    /// new tray before the old one is gone.
    pub fn acquire(dir: &Path, wait: Duration) -> io::Result<Option<Self>> {
        let lock = open(dir)?;
        let until = Instant::now() + wait;
        loop {
            match lock.try_lock() {
                Ok(()) => break,
                Err(TryLockError::Error(error)) => return Err(error),
                Err(TryLockError::WouldBlock) if Instant::now() < until => {
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(TryLockError::WouldBlock) => return Ok(None),
            }
        }
        let signal = dir.join(SIGNAL);
        // What was left for an earlier one is not for this one.
        let _ = std::fs::remove_file(&signal);
        Ok(Some(Self {
            _lock: lock,
            signal,
        }))
    }

    /// The word someone left, once.
    pub fn take(&self) -> Option<Signal> {
        let word = std::fs::read_to_string(&self.signal).ok()?;
        let _ = std::fs::remove_file(&self.signal);
        Signal::of(&word)
    }
}

/// Whether a tray runs on this folder.
pub fn running(dir: &Path) -> bool {
    matches!(
        open(dir).map(|lock| lock.try_lock()),
        Ok(Err(TryLockError::WouldBlock))
    )
}

/// Leaves a word for the tray that runs.
pub fn send(dir: &Path, signal: Signal) -> io::Result<()> {
    create_private_dir(dir)?;
    write_atomic(&dir.join(SIGNAL), signal.word().as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_one_holds_it_and_hears_the_others() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!running(dir.path()));
        send(dir.path(), Signal::Quit).unwrap();
        let first = Instance::acquire(dir.path(), Duration::ZERO)
            .unwrap()
            .unwrap();
        assert_eq!(first.take(), None, "a word from before is dropped");
        assert!(running(dir.path()));
        assert!(
            Instance::acquire(dir.path(), Duration::ZERO)
                .unwrap()
                .is_none()
        );
        send(dir.path(), Signal::Show).unwrap();
        assert_eq!(first.take(), Some(Signal::Show));
        assert_eq!(first.take(), None);
        drop(first);
        assert!(
            Instance::acquire(dir.path(), Duration::from_secs(1))
                .unwrap()
                .is_some()
        );
    }
}
