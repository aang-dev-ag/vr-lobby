//! The `minimal/v1` protocol of `vr-lobby-minimal-bridge`: the single source of truth for what goes
//! over `/minimal/v1`. `export_schema` writes `protocol/minimal-bridge-v1.schema.json` and
//! `web/src/minimalBridge/wire.ts` from these types; the prose is `protocol/minimal-bridge-v1.md`.

#![forbid(unsafe_code)]

pub mod export;
pub mod input;
pub mod manifest;
pub mod v1;

pub use input::*;
pub use manifest::*;
pub use v1::*;

/// Sent in `hello` and `welcome`.
pub const PROTOCOL_NAME: &str = "minimal";
/// A side that speaks version N also speaks N-1 (protocol/minimal-bridge-v1.md, "Versioning").
pub const PROTOCOL_VERSION: u32 = 3;
/// The legacy `bridge/` keeps 47810, so both can run side by side.
pub const DEFAULT_PORT: u16 = 47815;

pub const WS_PATH: &str = "/minimal/v1";
/// Followed by the `stream_id` of a `stream.opened`.
pub const STREAM_PATH_PREFIX: &str = "/minimal/v1/stream/";
/// Followed by the id of a video source.
pub const VIDEO_WS_PATH_PREFIX: &str = "/minimal/v1/video/";
pub const MCP_PATH: &str = "/mcp";

/// Close codes. A browser cannot see why a handshake was refused, but it can read these.
pub const CLOSE_PROTOCOL: u16 = 4400;
pub const CLOSE_BAD_TOKEN: u16 = 4401;
/// Another lobby page connected; the closed one must not reconnect or the two would fight.
pub const CLOSE_REPLACED: u16 = 4409;
