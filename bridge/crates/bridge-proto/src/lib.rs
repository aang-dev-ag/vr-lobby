//! The v2 protocol of `vr-lobby-bridge`: the single source of truth for what goes over
//! `/v2/page`, `/info`, `/v1/listen` and the video frames. `export_schema` writes
//! `protocol/bridge-v2.schema.json` and `web/src/world/bridgeV2.ts` from these types; `frame/`
//! can use them directly.

pub mod discovery;
pub mod export;
pub mod persona;
pub mod script_ask;
pub mod settings;
pub mod stt;
pub mod v2_page;
pub mod video;
pub mod voice_pick;

/// The world's limits and messages (`protocol/world.md`), shared with `frame/`.
pub use vr_lobby_proto::world;

/// Sent in `sys.hello` and `sys.welcome`.
pub const PROTOCOL_VERSION: u32 = 2;

pub const DEFAULT_NODE_PORT: u16 = 47810;
pub const DEFAULT_ENDPOINT_PORT: u16 = 47820;

pub const PAGE_PATH: &str = "/v2/page";
pub const MCP_PATH: &str = "/mcp";
pub const LISTEN_PATH: &str = "/v1/listen";
pub const VIDEO_SOCKET_PATH: &str = "/v2/video/ws";
pub const TRANSCRIPTIONS_PATH: &str = "/v1/audio/transcriptions";

/// Close codes. A browser cannot see why a handshake was refused, but it can read these.
pub const CLOSE_PROTOCOL: u16 = 4400;
pub const CLOSE_BAD_TOKEN: u16 = 4401;
/// Another lobby page connected; the closed one must not reconnect or the two would fight.
pub const CLOSE_REPLACED: u16 = 4409;

pub const MAX_REQUEST_CHARS: usize = 100_000;
pub const MAX_SAY_CHARS: usize = 500;
pub const MAX_AGENT_NAME_CHARS: usize = 24;
/// The id of the agent the bridge itself hosts, among the agents.
pub const HOSTED_AGENT_ID: &str = "acp";
/// Widths `ui_screenshot` may ask for, in pixels.
pub const UI_SCREENSHOT_MIN_WIDTH: u32 = 256;
pub const UI_SCREENSHOT_MAX_WIDTH: u32 = 1024;
pub const UI_SCREENSHOT_DEFAULT_WIDTH: u32 = 768;
/// Of a permission's `id` and of the ids of its options.
pub const MAX_PERMISSION_ID_CHARS: usize = 64;
/// How much of the conversation the bridge keeps.
pub const MAX_CHAT_MESSAGES: usize = 1000;
