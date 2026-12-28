//! Agent World asset validation, SHA-256 LRU cache, P2P chunk transfer, GLB parsing, and audio
//! decoding (`protocol/world.md` §7, Milestone P3-core).

pub mod audio_decode;
pub mod cache;
pub mod glb;
pub mod inspect;
pub mod model_parse;
pub mod sniff;
pub mod transfer;

pub use audio_decode::{
    decode_audio_pcm48k, decode_image_rgba8, DecodedAudio, DecodedImage, SoundCommand,
    SoundSnapshotEntry, WorldSoundsManager, LATE_MS, MAX_DECODED_FRAMES, MAX_PLAYING,
    TARGET_SAMPLE_RATE,
};
pub use cache::{
    default_asset_cache_dir, AssetCache, AssetMeta, ClockFn, MAX_ASSETS, MAX_ASSETS_BYTES,
    TOUCH_EVERY_MS,
};
pub use glb::{inspect_glb, GlbBounds, GlbInfo};
pub use inspect::{
    decode_asset_base64, hash_asset, hash_asset_bytes, inspect_asset, AssetDetails, AssetError,
    AssetErrorCode, InspectedAsset, SoundInfo,
};
pub use model_parse::{
    parse_glb, parse_glb_with_options, AlphaMode, ModelParseOptions, ParsedMaterial, ParsedModel,
    ParsedNode, ParsedPrimitive, DEFAULT_MAX_TEXTURE_PX, MAX_METALNESS, WEB_MAX_TEXTURE_PX,
};
pub use sniff::{
    describe_unknown, has_alpha, image_size, mime_kind, mime_str, parse_mime_str, sniff_mime,
    sound_seconds, ImageSize, WorldAssetKind,
};
pub use transfer::{
    AcceptError, AssetTransfer, AssetWantState, TransferRequest, WantStatus,
    ASSETS_HIGH_WATER_BYTES, ASSETS_LOW_WATER_BYTES, ASSET_MAX_ATTEMPTS, ASSET_TIMEOUT_MS,
    MAX_ASKED, MAX_DENIED, MAX_SERVING,
};
