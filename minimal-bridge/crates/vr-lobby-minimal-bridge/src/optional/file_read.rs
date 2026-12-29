//! `fs.read`: the bytes of one file inside the configured roots, after links are followed.

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use vr_lobby_minimal_bridge_proto::BridgeFrame;

use crate::contracts::MAX_BODY_BYTES;
use crate::paths::expand_tilde;

/// One answer for a missing file and one outside the roots, so that neither shows what exists.
const OUTSIDE: &str = "not a file in the allowed folders";
const TOO_LARGE: &str = "the file is too large";

/// `~` and `~/…` as the home folder; as it is where that is not known.
fn expand(path: &Path) -> PathBuf {
    expand_tilde(path).unwrap_or_else(|_| path.to_owned())
}

fn read(path: &str, roots: &[PathBuf]) -> Result<Vec<u8>, &'static str> {
    let path = expand(Path::new(path));
    // Roots and file are resolved now, so that a link changed since the start counts as what it
    // is. A relative path is looked for below each root; joining an absolute one leaves it as is.
    let found = roots
        .iter()
        .filter_map(|root| std::fs::canonicalize(expand(root)).ok())
        .find_map(|root| {
            let file = std::fs::canonicalize(root.join(&path)).ok()?;
            // Asked before opening: opening a pipe would wait for a writer.
            let regular = std::fs::metadata(&file).is_ok_and(|found| found.is_file());
            (file.starts_with(root) && regular).then_some(file)
        });
    let path = found.ok_or(OUTSIDE)?;
    let unreadable = "the file cannot be read";
    let file = File::open(&path).map_err(|_| unreadable)?;
    let mut body = Vec::new();
    file.take(MAX_BODY_BYTES as u64 + 1)
        .read_to_end(&mut body)
        .map_err(|_| unreadable)?;
    if body.len() > MAX_BODY_BYTES {
        return Err(TOO_LARGE);
    }
    Ok(body)
}

pub(super) async fn answer(req_id: u32, path: String, roots: Vec<PathBuf>) -> BridgeFrame {
    let read = tokio::task::spawn_blocking(move || read(&path, &roots))
        .await
        .unwrap_or(Err("the file cannot be read"));
    match read {
        Ok(body) => BridgeFrame::FsReadResult {
            req_id,
            ok: true,
            size_bytes: Some(body.len() as u64),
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
