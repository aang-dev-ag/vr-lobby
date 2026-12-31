//! The `control` channel's messages a voice client sends and reads. They are read as plain JSON, so fields and types
//! this build does not know are passed over (`protocol/README.md`).

use serde_json::{json, Value};
use vr_lobby_proto::{LobbyLayout, SignalingMessage};

use crate::PEER_PROTOCOL_VERSION;

/// The least a `screen_limits` may ask for. The video is refused in the answer already; this covers a sharer that
/// sends nonetheless.
const NO_SCREEN_MAX_PIXELS: u32 = 64_000;

pub fn peer_info(peer_id: u8, name: &str) -> String {
    json!({
        "type": "peer_info",
        "peer_id": peer_id,
        "display_name": name,
        "platform": "steam-frame",
        "seat_index": peer_id,
        "version": PEER_PROTOCOL_VERSION,
    })
    .to_string()
}

pub fn screen_limits(peer_id: u8) -> String {
    json!({ "type": "screen_limits", "peer_id": peer_id, "max_pixels": NO_SCREEN_MAX_PIXELS, "max_fps": 1 }).to_string()
}

pub fn voice_state(peer_id: u8, muted: bool) -> String {
    json!({ "type": "voice_state", "peer_id": peer_id, "muted": muted }).to_string()
}

pub fn rtc_signal(signal: &SignalingMessage) -> Option<String> {
    matches!(signal, SignalingMessage::Sdp { .. } | SignalingMessage::Ice { .. })
        .then(|| json!({ "type": "rtc_signal", "signal": signal }).to_string())
}

#[derive(Debug, PartialEq)]
pub enum Incoming {
    PeerInfo {
        name: String,
    },
    VoiceState {
        muted: bool,
    },
    Layout(LobbyLayout),
    Signal(SignalingMessage),
    /// A piece of the pages' talk about agents.
    Persona(Value),
    Other,
}

pub fn parse(text: &str) -> Incoming {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return Incoming::Other;
    };
    match value.get("type").and_then(Value::as_str) {
        Some("peer_info") => match value.get("display_name").and_then(Value::as_str) {
            Some(name) => Incoming::PeerInfo { name: name.to_string() },
            None => Incoming::Other,
        },
        Some("voice_state") => match value.get("muted").and_then(Value::as_bool) {
            Some(muted) => Incoming::VoiceState { muted },
            None => Incoming::Other,
        },
        Some("layout_change") => serde_json::from_value(value.get("layout").cloned().unwrap_or_default())
            .map_or(Incoming::Other, Incoming::Layout),
        Some("rtc_signal") => serde_json::from_value(value.get("signal").cloned().unwrap_or_default())
            .map_or(Incoming::Other, Incoming::Signal),
        Some("persona") => Incoming::Persona(value),
        _ => Incoming::Other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vr_lobby_proto::SdpType;

    #[test]
    fn reads_what_a_web_peer_says_and_passes_over_the_rest() {
        assert_eq!(
            parse(r#"{"type":"peer_info","peer_id":0,"display_name":"Sam","platform":"web","version":9}"#),
            Incoming::PeerInfo { name: "Sam".into() }
        );
        assert_eq!(
            parse(r#"{"type":"voice_state","peer_id":0,"muted":true,"handoff_reason":"game"}"#),
            Incoming::VoiceState { muted: true }
        );
        assert_eq!(
            parse(r#"{"type":"layout_change","layout":"conversational"}"#),
            Incoming::Layout(LobbyLayout::Conversational)
        );
        assert_eq!(
            parse(r#"{"type":"rtc_signal","signal":{"type":"sdp","sdp_type":"offer","sdp":"v=0"}}"#),
            Incoming::Signal(SignalingMessage::Sdp { sdp_type: SdpType::Offer, sdp: "v=0".into() })
        );
        assert_eq!(parse(r#"{"type":"screens","peer_id":0,"screens":[]}"#), Incoming::Other);
        assert_eq!(parse("not json"), Incoming::Other);
    }

    #[test]
    fn wraps_descriptions_for_renegotiation_in_band() {
        let text = rtc_signal(&SignalingMessage::Sdp { sdp_type: SdpType::Answer, sdp: "v=0".into() }).unwrap();
        assert!(matches!(parse(&text), Incoming::Signal(SignalingMessage::Sdp { .. })));
        assert_eq!(rtc_signal(&SignalingMessage::Bye { reason: None }), None);
    }
}
