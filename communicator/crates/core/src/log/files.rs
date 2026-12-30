//! Log files on disk: `<start>_<app>.json` and `.csv.gz`, written atomically, the oldest pruned by count.

use std::collections::BTreeSet;
use std::fs;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

use super::export::{csv_values, gzip, name_of, summary_json, timeline_csv};
use super::{LogColumn, SessionData};
use crate::atomic::write_file;
use crate::session::SessionInfo;

fn local(unix_time: i64) -> libc::tm {
    let t = unix_time as libc::time_t;
    // SAFETY: both pointers are to live values of the right types; a zeroed tm is a valid one.
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&t, &mut tm);
        tm
    }
}

fn date(tm: &libc::tm) -> String {
    format!("{:04}-{:02}-{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday)
}

/// Local `YYYY-MM-DD_HHMMSS`: file names sort by time.
pub fn file_time(unix_time: i64) -> String {
    let tm = local(unix_time);
    format!("{}_{:02}{:02}{:02}", date(&tm), tm.tm_hour, tm.tm_min, tm.tm_sec)
}

pub fn date_time(unix_time: i64) -> String {
    let tm = local(unix_time);
    format!("{} {}", date(&tm), clock_time(unix_time))
}

pub fn clock_time(unix_time: i64) -> String {
    let tm = local(unix_time);
    format!("{:02}:{:02}:{:02}", tm.tm_hour, tm.tm_min, tm.tm_sec)
}

/// The app's name (its key if none) with anything but `[A-Za-z0-9_-]` made `-`, at most 40 bytes. No `.`: pruning
/// takes a stem to end at the first one.
pub fn file_safe_app(info: &SessionInfo) -> String {
    let name = if info.app_name.is_empty() { &info.app_key } else { &info.app_name };
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= 40 {
            break;
        }
    }
    match out.trim_end_matches('-') {
        "" => "app".into(),
        trimmed => trimmed.into(),
    }
}

/// The stem of a log file of ours, `None` for anything else.
pub fn owned_log_file(name: &str) -> Option<&str> {
    const TIME: &[u8] = b"dddd-dd-dd_dddddd_";
    let timed = name.len() > TIME.len()
        && name.bytes().zip(TIME).all(|(c, &t)| if t == b'd' { c.is_ascii_digit() } else { c == t });
    if !timed {
        return None;
    }
    let (stem, suffix) = name.split_at(name.find('.')?);
    let plain = stem.len() > TIME.len()
        && stem[TIME.len()..].bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-');
    (plain && matches!(suffix, ".json" | ".csv.gz" | ".csv")).then_some(stem)
}

/// Deletes our oldest log files beyond `keep` stems. Anything else in the folder is neither counted nor touched, and
/// neither is `skip_stem` (the recording being written).
pub fn prune_by_count(dir: &Path, keep: usize, skip_stem: &str) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let files: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter_map(|e| {
            let stem = owned_log_file(e.file_name().to_str()?)?.to_string();
            (stem != skip_stem).then(|| (stem, e.path()))
        })
        .collect();
    let stems: BTreeSet<&str> = files.iter().map(|(stem, _)| stem.as_str()).collect();
    let drop: BTreeSet<&str> = stems.iter().copied().take(stems.len().saturating_sub(keep)).collect();
    for (stem, path) in &files {
        if drop.contains(stem.as_str()) {
            let _ = fs::remove_file(path);
        }
    }
}

/// Writes `<stem>.json` and `<stem>.csv.gz`, then keeps the newest `keep` stems.
pub fn write_session(dir: &Path, stem: &str, s: &SessionData, columns: &[LogColumn], keep: usize) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    write_file(&dir.join(format!("{stem}.json")), summary_json(s, columns).as_bytes())?;
    let csv = gzip(&timeline_csv(&s.timeline, columns, s.info.start_unix))?;
    write_file(&dir.join(format!("{stem}.csv.gz")), &csv)?;
    prune_by_count(dir, keep, "");
    Ok(())
}

/// Appends rows to a CSV while recording, flushed every few seconds.
pub struct RecordWriter {
    file: fs::File,
    path: PathBuf,
    pending: String,
    last_flush: f64,
    rows: u64,
    failed: bool,
}

impl RecordWriter {
    pub fn open(path: &Path, columns: &[LogColumn]) -> io::Result<Self> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let names: Vec<String> = columns.iter().map(|c| name_of(c.id)).collect();
        Ok(Self {
            file: fs::File::create(path)?,
            path: path.into(),
            pending: format!("unix,{}\n", names.join(",")),
            last_flush: f64::NEG_INFINITY,
            rows: 0,
            failed: false,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn rows(&self) -> u64 {
        self.rows
    }

    /// A write or flush failed: the CSV is incomplete.
    pub fn failed(&self) -> bool {
        self.failed
    }

    pub fn add(&mut self, unix_time: i64, values: &[f32], now: f64, flush_sec: f64) {
        self.pending.push_str(&unix_time.to_string());
        csv_values(&mut self.pending, values.iter().copied());
        self.pending.push('\n');
        self.rows += 1;
        if now - self.last_flush >= flush_sec {
            self.flush();
            self.last_flush = now;
        }
    }

    pub fn flush(&mut self) {
        self.failed |= self.file.write_all(self.pending.as_bytes()).and_then(|()| self.file.flush()).is_err();
        self.pending.clear();
    }
}

impl Drop for RecordWriter {
    fn drop(&mut self) {
        self.flush();
    }
}
