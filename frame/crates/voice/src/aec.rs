//! SteamOS PipeWire `steamos.mic-filters` AEC/NS metadata parser.
//!
//! IMPORTANT (Probe 5): SteamOS leaves `filter.smart.disabled = true` while idle
//! (`stream_count == 0`) and flips smart filters ON dynamically once a non-virtual
//! capture stream opens. Never inspect idle `filter.smart.disabled` before opening
//! the mic — parse `sm-settings` (`steamos.mic-filters`) and `steamos-filters` instead.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MicFilterPair {
    pub aec: bool,
    pub ns: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MicFilterSettings {
    pub builtin: MicFilterPair,
    pub external: MicFilterPair,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DeviceFilterOverride {
    pub aec: Option<bool>,
    pub ns: Option<bool>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AecStatus {
    pub settings: Option<MicFilterSettings>,
    pub device_overrides: HashMap<String, DeviceFilterOverride>,
    /// True once our own capture stream opened and we checked PipeWire's active filter node.
    pub post_open_verified: bool,
    pub active_echo_cancel_node: bool,
}

impl AecStatus {
    /// Returns true when SteamOS PipeWire AEC is expected to handle echo cancellation,
    /// so in-app AEC must stay OFF to prevent double-AEC audio pumping.
    pub fn system_aec_active(&self) -> bool {
        if self.post_open_verified && self.active_echo_cancel_node {
            return true;
        }
        if let Some(s) = self.settings {
            return s.builtin.aec || s.external.aec;
        }
        // Fail safe on Steam Frame: assume system AEC is enabled unless explicitly disabled.
        true
    }
}

/// Normalizes unquoted PipeWire SPA-JSON object keys (e.g.
/// `{ builtin: { aec: true, ns: true }, external: { aec: true, ns: true } }`)
/// into strict JSON so `serde_json` accepts both formats cleanly.
pub fn normalize_spa_json(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len() + 16);
    let mut i = 0;
    let mut in_string = false;
    while i < bytes.len() {
        let ch = bytes[i] as char;
        if in_string {
            out.push(ch);
            if ch == '\\' && i + 1 < bytes.len() {
                i += 1;
                out.push(bytes[i] as char);
            } else if ch == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if ch == '"' {
            in_string = true;
            out.push(ch);
            i += 1;
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == '_' {
            let start = i;
            while i < bytes.len() {
                let c = bytes[i] as char;
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.' {
                    i += 1;
                } else {
                    break;
                }
            }
            let ident = &input[start..i];
            let mut j = i;
            while j < bytes.len() && (bytes[j] as char).is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] as char == ':' {
                out.push('"');
                out.push_str(ident);
                out.push('"');
            } else {
                out.push_str(ident);
            }
            continue;
        }
        out.push(ch);
        i += 1;
    }
    out
}

pub fn parse_steamos_mic_filters(raw: &str) -> Option<MicFilterSettings> {
    let normalized = normalize_spa_json(raw.trim());
    serde_json::from_str::<MicFilterSettings>(&normalized).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_live_unquoted_spa_json_and_strict_json() {
        let live = "{ builtin: { aec: true, ns: true }, external: { aec: true, ns: true } }";
        let s = parse_steamos_mic_filters(live).expect("unquoted SPA-JSON should parse");
        assert!(s.builtin.aec && s.builtin.ns);
        assert!(s.external.aec && s.external.ns);

        let strict = r#"{"builtin":{"aec":false,"ns":true},"external":{"aec":false,"ns":false}}"#;
        let s2 = parse_steamos_mic_filters(strict).expect("strict JSON should parse");
        assert!(!s2.builtin.aec && s2.builtin.ns);
        assert!(!s2.external.aec && !s2.external.ns);

        let mut status = AecStatus {
            settings: Some(s2),
            ..Default::default()
        };
        assert!(!status.system_aec_active());
        status.post_open_verified = true;
        status.active_echo_cancel_node = true;
        assert!(status.system_aec_active());
    }
}
