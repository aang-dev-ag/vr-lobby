//! `fs.read` and `fs.list`: the files inside the configured roots, after links are followed.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use vr_lobby_minimal_bridge_proto::{BridgeFrame, FsEntry};

use crate::contracts::MAX_BODY_BYTES;
use crate::paths::expand_tilde;

/// One answer for a missing file and one outside the roots, so that neither shows what exists.
const OUTSIDE: &str = "not a file in the allowed folders";
const NO_FOLDER: &str = "not a folder in the allowed folders";
const UNREADABLE: &str = "the file cannot be read";
const TOO_LARGE: &str = "the file is too large";
/// Entries of one folder in one answer.
const MAX_ENTRIES: usize = 2000;

/// `~` and `~/…` as the home folder; as it is where that is not known.
fn expand(path: &Path) -> PathBuf {
    expand_tilde(path).unwrap_or_else(|_| path.to_owned())
}

/// The file or folder the path names, and the root it is in. Roots and target are resolved now, so
/// that a link changed since the start counts as what it is. A relative path is looked for below
/// each root; joining an absolute one leaves it as is.
fn find(path: &str, roots: &[PathBuf], folder: bool) -> Option<(PathBuf, PathBuf)> {
    let path = expand(Path::new(path));
    roots
        .iter()
        .filter_map(|root| std::fs::canonicalize(expand(root)).ok())
        .find_map(|root| {
            let found = std::fs::canonicalize(root.join(&path)).ok()?;
            // Asked before opening: opening a pipe would wait for a writer.
            let fits = std::fs::metadata(&found).is_ok_and(|found| match folder {
                true => found.is_dir(),
                false => found.is_file(),
            });
            (found.starts_with(&root) && fits).then_some((found, root))
        })
}

/// The bytes and the size of the whole file. Without a part asked for, a file too large for one
/// answer is refused rather than cut.
fn read(
    path: &str,
    roots: &[PathBuf],
    offset: Option<u64>,
    length: Option<u32>,
) -> Result<(Vec<u8>, u64), &'static str> {
    let (path, _) = find(path, roots, false).ok_or(OUTSIDE)?;
    let mut file = File::open(&path).map_err(|_| UNREADABLE)?;
    let size = file.metadata().map_err(|_| UNREADABLE)?.len();
    let whole = offset.is_none() && length.is_none();
    if let Some(offset) = offset {
        file.seek(SeekFrom::Start(offset)).map_err(|_| UNREADABLE)?;
    }
    let most = match length {
        Some(length) => (length as usize).min(MAX_BODY_BYTES),
        None if whole => MAX_BODY_BYTES + 1,
        None => MAX_BODY_BYTES,
    };
    let mut body = Vec::new();
    file.take(most as u64)
        .read_to_end(&mut body)
        .map_err(|_| UNREADABLE)?;
    if body.len() > MAX_BODY_BYTES {
        return Err(TOO_LARGE);
    }
    Ok((body, size))
}

fn entry(name: String, found: &std::fs::Metadata) -> FsEntry {
    let since = |time: std::time::SystemTime| time.duration_since(UNIX_EPOCH).ok();
    FsEntry {
        name,
        dir: found.is_dir(),
        size_bytes: if found.is_file() { found.len() } else { 0 },
        modified_ms: found
            .modified()
            .ok()
            .and_then(since)
            .map(|time| time.as_millis() as u64),
    }
}

/// What the folder holds, by name; for an empty path, the allowed folders themselves. A link that
/// leads out of the roots is left out, as are names that are no text.
fn list(path: &str, roots: &[PathBuf]) -> Result<(Vec<FsEntry>, bool), &'static str> {
    if path.is_empty() {
        let roots = roots.iter().filter_map(|root| {
            let root = expand(root);
            let found = std::fs::metadata(&root).ok()?;
            Some(entry(root.to_str()?.to_owned(), &found))
        });
        return Ok((roots.collect(), false));
    }
    let (folder, root) = find(path, roots, true).ok_or(NO_FOLDER)?;
    let listing = std::fs::read_dir(&folder).map_err(|_| "the folder cannot be read")?;
    let mut entries: Vec<FsEntry> = listing
        .filter_map(|found| {
            let found = found.ok()?;
            let mut about = found.metadata().ok()?;
            if about.is_symlink() {
                let target = std::fs::canonicalize(found.path()).ok()?;
                if !target.starts_with(&root) {
                    return None;
                }
                about = std::fs::metadata(target).ok()?;
            }
            Some(entry(found.file_name().into_string().ok()?, &about))
        })
        .collect();
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    let truncated = entries.len() > MAX_ENTRIES;
    entries.truncate(MAX_ENTRIES);
    Ok((entries, truncated))
}

pub(super) async fn answer(
    req_id: u32,
    path: String,
    roots: Vec<PathBuf>,
    offset: Option<u64>,
    length: Option<u32>,
) -> BridgeFrame {
    let read = tokio::task::spawn_blocking(move || read(&path, &roots, offset, length))
        .await
        .unwrap_or(Err(UNREADABLE));
    match read {
        Ok((body, size)) => BridgeFrame::FsReadResult {
            req_id,
            ok: true,
            size_bytes: Some(size),
            body_b64: Some(STANDARD.encode(body)),
            error: None,
        },
        Err(error) => BridgeFrame::FsReadResult {
            req_id,
            ok: false,
            body_b64: None,
            size_bytes: None,
            error: Some(error.to_owned()),
        },
    }
}

pub(super) async fn listing(req_id: u32, path: String, roots: Vec<PathBuf>) -> BridgeFrame {
    let listed = tokio::task::spawn_blocking(move || list(&path, &roots))
        .await
        .unwrap_or(Err("the folder cannot be read"));
    match listed {
        Ok((entries, truncated)) => BridgeFrame::FsListed {
            req_id,
            ok: true,
            entries: Some(entries),
            truncated: Some(truncated),
            error: None,
        },
        Err(error) => BridgeFrame::FsListed {
            req_id,
            ok: false,
            entries: None,
            truncated: None,
            error: Some(error.to_owned()),
        },
    }
}
