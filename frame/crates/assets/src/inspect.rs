//! Asset validation entry point (`inspect_asset`), error types, SHA-256 hashing, and base64
//! decoding. Matches `web/src/world/assets/inspect.ts`.

use std::fmt;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use vr_lobby_proto::world::{
    WorldAssetMime, WORLD_ASSET_MAX_BYTES, WORLD_ASSET_MAX_IMAGE_PIXELS,
    WORLD_ASSET_MAX_SOUND_SECONDS,
};

use crate::glb::{inspect_glb, GlbInfo};
use crate::sniff::{
    describe_unknown, image_size, mime_kind, sniff_mime, sound_seconds, ImageSize, WorldAssetKind,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssetErrorCode {
    Invalid,
    Limit,
    NotFound,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AssetError {
    pub code: AssetErrorCode,
    pub message: String,
}

impl AssetError {
    pub fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: AssetErrorCode::Invalid,
            message: message.into(),
        }
    }

    pub fn limit(message: impl Into<String>) -> Self {
        Self {
            code: AssetErrorCode::Limit,
            message: message.into(),
        }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self {
            code: AssetErrorCode::NotFound,
            message: message.into(),
        }
    }
}

impl fmt::Display for AssetError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AssetError {}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct SoundInfo {
    pub seconds: f64,
}

/// What an agent wants to know of an asset before it uses it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct AssetDetails {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<GlbInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<ImageSize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sound: Option<SoundInfo>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct InspectedAsset {
    pub mime: WorldAssetMime,
    pub kind: WorldAssetKind,
    pub details: AssetDetails,
}

/// Lower-case hex SHA-256 of an asset's raw bytes.
pub fn hash_asset(bytes: &[u8]) -> String {
    hex::encode(hash_asset_bytes(bytes))
}

/// Raw 32-byte SHA-256 digest of an asset's bytes.
pub fn hash_asset_bytes(bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize().into()
}

/// Decodes base64-encoded asset bytes (e.g. from agent `asset_put`), enforcing the 4 MiB asset cap
/// before allocating large buffers.
pub fn decode_asset_base64(data_b64: &str) -> Result<Vec<u8>, AssetError> {
    let max_b64_len = (WORLD_ASSET_MAX_BYTES as usize / 3 + 1) * 4;
    let trimmed = data_b64.trim();
    if trimmed.is_empty() {
        return Err(AssetError::invalid("the asset is empty"));
    }
    if trimmed.len() > max_b64_len {
        return Err(AssetError::limit(format!(
            "the encoded asset exceeds the {} byte (4 MiB) limit",
            WORLD_ASSET_MAX_BYTES
        )));
    }
    let bytes = BASE64_STANDARD
        .decode(trimmed)
        .map_err(|err| AssetError::invalid(format!("the asset base64 could not be decoded: {err}")))?;
    if bytes.len() > WORLD_ASSET_MAX_BYTES as usize {
        return Err(AssetError::limit(format!(
            "the asset is {} bytes; at most {} (4 MiB) are allowed",
            bytes.len(),
            WORLD_ASSET_MAX_BYTES
        )));
    }
    Ok(bytes)
}

/// Decides whether these bytes may be an asset, whoever they come from.
pub fn inspect_asset(bytes: &[u8]) -> Result<InspectedAsset, AssetError> {
    if bytes.is_empty() {
        return Err(AssetError::invalid("the asset is empty"));
    }
    if bytes.len() > WORLD_ASSET_MAX_BYTES as usize {
        return Err(AssetError::limit(format!(
            "the asset is {} bytes; at most {} (4 MiB) are allowed",
            bytes.len(),
            WORLD_ASSET_MAX_BYTES
        )));
    }
    let Some(mime) = sniff_mime(bytes) else {
        return Err(AssetError::invalid(format!(
            "the asset is {}; use a model as .glb, a picture as PNG, JPEG or WebP, or a sound as MP3, OGG or WAV",
            describe_unknown(bytes)
        )));
    };
    let kind = mime_kind(mime);
    match kind {
        WorldAssetKind::Model => Ok(InspectedAsset {
            mime,
            kind,
            details: AssetDetails {
                model: Some(inspect_glb(bytes)?),
                ..Default::default()
            },
        }),
        WorldAssetKind::Image => {
            let Some(size) = image_size(bytes, mime) else {
                return Err(AssetError::invalid(
                    "the picture is broken: its size cannot be read",
                ));
            };
            if (size.width as u64) * (size.height as u64) > WORLD_ASSET_MAX_IMAGE_PIXELS as u64 {
                return Err(AssetError::limit(format!(
                    "the picture is {} x {}; at most 8192 x 8192 pixels are allowed",
                    size.width, size.height
                )));
            }
            Ok(InspectedAsset {
                mime,
                kind,
                details: AssetDetails {
                    image: Some(size),
                    ..Default::default()
                },
            })
        }
        WorldAssetKind::Sound => {
            let Some(seconds) = sound_seconds(bytes, mime) else {
                return Err(AssetError::invalid(
                    "the sound is broken or uses a codec that is not supported (OGG has to be Opus or Vorbis)",
                ));
            };
            if seconds > WORLD_ASSET_MAX_SOUND_SECONDS as f64 {
                return Err(AssetError::limit(format!(
                    "the sound is {} s long; at most {} s are allowed",
                    seconds.round(),
                    WORLD_ASSET_MAX_SOUND_SECONDS
                )));
            }
            Ok(InspectedAsset {
                mime,
                kind,
                details: AssetDetails {
                    sound: Some(SoundInfo {
                        seconds: (seconds * 100.0).round() / 100.0,
                    }),
                    ..Default::default()
                },
            })
        }
    }
}
