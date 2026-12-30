//! sysfs and procfs files kept open: reading again from offset 0 gives the current value.

use std::fs::{self, File};
use std::os::unix::fs::FileExt;
use std::path::Path;

/// A file that may not be there.
#[derive(Default)]
pub struct Source(Option<File>);

impl Source {
    pub fn open(path: impl AsRef<Path>) -> Self {
        Self(File::open(path).ok())
    }

    pub fn present(&self) -> bool {
        self.0.is_some()
    }

    /// The first `limit - 1` bytes.
    pub fn read(&self, limit: usize) -> Option<String> {
        let mut buffer = vec![0; limit.saturating_sub(1)];
        let n = self.0.as_ref()?.read_at(&mut buffer, 0).ok()?;
        buffer.truncate(n);
        Some(String::from_utf8_lossy(&buffer).into_owned())
    }

    /// A short value without its line end, empty if it cannot be read.
    pub fn text(&self) -> String {
        self.read(64).unwrap_or_default().trim_end_matches([' ', '\n']).to_string()
    }

    /// The leading integer.
    pub fn int(&self) -> Option<i64> {
        leading_int(&self.read(64)?)
    }

    /// The value divided by `divisor`, NaN if there is none.
    pub fn scaled(&self, divisor: f64) -> f64 {
        self.int().map_or(f64::NAN, |v| v as f64 / divisor)
    }
}

pub fn leading_int(text: &str) -> Option<i64> {
    let text = text.trim_start();
    let end = text.char_indices().find(|&(i, c)| !(c.is_ascii_digit() || (i == 0 && c == '-'))).map(|(i, _)| i);
    text[..end.unwrap_or(text.len())].parse().ok()
}

/// A small file read once (names, types, labels), empty if it cannot be read.
pub fn read_small(path: impl AsRef<Path>) -> String {
    fs::read_to_string(path).unwrap_or_default().trim_end_matches([' ', '\n', '\r']).to_string()
}

/// The names in a folder that start with `prefix`, in natural order (`hwmon2` before `hwmon10`).
pub fn list_dir(dir: &Path, prefix: &str) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|name| name.starts_with(prefix))
        .collect();
    names.sort_by_cached_key(|name| {
        let head = name.trim_end_matches(|c: char| c.is_ascii_digit());
        (head.to_string(), name[head.len()..].parse::<u64>().ok(), name.clone())
    });
    names
}
