pub mod signaling;
pub mod store;
pub mod stun;
pub mod turn;
pub mod webrtc;

pub use signaling::{
    channel_signaling_pair, start_tailcat_guest, start_tailcat_host, SignalingEvent,
    SignalingHandle, TailcatSignalingHandle, DEFAULT_DERP_MAP_URL,
};
pub use store::{
    clear_stored_lobby, default_lobby_store_path, is_permanent_dial_error,
    next_dial_retry_delay_ms, parse_invite, read_stored_lobby, role_for_invite,
    write_stored_lobby, Role, StoredLobby,
};
pub use turn::{
    default_turn_config_path, load_turn_config, mint_cloudflare_turn_credentials,
    parse_cloudflare_turn_response, parse_turn_config_str, CloudflareTurnConfig,
    DEFAULT_TURN_TTL_SECS,
};
pub use webrtc::{WebRtcConfig, WebRtcEvent, WebRtcHandle, WORLD_ASSETS_LOW_WATER_BYTES};
