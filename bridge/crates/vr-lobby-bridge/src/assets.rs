//! Files for the room: what they are by their first bytes, reading one an agent named, and handing
//! one to the page. The limits repeat `web/src/world/types.ts`; the page checks every asset again,
//! and more closely.

use std::io::Read;
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};

use crate::page_link::{PUT_TIMEOUT, PageError, PageLink};

pub const MAX_ASSET_BYTES: usize = 4 * 1024 * 1024;

/// The types an asset can have, with the file extensions each goes by.
pub const ASSET_TYPES: [(&str, &[&str]); 7] = [
    ("model/gltf-binary", &["glb"]),
    ("image/png", &["png"]),
    ("image/jpeg", &["jpg", "jpeg"]),
    ("image/webp", &["webp"]),
    ("audio/mpeg", &["mp3"]),
    ("audio/ogg", &["ogg", "oga", "opus"]),
    ("audio/wav", &["wav"]),
];

pub fn is_asset_type(mime: &str) -> bool {
    ASSET_TYPES.iter().any(|(m, _)| *m == mime)
}

fn too_big() -> String {
    format!(
        "at most {MAX_ASSET_BYTES} (4 MiB) are allowed. Make it smaller: fewer triangles, smaller pictures, or a compressed sound"
    )
}

/// What a file's first bytes say it is; `None` for anything that is not an asset type.
pub fn sniff(bytes: &[u8]) -> Option<&'static str> {
    let at = |from: usize, magic: &[u8]| bytes.get(from..from + magic.len()) == Some(magic);
    if at(0, b"glTF") {
        Some("model/gltf-binary")
    } else if at(0, b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if at(0, b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if at(0, b"RIFF") && at(8, b"WEBP") {
        Some("image/webp")
    } else if at(0, b"RIFF") && at(8, b"WAVE") {
        Some("audio/wav")
    } else if at(0, b"OggS") {
        Some("audio/ogg")
    // An MP3 begins with a tag or straight with a frame of layer III.
    } else if at(0, b"ID3") || matches!(bytes, [0xff, second, ..] if second & 0xe6 == 0xe2) {
        Some("audio/mpeg")
    } else {
        None
    }
}

/// Reads a file an agent named, if it looks like an asset. The checks are also what keeps this
/// from being a way to read any file: nothing about the contents of another file gets into an
/// error. Blocking: call it off the runtime.
pub fn read_file(path: &str) -> Result<(&'static str, Vec<u8>), PageError> {
    let file = Path::new(path);
    if !file.is_absolute() {
        return Err(PageError::invalid(format!(
            "path must be absolute; \"{path}\" is relative, and the bridge does not know your working folder"
        )));
    }
    let extension = file
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let Some(&(expected, _)) = ASSET_TYPES
        .iter()
        .find(|(_, list)| list.contains(&extension.as_str()))
    else {
        let hint = if extension == "gltf" {
            " Export the model as one self-contained .glb."
        } else {
            ""
        };
        let all: Vec<String> = ASSET_TYPES
            .iter()
            .flat_map(|(_, list)| list.iter().map(|e| format!(".{e}")))
            .collect();
        let shown = if extension.is_empty() {
            path.to_owned()
        } else {
            format!(".{extension}")
        };
        return Err(PageError::invalid(format!(
            "\"{shown}\" files are not supported; use {}.{hint}",
            all.join(", ")
        )));
    };
    let io_error = |e: std::io::Error| {
        if e.kind() == std::io::ErrorKind::NotFound {
            PageError::new(
                "not_found",
                format!("there is no file {path} on the computer the bridge runs on"),
            )
        } else {
            PageError::invalid(format!("{path} cannot be read: {e}"))
        }
    };
    // Looked at before it is opened: opening a pipe would wait for a writer.
    let metadata = std::fs::metadata(file).map_err(io_error)?;
    if !metadata.is_file() {
        return Err(PageError::invalid(format!(
            "{path} cannot be read: it is not a file"
        )));
    }
    if metadata.len() > MAX_ASSET_BYTES as u64 {
        return Err(PageError::new(
            "limit",
            format!("{path} is {} bytes; {}", metadata.len(), too_big()),
        ));
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    // Bounded by hand: the file may grow while it is read.
    std::fs::File::open(file)
        .map_err(io_error)?
        .take(MAX_ASSET_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(io_error)?;
    if bytes.len() > MAX_ASSET_BYTES {
        return Err(PageError::new(
            "limit",
            format!("{path} is too big; {}", too_big()),
        ));
    }
    if sniff(&bytes) != Some(expected) {
        return Err(PageError::invalid(format!(
            "{path} is not really a .{extension} file: its contents do not match its extension"
        )));
    }
    Ok((expected, bytes))
}

pub fn encode(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

/// Gives an asset to the page, which checks it, keeps it and returns its hash.
pub async fn put(
    page: &PageLink,
    mime: Option<&str>,
    data_b64: String,
) -> Result<Value, PageError> {
    if data_b64.len() > MAX_ASSET_BYTES.div_ceil(3) * 4 {
        return Err(PageError::new(
            "limit",
            format!(
                "the asset is about {} bytes; {}",
                data_b64.len() / 4 * 3,
                too_big()
            ),
        ));
    }
    let mut args = json!({ "data_b64": data_b64 });
    if let Some(mime) = mime {
        args["mime"] = json!(mime);
    }
    page.request("asset_put", args, PUT_TIMEOUT).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_are_known_by_their_first_bytes() {
        assert_eq!(sniff(b"glTF...."), Some("model/gltf-binary"));
        assert_eq!(sniff(b"RIFF....WAVEfmt "), Some("audio/wav"));
        assert_eq!(sniff(b"RIFF....WEBP"), Some("image/webp"));
        assert_eq!(sniff(&[0xff, 0xfb, 0x90]), Some("audio/mpeg"));
        assert_eq!(sniff(&[0xff, 0xd8, 0xff]), Some("image/jpeg"));
        assert_eq!(sniff(b"RIFF"), None);
        assert_eq!(sniff(b""), None);
    }

    #[test]
    fn only_assets_can_be_read() {
        let dir = tempfile::tempdir().unwrap();
        let secret = dir.path().join("secret.png");
        std::fs::write(&secret, "password").unwrap();
        let error = read_file(secret.to_str().unwrap()).unwrap_err();
        assert!(!error.message.contains("password"));
        assert_eq!(error.code, "invalid");
        assert_eq!(read_file("relative.png").unwrap_err().code, "invalid");
        let missing = dir.path().join("missing.png");
        assert_eq!(
            read_file(missing.to_str().unwrap()).unwrap_err().code,
            "not_found"
        );
        std::fs::write(&secret, b"\x89PNG\r\n\x1a\nrest").unwrap();
        assert_eq!(read_file(secret.to_str().unwrap()).unwrap().0, "image/png");
    }
}
