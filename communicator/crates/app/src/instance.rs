//! One copy at a time: a second start asks the first to show or hide its panel, as `headset/main.cpp` of
//! frame-perf-overlay does. And the signals.

use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::path::Path;
use std::sync::mpsc::Sender;
use std::time::Duration;

use signal_hook::consts::{SIGINT, SIGTERM, SIGUSR1, SIGUSR2};

use crate::wake::Wake;

pub enum Lock {
    /// Ours while the file is open.
    Held(Option<File>),
    /// Another copy runs; its process id if it could be read.
    Taken(Option<i32>),
}

pub fn lock(path: &Path) -> Lock {
    let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path);
    let mut file = match file {
        Ok(file) => file,
        Err(error) => {
            log::warn!("startup: {}: {error}; starting without the one-copy check", path.display());
            return Lock::Held(None);
        }
    };
    // SAFETY: the descriptor is open.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        let _ = file.set_len(0).and_then(|()| writeln!(file, "{}", std::process::id()));
        return Lock::Held(Some(file));
    }
    // The holder may not have written its number yet.
    for _ in 0..10 {
        let mut text = String::new();
        if let Some(pid) =
            File::open(path).and_then(|mut f| f.read_to_string(&mut text)).ok().and_then(|_| text.trim().parse().ok())
        {
            return Lock::Taken(Some(pid));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Lock::Taken(None)
}

pub fn signal(pid: i32, signal: i32) -> bool {
    // SAFETY: sends a signal; a pid that is gone is refused.
    pid > 0 && unsafe { libc::kill(pid, signal) } == 0
}

/// Whether systemd started this process as our own unit. Children of Steam inherit `INVOCATION_ID`, so the control
/// group is asked instead.
pub fn running_as_service() -> bool {
    std::fs::read_to_string("/proc/self/cgroup")
        .is_ok_and(|text| text.contains(&format!("/{}", crate::autostart::UNIT)))
}

/// SIGTERM and SIGINT stop, SIGUSR1 shows or hides the panel, SIGUSR2 writes the debug dump. Each arrives as a
/// [`Wake::Signal`].
pub fn forward_signals(wake: Sender<Wake>) -> std::io::Result<()> {
    let mut signals = signal_hook::iterator::Signals::new([SIGTERM, SIGINT, SIGUSR1, SIGUSR2])?;
    std::thread::Builder::new().name("comm-signals".into()).spawn(move || {
        for signal in signals.forever() {
            if wake.send(Wake::Signal(signal)).is_err() {
                break;
            }
        }
    })?;
    Ok(())
}
