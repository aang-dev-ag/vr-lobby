//! What an asset's bytes say they are: its MIME type, a picture's dimensions, and a sound's
//! duration. Read from headers alone before anything decodes the file. Matches
//! `web/src/world/assets/sniff.ts`.

use serde::{Deserialize, Serialize};
use vr_lobby_proto::world::WorldAssetMime;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorldAssetKind {
    Model,
    Image,
    Sound,
}

pub fn mime_str(mime: WorldAssetMime) -> &'static str {
    match mime {
        WorldAssetMime::GltfBinary => "model/gltf-binary",
        WorldAssetMime::ImagePng => "image/png",
        WorldAssetMime::ImageJpeg => "image/jpeg",
        WorldAssetMime::ImageWebp => "image/webp",
        WorldAssetMime::AudioMpeg => "audio/mpeg",
        WorldAssetMime::AudioOgg => "audio/ogg",
        WorldAssetMime::AudioWav => "audio/wav",
    }
}

pub fn parse_mime_str(s: &str) -> Option<WorldAssetMime> {
    match s {
        "model/gltf-binary" => Some(WorldAssetMime::GltfBinary),
        "image/png" => Some(WorldAssetMime::ImagePng),
        "image/jpeg" => Some(WorldAssetMime::ImageJpeg),
        "image/webp" => Some(WorldAssetMime::ImageWebp),
        "audio/mpeg" => Some(WorldAssetMime::AudioMpeg),
        "audio/ogg" => Some(WorldAssetMime::AudioOgg),
        "audio/wav" => Some(WorldAssetMime::AudioWav),
        _ => None,
    }
}

pub fn mime_kind(mime: WorldAssetMime) -> WorldAssetKind {
    match mime {
        WorldAssetMime::GltfBinary => WorldAssetKind::Model,
        WorldAssetMime::ImagePng | WorldAssetMime::ImageJpeg | WorldAssetMime::ImageWebp => {
            WorldAssetKind::Image
        }
        WorldAssetMime::AudioMpeg | WorldAssetMime::AudioOgg | WorldAssetMime::AudioWav => {
            WorldAssetKind::Sound
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageSize {
    pub width: u32,
    pub height: u32,
}

fn read_u16_be(bytes: &[u8], at: usize) -> Option<u16> {
    let slice = bytes.get(at..at.checked_add(2)?)?;
    Some(u16::from_be_bytes([slice[0], slice[1]]))
}

fn read_u16_le(bytes: &[u8], at: usize) -> Option<u16> {
    let slice = bytes.get(at..at.checked_add(2)?)?;
    Some(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_be(bytes: &[u8], at: usize) -> Option<u32> {
    let slice = bytes.get(at..at.checked_add(4)?)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_u32_le(bytes: &[u8], at: usize) -> Option<u32> {
    let slice = bytes.get(at..at.checked_add(4)?)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

/// Magic bytes only; `None` for anything that is not one of the room's asset types.
pub fn sniff_mime(bytes: &[u8]) -> Option<WorldAssetMime> {
    if bytes.len() < 12 {
        return None;
    }
    let four = &bytes[0..4];
    if four == b"glTF" {
        return Some(WorldAssetMime::GltfBinary);
    }
    if &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        return Some(WorldAssetMime::ImagePng);
    }
    if bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        return Some(WorldAssetMime::ImageJpeg);
    }
    if four == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(WorldAssetMime::ImageWebp);
    }
    if four == b"RIFF" && &bytes[8..12] == b"WAVE" {
        return Some(WorldAssetMime::AudioWav);
    }
    if four == b"OggS" {
        return Some(WorldAssetMime::AudioOgg);
    }
    if bytes.starts_with(b"ID3") || mp3_frame(bytes, 0).is_some() {
        return Some(WorldAssetMime::AudioMpeg);
    }
    None
}

/// Names of common files that are not taken, so that the refusal can say what the file is.
pub fn describe_unknown(bytes: &[u8]) -> &'static str {
    let start = &bytes[..bytes.len().min(16)];
    if start.starts_with(b"GIF8") {
        return "a GIF";
    }
    if start.starts_with(b"BM") {
        return "a BMP";
    }
    if start.starts_with(b"fLaC") {
        return "a FLAC file";
    }
    if start.starts_with(b"Kaydara FBX") {
        return "an FBX model";
    }
    if start.starts_with(b"PK") {
        return "a zip archive";
    }
    if start.starts_with(&[0xab, b'K', b'T', b'X']) {
        return "a KTX texture";
    }
    if start.get(4..8) == Some(b"ftyp") {
        return "an MP4, M4A, AVIF or HEIC file";
    }
    let trimmed = start
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .map_or(&[][..], |idx| &start[idx..]);
    if trimmed.starts_with(b"{") {
        return "JSON text (a .gltf? convert it to one self-contained .glb)";
    }
    if trimmed.starts_with(b"<") {
        return "XML or HTML text (an SVG? render it to PNG)";
    }
    "none of the types the room takes"
}

/// The size a picture's header declares; `None` when there is none to be found.
pub fn image_size(bytes: &[u8], mime: WorldAssetMime) -> Option<ImageSize> {
    let size = match mime {
        WorldAssetMime::ImagePng => png_size(bytes),
        WorldAssetMime::ImageJpeg => jpeg_size(bytes),
        WorldAssetMime::ImageWebp => webp_size(bytes),
        _ => None,
    }?;
    if size.width > 0 && size.height > 0 {
        Some(size)
    } else {
        None
    }
}

fn png_size(bytes: &[u8]) -> Option<ImageSize> {
    if bytes.len() < 24 || &bytes[12..16] != b"IHDR" {
        return None;
    }
    Some(ImageSize {
        width: read_u32_be(bytes, 16)?,
        height: read_u32_be(bytes, 20)?,
    })
}

fn jpeg_size(bytes: &[u8]) -> Option<ImageSize> {
    let mut at = 2usize;
    while at.checked_add(9)? <= bytes.len() {
        if bytes[at] != 0xff {
            return None;
        }
        let marker = bytes[at + 1];
        if marker == 0xff {
            at += 1; // padding
            continue;
        }
        // Start of frame; C4, C8 and CC in that range are other markers.
        if (0xc0..=0xcf).contains(&marker) && marker != 0xc4 && marker != 0xc8 && marker != 0xcc {
            return Some(ImageSize {
                width: read_u16_be(bytes, at + 7)? as u32,
                height: read_u16_be(bytes, at + 5)? as u32,
            });
        }
        if marker == 0xd9 || marker == 0xda {
            return None;
        }
        let bare = marker == 0x01 || (0xd0..=0xd8).contains(&marker);
        let step = if bare {
            2usize
        } else {
            2usize.checked_add(read_u16_be(bytes, at + 2)?.max(2) as usize)?
        };
        at = at.checked_add(step)?;
    }
    None
}

fn webp_size(bytes: &[u8]) -> Option<ImageSize> {
    if bytes.len() < 30 {
        return None;
    }
    match &bytes[12..16] {
        b"VP8 " => Some(ImageSize {
            width: (read_u16_le(bytes, 26)? & 0x3fff) as u32,
            height: (read_u16_le(bytes, 28)? & 0x3fff) as u32,
        }),
        b"VP8L" => {
            let bits = read_u32_le(bytes, 21)?;
            Some(ImageSize {
                width: (bits & 0x3fff) + 1,
                height: ((bits >> 14) & 0x3fff) + 1,
            })
        }
        b"VP8X" => Some(ImageSize {
            width: (read_u16_le(bytes, 24)? as u32 | ((bytes[26] as u32) << 16)) + 1,
            height: (read_u16_le(bytes, 27)? as u32 | ((bytes[29] as u32) << 16)) + 1,
        }),
        _ => None,
    }
}

/// Whether a picture's format header says it can have see-through parts.
pub fn has_alpha(bytes: &[u8], mime: WorldAssetMime) -> bool {
    match mime {
        WorldAssetMime::ImagePng => bytes.get(25).is_some_and(|&c| c == 4 || c == 6),
        WorldAssetMime::ImageWebp => {
            if bytes.len() < 21 {
                return false;
            }
            let kind = &bytes[12..16];
            kind == b"VP8L" || (kind == b"VP8X" && (bytes[20] & 0x10) != 0)
        }
        _ => false,
    }
}

/// How long a sound plays, in seconds; `None` when the file is broken.
pub fn sound_seconds(bytes: &[u8], mime: WorldAssetMime) -> Option<f64> {
    let seconds = match mime {
        WorldAssetMime::AudioWav => wav_seconds(bytes),
        WorldAssetMime::AudioOgg => ogg_seconds(bytes),
        WorldAssetMime::AudioMpeg => mp3_seconds(bytes),
        _ => None,
    }?;
    if seconds.is_finite() && seconds > 0.0 {
        Some(seconds)
    } else {
        None
    }
}

fn wav_seconds(bytes: &[u8]) -> Option<f64> {
    let mut bytes_per_second = 0.0f64;
    let mut at = 12usize;
    while at.checked_add(8)? <= bytes.len() {
        let id = &bytes[at..at + 4];
        let size = read_u32_le(bytes, at + 4)? as u64;
        if id == b"fmt " && at.checked_add(24)? <= bytes.len() {
            let channels = read_u16_le(bytes, at + 10)?;
            if !(1..=8).contains(&channels) {
                return None;
            }
            let sample_rate = read_u32_le(bytes, at + 12)? as f64;
            let bits_per_sample = read_u16_le(bytes, at + 22)? as f64;
            // Computed from parts: the byte rate in the header is a second opinion that can be wrong.
            bytes_per_second = (channels as f64 * sample_rate * bits_per_sample) / 8.0;
        } else if id == b"data" {
            // A streaming writer leaves the size at its maximum.
            let avail = (bytes.len() - at - 8) as u64;
            return if bytes_per_second > 0.0 {
                Some((size.min(avail) as f64) / bytes_per_second)
            } else {
                None
            };
        }
        let step = 8u64.checked_add(size)?.checked_add(size & 1)?;
        let step_usize = usize::try_from(step).ok()?;
        at = at.checked_add(step_usize)?;
    }
    None
}

/// The granule position on the last page over the sample rate in the first.
fn ogg_seconds(bytes: &[u8]) -> Option<f64> {
    if bytes.len() < 28 {
        return None;
    }
    let head = 27usize.checked_add(bytes[26] as usize)?;
    let rate = if bytes.get(head..head.checked_add(8)?) == Some(b"OpusHead") {
        48_000u32
    } else if bytes.get(head.checked_add(1)?..head.checked_add(7)?) == Some(b"vorbis") {
        read_u32_le(bytes, head.checked_add(12)?)?
    } else {
        return None;
    };
    if rate == 0 {
        return None;
    }

    let mut last = 0u64;
    let mut at = 0usize;
    while at.checked_add(27).is_some_and(|end| end <= bytes.len()) {
        if &bytes[at..at + 4] != b"OggS" {
            return None;
        }
        let low = read_u32_le(bytes, at + 6)? as u64;
        let high = read_u32_le(bytes, at + 10)?;
        // All ones: no packet ends on this page.
        if high != u32::MAX {
            let granule = ((high as u64) << 32) | low;
            if granule > last {
                last = granule;
            }
        }
        let segments = bytes[at + 26] as usize;
        let Some(table_end) = at.checked_add(27).and_then(|x| x.checked_add(segments)) else {
            break;
        };
        if table_end > bytes.len() {
            break;
        }
        let body: usize = bytes[at + 27..table_end]
            .iter()
            .map(|&b| b as usize)
            .sum();
        let Some(next) = table_end.checked_add(body) else {
            break;
        };
        at = next;
    }
    Some(last as f64 / rate as f64)
}

const MP3_KBPS_V1: [u32; 15] = [
    0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
];
const MP3_KBPS_V2: [u32; 15] = [
    0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160,
];
const MP3_RATES: [u32; 3] = [44_100, 48_000, 32_000];

struct Mp3Frame {
    length: usize,
    seconds: f64,
}

/// The layer III frame that starts at `at`, or `None`.
fn mp3_frame(bytes: &[u8], at: usize) -> Option<Mp3Frame> {
    if at.checked_add(4)? > bytes.len() || bytes[at] != 0xff || (bytes[at + 1] & 0xe0) != 0xe0 {
        return None;
    }
    let version = (bytes[at + 1] >> 3) & 3; // 3: MPEG 1, 2: MPEG 2, 0: MPEG 2.5
    let layer = (bytes[at + 1] >> 1) & 3; // 1: layer III
    let kbps_idx = (bytes[at + 2] >> 4) as usize;
    let rate_idx = ((bytes[at + 2] >> 2) & 3) as usize;
    let kbps = if version == 3 {
        MP3_KBPS_V1.get(kbps_idx).copied().unwrap_or(0)
    } else {
        MP3_KBPS_V2.get(kbps_idx).copied().unwrap_or(0)
    };
    let base = MP3_RATES.get(rate_idx).copied().unwrap_or(0);
    if version == 1 || layer != 1 || kbps == 0 || base == 0 {
        return None;
    }
    let rate = match version {
        3 => base,
        2 => base / 2,
        _ => base / 4,
    };
    let samples = if version == 3 { 1152.0 } else { 576.0 };
    let padding = ((bytes[at + 2] >> 1) & 1) as usize;
    let length = ((samples / 8.0) * ((kbps as f64 * 1000.0) / rate as f64)).floor() as usize
        + padding;
    Some(Mp3Frame {
        length,
        seconds: samples / rate as f64,
    })
}

fn mp3_seconds(bytes: &[u8]) -> Option<f64> {
    let mut at = 0usize;
    if bytes.len() >= 10 && &bytes[0..3] == b"ID3" {
        let tag_size = (((bytes[6] & 0x7f) as usize) << 21)
            | (((bytes[7] & 0x7f) as usize) << 14)
            | (((bytes[8] & 0x7f) as usize) << 7)
            | ((bytes[9] & 0x7f) as usize);
        at = 10usize.saturating_add(tag_size);
    }
    let mut seconds = 0.0f64;
    while at.checked_add(4).is_some_and(|end| end <= bytes.len()) {
        if let Some(frame) = mp3_frame(bytes, at) {
            seconds += frame.seconds;
            at = at.saturating_add(frame.length.max(1));
        } else {
            at += 1;
        }
    }
    Some(seconds)
}
