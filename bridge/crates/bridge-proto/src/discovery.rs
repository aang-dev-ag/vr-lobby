//! How a VR node finds an endpoint and learns what it has: `GET /info` and mDNS.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// The DNS-SD service type an endpoint advertises. A service name has at most 15 bytes
/// (RFC 6763, 7.2), which `_vr-lobby-endpoint` would not fit.
pub const MDNS_SERVICE_TYPE: &str = "_vr-lobby._tcp.local.";

pub const INFO_PATH: &str = "/info";
pub const BRIDGE_PATH: &str = "/bridge";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct EndpointAgent {
    pub id: String,
    pub name: String,
    /// The catalog entry it comes from, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub catalog: Option<String>,
    /// The mode in which it asks before acting, if it has modes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ask_mode: Option<String>,
    /// Modes in which it acts without asking.
    #[serde(default)]
    pub auto_modes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct SttInfo {
    /// The upstream adapter: `deepgram`, `openai-realtime`, `openai-batch`, `wyoming`, `cmd`.
    pub protocol: String,
    /// Whether partial transcripts arrive while the player still speaks.
    pub streaming: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct EndpointInfo {
    pub name: String,
    pub version: String,
    pub protocol_version: u32,
    pub agents: Vec<EndpointAgent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stt: Option<SttInfo>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_service_name_fits_dns_sd() {
        let name = MDNS_SERVICE_TYPE.split('.').next().unwrap();
        assert!(name.strip_prefix('_').unwrap().len() <= 15);
    }
}
