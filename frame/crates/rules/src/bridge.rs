//! `lobby-bridge` WebSocket client (`AgentLink`), pairing parser, and 16 kHz mono PCM16 WAV encoder.
//!
//! Matches `web/src/world/agentLink.ts`, `tools/lobby-bridge/src/protocol.js`, and
//! `web/src/audio/clip.ts`.

use std::collections::VecDeque;
use std::f64::consts::PI;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Result};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use vr_lobby_proto::{WorldEntity, WorldEvent, WorldPhysics};

use crate::types::RuleError;

// --- Protocol constants (`tools/lobby-bridge/src/protocol.js` & `web/src/world/agentLink.ts`) ---

pub const DEFAULT_BRIDGE_URL: &str = "ws://127.0.0.1:47810/page";
/// Close code: invalid pairing token. Do not reconnect automatically.
pub const CLOSE_BAD_TOKEN: u16 = 4401;
/// Close code: replaced by another page/client. Do not reconnect automatically.
pub const CLOSE_REPLACED: u16 = 4409;
pub const MAX_REQUEST_CHARS: usize = 4000;
pub const MAX_SAY_CHARS: usize = 500;
/// Base64 length of a 30 s 16 kHz mono PCM16 WAV clip.
pub const MAX_SPEECH_B64_CHARS: usize = 1_280_060;
/// Minimum interval between room screenshots (ms).
pub const SCREENSHOT_INTERVAL_MS: u64 = 330;

pub const RETRY_MIN_MS: u64 = 1000;
pub const RETRY_MAX_MS: u64 = 30_000;
pub const MAX_WAITING_REQUESTS: usize = 10;
/// World notices are dropped while queued outbound bytes exceed this limit (replies/requests never are).
pub const MAX_BUFFERED_BYTES: usize = 1024 * 1024;

// --- Screenshot constants (`web/src/scene/captureTypes.ts`) ---

pub const CAPTURE_MIN_WIDTH: u32 = 256;
pub const CAPTURE_MAX_WIDTH: u32 = 1024;
pub const CAPTURE_DEFAULT_WIDTH: u32 = 768;

// --- Speech WAV constants (`web/src/audio/clip.ts` & `tools/lobby-bridge/src/transcribe.js`) ---

pub const CLIP_RATE: u32 = 16_000;
pub const CLIP_MAX_SEC: usize = 30;
pub const CLIP_MIN_SEC: f64 = 0.25;
pub const WAV_HEADER_BYTES: usize = 44;
pub const MAX_WAV_BYTES: usize = WAV_HEADER_BYTES + (CLIP_RATE as usize) * 2 * CLIP_MAX_SEC;
pub const SILENCE_RMS: f32 = 0.003;

const ZERO_CROSSINGS: usize = 16;
const PHASES: usize = 512;
const ROLL_OFF: f64 = 0.92;

// --- Protocol types ---

/// All 14 ops defined in the `lobby-bridge` page protocol.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BridgeOp {
    Spawn,
    Update,
    Remove,
    Clear,
    Get,
    SetPhysics,
    Say,
    AssetPut,
    AssetList,
    PlaySound,
    Screenshot,
    RulesLoad,
    RulesUnload,
    RulesList,
}

impl BridgeOp {
    pub const ALL: &'static [BridgeOp] = &[
        Self::Spawn,
        Self::Update,
        Self::Remove,
        Self::Clear,
        Self::Get,
        Self::SetPhysics,
        Self::Say,
        Self::AssetPut,
        Self::AssetList,
        Self::PlaySound,
        Self::Screenshot,
        Self::RulesLoad,
        Self::RulesUnload,
        Self::RulesList,
    ];

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "spawn" => Some(Self::Spawn),
            "update" => Some(Self::Update),
            "remove" => Some(Self::Remove),
            "clear" => Some(Self::Clear),
            "get" => Some(Self::Get),
            "set_physics" => Some(Self::SetPhysics),
            "say" => Some(Self::Say),
            "asset_put" => Some(Self::AssetPut),
            "asset_list" => Some(Self::AssetList),
            "play_sound" => Some(Self::PlaySound),
            "screenshot" => Some(Self::Screenshot),
            "rules_load" => Some(Self::RulesLoad),
            "rules_unload" => Some(Self::RulesUnload),
            "rules_list" => Some(Self::RulesList),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Spawn => "spawn",
            Self::Update => "update",
            Self::Remove => "remove",
            Self::Clear => "clear",
            Self::Get => "get",
            Self::SetPhysics => "set_physics",
            Self::Say => "say",
            Self::AssetPut => "asset_put",
            Self::AssetList => "asset_list",
            Self::PlaySound => "play_sound",
            Self::Screenshot => "screenshot",
            Self::RulesLoad => "rules_load",
            Self::RulesUnload => "rules_unload",
            Self::RulesList => "rules_list",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CaptureView {
    Player,
    Overview,
    Top,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Screenshot {
    pub mime: String,
    pub data_b64: String,
    pub width: u32,
    pub height: u32,
    pub view: CaptureView,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RoomView {
    pub local_peer_id: u8,
    pub entities: Vec<WorldEntity>,
    pub physics: WorldPhysics,
    pub engines: Vec<String>,
    pub players: Value,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpError {
    pub code: String,
    pub message: String,
}

impl OpError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn unknown_op(op: &str) -> Self {
        Self::new(
            "unknown_op",
            format!("this lobby client does not know \"{op}\"; it may need an update"),
        )
    }
}

impl From<RuleError> for OpError {
    fn from(err: RuleError) -> Self {
        Self {
            code: err.code,
            message: err.message,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PlayerHead {
    pub pos: [f32; 3],
    pub rot: [f32; 4],
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PlayerRequest {
    pub text: String,
    pub peer_id: u8,
    pub at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pointing_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<PlayerHead>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spoken: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NoticeSource {
    Agent,
    Local,
    Friend,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum WorldNoticeKind {
    Spawn { entity: Box<WorldEntity> },
    Remove { id: String },
    Reset,
    Physics { physics: Box<WorldPhysics> },
    Event { event: Box<WorldEvent> },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorldNotice {
    pub source: NoticeSource,
    #[serde(flatten)]
    pub kind: WorldNoticeKind,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TranscriptResult {
    Text { text: String },
    Error { error: OpError },
}

/// Bridge → client frame.
#[derive(Clone, Debug, PartialEq)]
pub enum BridgeMessage {
    OpRequest {
        id: u64,
        op: String,
        args: Value,
    },
    Agents {
        count: u32,
    },
    Transcript(TranscriptResult),
}

impl BridgeMessage {
    pub fn parsed_op(&self) -> Option<BridgeOp> {
        match self {
            Self::OpRequest { op, .. } => BridgeOp::parse(op),
            _ => None,
        }
    }

    pub fn from_json_str(text: &str) -> Option<Self> {
        let val: Value = serde_json::from_str(text).ok()?;
        let obj = val.as_object()?;
        if let Some(event) = obj.get("event").and_then(|v| v.as_str()) {
            match event {
                "agents" => {
                    let count = obj.get("count").and_then(|v| v.as_u64())? as u32;
                    return Some(Self::Agents { count });
                }
                "transcript" => {
                    if let Some(t) = obj.get("text").and_then(|v| v.as_str()) {
                        let clipped: String = t.chars().take(MAX_REQUEST_CHARS).collect();
                        return Some(Self::Transcript(TranscriptResult::Text { text: clipped }));
                    }
                    if let Some(err) = obj.get("error").and_then(|v| v.as_object()) {
                        let code = err
                            .get("code")
                            .and_then(|v| v.as_str())
                            .unwrap_or("internal")
                            .to_string();
                        let message: String = err
                            .get("message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .chars()
                            .take(MAX_SAY_CHARS)
                            .collect();
                        return Some(Self::Transcript(TranscriptResult::Error {
                            error: OpError { code, message },
                        }));
                    }
                    return None;
                }
                _ => return None,
            }
        }
        let id = obj.get("id").and_then(|v| v.as_u64())?;
        let op = obj.get("op").and_then(|v| v.as_str())?.to_string();
        let args = obj
            .get("args")
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));
        Some(Self::OpRequest { id, op, args })
    }
}

/// Client → bridge frame.
#[derive(Clone, Debug, PartialEq)]
pub enum PageMessage {
    OpOk {
        id: u64,
        result: Value,
    },
    OpErr {
        id: u64,
        error: OpError,
    },
    Request {
        request: PlayerRequest,
    },
    Speech {
        audio_b64: String,
        peer_id: u8,
        at_ms: u64,
        pointing_at: Option<String>,
        head: Option<PlayerHead>,
    },
    World {
        change: WorldNotice,
    },
}

impl PageMessage {
    pub fn to_json_string(&self) -> Result<String> {
        let val = match self {
            Self::OpOk { id, result } => json!({
                "id": id,
                "ok": true,
                "result": result,
            }),
            Self::OpErr { id, error } => json!({
                "id": id,
                "ok": false,
                "error": error,
            }),
            Self::Request { request } => json!({
                "event": "request",
                "request": request,
            }),
            Self::Speech {
                audio_b64,
                peer_id,
                at_ms,
                pointing_at,
                head,
            } => {
                let mut obj = serde_json::Map::new();
                obj.insert("event".into(), json!("speech"));
                obj.insert("audio_b64".into(), json!(audio_b64));
                obj.insert("peer_id".into(), json!(peer_id));
                obj.insert("at_ms".into(), json!(at_ms));
                if let Some(p) = pointing_at {
                    obj.insert("pointing_at".into(), json!(p));
                }
                if let Some(h) = head {
                    obj.insert("head".into(), serde_json::to_value(h)?);
                }
                Value::Object(obj)
            }
            Self::World { change } => json!({
                "event": "world",
                "change": change,
            }),
        };
        Ok(serde_json::to_string(&val)?)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentLinkState {
    Off,
    Connecting,
    Connected,
    Unauthorized,
    Unreachable,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentPairing {
    pub url: String,
    pub token: String,
}

// --- Pairing parser ---

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                if i + 2 >= bytes.len() {
                    return None;
                }
                let hi = hex_digit(bytes[i + 1])?;
                let lo = hex_digit(bytes[i + 2])?;
                out.push((hi << 4) | lo);
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn hex_digit(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_encode_query_value(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(hex_upper(b >> 4));
            out.push(hex_upper(b & 0x0f));
        }
    }
    out
}

fn hex_upper(n: u8) -> char {
    match n {
        0..=9 => (b'0' + n) as char,
        10..=15 => (b'A' + (n - 10)) as char,
        _ => unreachable!(),
    }
}

fn is_loopback_host(host: &str) -> bool {
    host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost") || host == "[::1]"
}

fn is_tailnet_host(host: &str) -> bool {
    // 100.64.0.0/10 Tailscale CGNAT IPv4.
    if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
        let oct = ip.octets();
        return oct[0] == 100 && (64..=127).contains(&oct[1]);
    }
    // fd7a:115c:a1e0::/48 Tailscale IPv6.
    if let Some(inner) = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        if let Ok(ip) = inner.parse::<std::net::Ipv6Addr>() {
            let seg = ip.segments();
            return seg[0] == 0xfd7a && seg[1] == 0x115c && seg[2] == 0xa1e0;
        }
        return false;
    }
    // MagicDNS *.ts.net hostname.
    let lower = host.to_ascii_lowercase();
    if let Some(prefix) = lower.strip_suffix(".ts.net") {
        return !prefix.is_empty()
            && !prefix.starts_with('.')
            && !prefix.ends_with('.')
            && prefix.split('.').all(|label| {
                !label.is_empty()
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            });
    }
    false
}

fn split_host_and_port(authority: &str) -> Option<(&str, Option<u16>)> {
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    if authority.starts_with('[') {
        let end = authority.find(']')?;
        let host = &authority[..=end];
        let rest = &authority[end + 1..];
        if rest.is_empty() {
            return Some((host, None));
        }
        let port_str = rest.strip_prefix(':')?;
        let port: u16 = port_str.parse().ok()?;
        if port == 0 {
            return None;
        }
        Some((host, Some(port)))
    } else if let Some((host, port_str)) = authority.rsplit_once(':') {
        if host.contains(':') || host.is_empty() {
            return None;
        }
        let port: u16 = port_str.parse().ok()?;
        if port == 0 {
            return None;
        }
        Some((host, Some(port)))
    } else {
        Some((authority, None))
    }
}

fn find_query_param(query: &str, name: &str) -> Option<String> {
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=')?;
        if k == name {
            return percent_decode(v);
        }
    }
    None
}

/// Parses `ws://127.0.0.1:47810/page?token=...`.
///
/// When `allow_tailnet` is `false`, only loopback hosts (`127.0.0.1`, `localhost`, `[::1]`) and
/// `ws://` are accepted. When `allow_tailnet` is `true`, Tailscale CGNAT IPv4 (`100.64.0.0/10`),
/// Tailscale IPv6 (`fd7a:115c:a1e0::/48`), and `*.ts.net` MagicDNS names are also accepted
/// (along with `wss://`, though note `vr-lobby-rules` compiles `tokio-tungstenite` without TLS).
pub fn parse_bridge_address(text: &str, allow_tailnet: bool) -> Option<AgentPairing> {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("ws://") {
        ("ws", r)
    } else if allow_tailnet {
        ("wss", trimmed.strip_prefix("wss://")?)
    } else {
        return None;
    };
    let rest = rest.split('#').next()?;
    let (before_query, query) = rest.split_once('?')?;
    let (authority, path) = match before_query.find('/') {
        Some(idx) => (&before_query[..idx], &before_query[idx..]),
        None => (before_query, "/"),
    };
    let (host, port) = split_host_and_port(authority)?;
    let host_ok = is_loopback_host(host) || (allow_tailnet && is_tailnet_host(host));
    if !host_ok {
        return None;
    }
    let token = find_query_param(query, "token")?;
    let token = token.trim().to_string();
    if token.is_empty() {
        return None;
    }
    let canonical_host = if host.eq_ignore_ascii_case("localhost") {
        "localhost".to_string()
    } else {
        host.to_ascii_lowercase()
    };
    let url = match port {
        Some(p) => format!("{scheme}://{canonical_host}:{p}{path}"),
        None => format!("{scheme}://{canonical_host}{path}"),
    };
    Some(AgentPairing { url, token })
}

/// Reads pairing parameters from a URL fragment (`#agent=...`).
pub fn parse_agent_fragment(hash: &str, allow_tailnet: bool) -> Option<AgentPairing> {
    let stripped = hash.strip_prefix('#').unwrap_or(hash);
    let encoded = stripped.split('&').find_map(|part| {
        let (k, v) = part.split_once('=')?;
        (k == "agent").then_some(v)
    })?;
    let decoded = percent_decode(encoded)?;
    parse_bridge_address(&decoded, allow_tailnet)
}

/// Strips the `agent` entry from a `#...` fragment while keeping any other fields intact.
pub fn strip_agent_fragment(hash: &str) -> String {
    let stripped = hash.strip_prefix('#').unwrap_or(hash);
    let rest: Vec<&str> = stripped
        .split('&')
        .filter(|part| {
            !part.is_empty() && !(*part == "agent" || part.starts_with("agent="))
        })
        .collect();
    if rest.is_empty() {
        String::new()
    } else {
        format!("#{}", rest.join("&"))
    }
}

/// Parses whatever a player pastes into pairing settings: a bare token (32+ `[A-Za-z0-9_-]`),
/// a full lobby link containing `#agent=...`, or a direct `ws://...` bridge address.
pub fn parse_agent_pairing(text: &str, allow_tailnet: bool) -> Option<AgentPairing> {
    let trimmed = text.trim();
    if trimmed.len() >= 32
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Some(AgentPairing {
            url: DEFAULT_BRIDGE_URL.to_string(),
            token: trimmed.to_string(),
        });
    }
    if let Some(hash_at) = trimmed.find('#') {
        parse_agent_fragment(&trimmed[hash_at..], allow_tailnet)
    } else {
        parse_bridge_address(trimmed, allow_tailnet)
    }
}

/// Builds the full WebSocket target URL with the `token` query parameter appended/replaced.
pub fn build_target_url(url: &str, token: &str) -> String {
    let base = url.trim();
    let base = if base.is_empty() {
        DEFAULT_BRIDGE_URL
    } else {
        base
    };
    let without_hash = base.split('#').next().unwrap_or(base);
    let encoded = percent_encode_query_value(token.trim());
    if let Some((before_q, query)) = without_hash.split_once('?') {
        let mut kept: Vec<&str> = query
            .split('&')
            .filter(|part| !part.is_empty() && !part.starts_with("token=") && *part != "token")
            .collect();
        let tok_pair = format!("token={encoded}");
        let mut new_q = kept.drain(..).map(str::to_string).collect::<Vec<_>>();
        new_q.push(tok_pair);
        format!("{before_q}?{}", new_q.join("&"))
    } else {
        format!("{without_hash}?token={encoded}")
    }
}

// --- Reconnect policy helpers ---

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseAction {
    Stop(AgentLinkState),
    Retry(AgentLinkState),
}

pub fn next_backoff_ms(current_ms: u64) -> u64 {
    current_ms.saturating_mul(2).clamp(RETRY_MIN_MS, RETRY_MAX_MS)
}

pub fn classify_close(code: Option<u16>, was_connected: bool) -> CloseAction {
    match code {
        Some(CLOSE_BAD_TOKEN) => CloseAction::Stop(AgentLinkState::Unauthorized),
        Some(CLOSE_REPLACED) => CloseAction::Stop(AgentLinkState::Off),
        _ => CloseAction::Retry(if was_connected {
            AgentLinkState::Connecting
        } else {
            AgentLinkState::Unreachable
        }),
    }
}

// --- Async WebSocket client ---

#[derive(Debug)]
pub enum AgentLinkCommand {
    Connect {
        url: String,
        token: String,
    },
    Disconnect,
    /// Sends an op reply only if `conn_id` still matches the active socket.
    SendReply {
        conn_id: u64,
        msg: PageMessage,
    },
    /// Sends a pre-serialized op reply JSON string only if `conn_id` still matches the active socket.
    SendRawReply {
        conn_id: u64,
        msg_json: String,
    },
    /// Queued up to `MAX_WAITING_REQUESTS` while connecting/reconnecting.
    SendRequest {
        request: PlayerRequest,
    },
    /// Sent only while connected; never queued.
    SendSpeech {
        audio_b64: String,
        peer_id: u8,
        at_ms: u64,
        pointing_at: Option<String>,
        head: Option<PlayerHead>,
    },
    /// Sent only while connected and queued outbound bytes are <= `MAX_BUFFERED_BYTES`.
    SendWorldNotice {
        change: WorldNotice,
    },
    Shutdown,
}

#[derive(Debug)]
pub enum AgentLinkEvent {
    Status {
        state: AgentLinkState,
        agents: u32,
    },
    OpRequest {
        conn_id: u64,
        id: u64,
        op: String,
        args: Value,
    },
    Transcript(TranscriptResult),
}

/// Handle to the background `tokio-tungstenite` `AgentLink` task.
#[derive(Clone)]
pub struct AgentLinkClient {
    cmd_tx: mpsc::Sender<AgentLinkCommand>,
    buffered_bytes: Arc<AtomicUsize>,
}

impl AgentLinkClient {
    pub fn connect(&self, url: impl Into<String>, token: impl Into<String>) {
        let _ = self.cmd_tx.try_send(AgentLinkCommand::Connect {
            url: url.into(),
            token: token.into(),
        });
    }

    pub fn disconnect(&self) {
        let _ = self.cmd_tx.try_send(AgentLinkCommand::Disconnect);
    }

    pub fn send_reply(&self, conn_id: u64, msg: PageMessage) {
        let _ = self
            .cmd_tx
            .try_send(AgentLinkCommand::SendReply { conn_id, msg });
    }

    pub fn send_raw_reply(&self, conn_id: u64, msg_json: String) {
        let _ = self
            .cmd_tx
            .try_send(AgentLinkCommand::SendRawReply { conn_id, msg_json });
    }

    pub fn send_request(&self, request: PlayerRequest) -> bool {
        self.cmd_tx
            .try_send(AgentLinkCommand::SendRequest { request })
            .is_ok()
    }

    pub fn send_speech(
        &self,
        audio_b64: String,
        peer_id: u8,
        at_ms: u64,
        pointing_at: Option<String>,
        head: Option<PlayerHead>,
    ) -> bool {
        if audio_b64.is_empty() || audio_b64.len() > MAX_SPEECH_B64_CHARS {
            return false;
        }
        self.cmd_tx
            .try_send(AgentLinkCommand::SendSpeech {
                audio_b64,
                peer_id,
                at_ms,
                pointing_at,
                head,
            })
            .is_ok()
    }

    pub fn send_world_notice(&self, change: WorldNotice) -> bool {
        if self.buffered_bytes.load(Ordering::Relaxed) > MAX_BUFFERED_BYTES {
            return false;
        }
        self.cmd_tx
            .try_send(AgentLinkCommand::SendWorldNotice { change })
            .is_ok()
    }

    pub fn buffered_bytes(&self) -> usize {
        self.buffered_bytes.load(Ordering::Relaxed)
    }

    pub fn shutdown(&self) {
        let _ = self.cmd_tx.try_send(AgentLinkCommand::Shutdown);
    }
}

/// Spawns the background WebSocket client task on the current Tokio runtime.
///
/// Note: `tokio-tungstenite` is built without TLS features in `frame/Cargo.toml`, so connections
/// use `ws://` (over Tailscale, WireGuard encrypts the link transparently).
pub fn spawn_agent_link() -> (AgentLinkClient, mpsc::Receiver<AgentLinkEvent>) {
    let (cmd_tx, cmd_rx) = mpsc::channel(256);
    let (ev_tx, ev_rx) = mpsc::channel(256);
    let buffered_bytes = Arc::new(AtomicUsize::new(0));
    let client = AgentLinkClient {
        cmd_tx,
        buffered_bytes: Arc::clone(&buffered_bytes),
    };
    tokio::spawn(run_link_task(cmd_rx, ev_tx, buffered_bytes));
    (client, ev_rx)
}

async fn emit_status(
    ev_tx: &mpsc::Sender<AgentLinkEvent>,
    state: &mut AgentLinkState,
    agents: &mut u32,
    next_state: AgentLinkState,
    next_agents: u32,
) {
    if *state == next_state && *agents == next_agents {
        return;
    }
    *state = next_state;
    *agents = next_agents;
    let _ = ev_tx
        .send(AgentLinkEvent::Status {
            state: next_state,
            agents: next_agents,
        })
        .await;
}

fn queue_outgoing(
    out_tx: &mpsc::UnboundedSender<String>,
    buffered_bytes: &Arc<AtomicUsize>,
    payload: String,
    is_notice: bool,
) -> bool {
    let len = payload.len();
    if is_notice && buffered_bytes.load(Ordering::Relaxed) > MAX_BUFFERED_BYTES {
        return false;
    }
    buffered_bytes.fetch_add(len, Ordering::Relaxed);
    if out_tx.send(payload).is_err() {
        buffered_bytes.fetch_sub(len, Ordering::Relaxed);
        return false;
    }
    true
}

async fn run_link_task(
    mut cmd_rx: mpsc::Receiver<AgentLinkCommand>,
    ev_tx: mpsc::Sender<AgentLinkEvent>,
    buffered_bytes: Arc<AtomicUsize>,
) {
    let mut state = AgentLinkState::Off;
    let mut agents = 0u32;
    let mut target: Option<String> = None;
    let mut wanted = false;
    let mut retry_ms = RETRY_MIN_MS;
    let mut waiting: VecDeque<PlayerRequest> = VecDeque::new();
    let mut conn_id = 0u64;

    loop {
        if !wanted {
            match cmd_rx.recv().await {
                Some(AgentLinkCommand::Connect { url, token }) => {
                    target = Some(build_target_url(&url, &token));
                    wanted = true;
                    retry_ms = RETRY_MIN_MS;
                    emit_status(&ev_tx, &mut state, &mut agents, AgentLinkState::Connecting, 0)
                        .await;
                }
                Some(AgentLinkCommand::Disconnect) => {
                    waiting.clear();
                    emit_status(&ev_tx, &mut state, &mut agents, AgentLinkState::Off, 0).await;
                }
                Some(AgentLinkCommand::Shutdown) | None => {
                    break;
                }
                _ => {}
            }
            continue;
        }

        let Some(url) = target.clone() else {
            wanted = false;
            continue;
        };

        conn_id += 1;
        let active_conn = conn_id;
        let ws_stream = match tokio_tungstenite::connect_async(&url).await {
            Ok((stream, _resp)) => stream,
            Err(err) => {
                let safe_url = url.split('?').next().unwrap_or(&url);
                log::debug!("agent link connect failed ({safe_url}): {err}");
                let next_state = if state == AgentLinkState::Connected {
                    AgentLinkState::Connecting
                } else {
                    AgentLinkState::Unreachable
                };
                emit_status(&ev_tx, &mut state, &mut agents, next_state, 0).await;
                if wait_retry_or_cmd(
                    retry_ms,
                    &mut cmd_rx,
                    &ev_tx,
                    &mut state,
                    &mut agents,
                    &mut target,
                    &mut wanted,
                    &mut retry_ms,
                    &mut waiting,
                )
                .await
                {
                    break;
                }
                continue;
            }
        };

        let (mut sink, mut stream) = ws_stream.split();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
        let writer_buf = Arc::clone(&buffered_bytes);
        buffered_bytes.store(0, Ordering::Relaxed);
        let writer = tokio::spawn(async move {
            while let Some(text) = out_rx.recv().await {
                let len = text.len();
                let res = sink.send(Message::Text(text.into())).await;
                writer_buf.fetch_sub(len, Ordering::Relaxed);
                if res.is_err() {
                    break;
                }
            }
            let _ = sink.close().await;
        });

        let mut close_code: Option<u16> = None;
        let mut reconnect_now = false;
        let mut shutdown = false;

        loop {
            tokio::select! {
                incoming = stream.next() => {
                    match incoming {
                        Some(Ok(Message::Text(text))) => {
                            if let Some(msg) = BridgeMessage::from_json_str(&text) {
                                match msg {
                                    BridgeMessage::Agents { count } => {
                                        retry_ms = RETRY_MIN_MS;
                                        emit_status(
                                            &ev_tx,
                                            &mut state,
                                            &mut agents,
                                            AgentLinkState::Connected,
                                            count,
                                        )
                                        .await;
                                        while let Some(req) = waiting.pop_front() {
                                            if let Ok(payload) = (PageMessage::Request { request: req }).to_json_string() {
                                                let _ = queue_outgoing(&out_tx, &buffered_bytes, payload, false);
                                            }
                                        }
                                    }
                                    BridgeMessage::Transcript(t) => {
                                        let _ = ev_tx.send(AgentLinkEvent::Transcript(t)).await;
                                    }
                                    BridgeMessage::OpRequest { id, op, args } => {
                                        let _ = ev_tx
                                            .send(AgentLinkEvent::OpRequest {
                                                conn_id: active_conn,
                                                id,
                                                op,
                                                args,
                                            })
                                            .await;
                                    }
                                }
                            }
                        }
                        Some(Ok(Message::Close(frame))) => {
                            close_code = frame.map(|f| f.code.into());
                            break;
                        }
                        Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Binary(_) | Message::Frame(_))) => {}
                        Some(Err(err)) => {
                            log::debug!("agent link read error: {err}");
                            break;
                        }
                        None => break,
                    }
                }
                cmd = cmd_rx.recv() => {
                    match cmd {
                        Some(AgentLinkCommand::Connect { url: next_url, token }) => {
                            target = Some(build_target_url(&next_url, &token));
                            wanted = true;
                            retry_ms = RETRY_MIN_MS;
                            emit_status(&ev_tx, &mut state, &mut agents, AgentLinkState::Connecting, 0).await;
                            reconnect_now = true;
                            break;
                        }
                        Some(AgentLinkCommand::Disconnect) => {
                            wanted = false;
                            waiting.clear();
                            emit_status(&ev_tx, &mut state, &mut agents, AgentLinkState::Off, 0).await;
                            break;
                        }
                        Some(AgentLinkCommand::Shutdown) | None => {
                            wanted = false;
                            shutdown = true;
                            break;
                        }
                        Some(AgentLinkCommand::SendReply { conn_id: reply_conn, msg }) => {
                            if reply_conn == active_conn {
                                if let Ok(payload) = msg.to_json_string() {
                                    let _ = queue_outgoing(&out_tx, &buffered_bytes, payload, false);
                                }
                            }
                        }
                        Some(AgentLinkCommand::SendRawReply { conn_id: reply_conn, msg_json }) => {
                            if reply_conn == active_conn {
                                let _ = queue_outgoing(&out_tx, &buffered_bytes, msg_json, false);
                            }
                        }
                        Some(AgentLinkCommand::SendRequest { request }) => {
                            let trimmed: String = request.text.trim().chars().take(MAX_REQUEST_CHARS).collect();
                            if trimmed.is_empty() {
                                continue;
                            }
                            let req = PlayerRequest { text: trimmed, ..request };
                            if state == AgentLinkState::Connected {
                                if let Ok(payload) = (PageMessage::Request { request: req }).to_json_string() {
                                    let _ = queue_outgoing(&out_tx, &buffered_bytes, payload, false);
                                }
                            } else if waiting.len() < MAX_WAITING_REQUESTS {
                                waiting.push_back(req);
                            }
                        }
                        Some(AgentLinkCommand::SendSpeech { audio_b64, peer_id, at_ms, pointing_at, head }) => {
                            if state == AgentLinkState::Connected
                                && !audio_b64.is_empty()
                                && audio_b64.len() <= MAX_SPEECH_B64_CHARS
                            {
                                let msg = PageMessage::Speech {
                                    audio_b64,
                                    peer_id,
                                    at_ms,
                                    pointing_at,
                                    head,
                                };
                                if let Ok(payload) = msg.to_json_string() {
                                    let _ = queue_outgoing(&out_tx, &buffered_bytes, payload, false);
                                }
                            }
                        }
                        Some(AgentLinkCommand::SendWorldNotice { change }) => {
                            if state == AgentLinkState::Connected {
                                if let Ok(payload) = (PageMessage::World { change }).to_json_string() {
                                    let _ = queue_outgoing(&out_tx, &buffered_bytes, payload, true);
                                }
                            }
                        }
                    }
                }
            }
        }

        drop(out_tx);
        writer.abort();
        buffered_bytes.store(0, Ordering::Relaxed);

        if shutdown {
            break;
        }
        if !wanted || reconnect_now {
            continue;
        }

        let was_connected = state == AgentLinkState::Connected;
        match classify_close(close_code, was_connected) {
            CloseAction::Stop(final_state) => {
                wanted = false;
                waiting.clear();
                emit_status(&ev_tx, &mut state, &mut agents, final_state, 0).await;
            }
            CloseAction::Retry(retry_state) => {
                emit_status(&ev_tx, &mut state, &mut agents, retry_state, 0).await;
                if wait_retry_or_cmd(
                    retry_ms,
                    &mut cmd_rx,
                    &ev_tx,
                    &mut state,
                    &mut agents,
                    &mut target,
                    &mut wanted,
                    &mut retry_ms,
                    &mut waiting,
                )
                .await
                {
                    break;
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn wait_retry_or_cmd(
    delay_ms: u64,
    cmd_rx: &mut mpsc::Receiver<AgentLinkCommand>,
    ev_tx: &mpsc::Sender<AgentLinkEvent>,
    state: &mut AgentLinkState,
    agents: &mut u32,
    target: &mut Option<String>,
    wanted: &mut bool,
    retry_ms: &mut u64,
    waiting: &mut VecDeque<PlayerRequest>,
) -> bool {
    let sleep = tokio::time::sleep(Duration::from_millis(delay_ms));
    tokio::pin!(sleep);
    *retry_ms = next_backoff_ms(*retry_ms);
    loop {
        tokio::select! {
            _ = &mut sleep => return false,
            cmd = cmd_rx.recv() => match cmd {
                Some(AgentLinkCommand::Connect { url, token }) => {
                    *target = Some(build_target_url(&url, &token));
                    *wanted = true;
                    *retry_ms = RETRY_MIN_MS;
                    emit_status(ev_tx, state, agents, AgentLinkState::Connecting, 0).await;
                    return false;
                }
                Some(AgentLinkCommand::Disconnect) => {
                    *wanted = false;
                    waiting.clear();
                    emit_status(ev_tx, state, agents, AgentLinkState::Off, 0).await;
                    return false;
                }
                Some(AgentLinkCommand::SendRequest { request }) => {
                    let trimmed: String = request.text.trim().chars().take(MAX_REQUEST_CHARS).collect();
                    if !trimmed.is_empty() && waiting.len() < MAX_WAITING_REQUESTS {
                        waiting.push_back(PlayerRequest { text: trimmed, ..request });
                    }
                }
                Some(AgentLinkCommand::Shutdown) | None => {
                    *wanted = false;
                    return true;
                }
                _ => {}
            }
        }
    }
}

// --- Speech WAV encoder (`web/src/audio/clip.ts`) ---

/// Windowed-sinc resampler matching `StreamResampler` in `web/src/audio/clip.ts`.
pub struct StreamResampler {
    ratio: f64,
    cutoff: f64,
    half: usize,
    kernels: std::collections::HashMap<usize, Vec<f32>>,
    input: Vec<f32>,
    next: f64,
}

impl StreamResampler {
    pub fn new(in_rate: u32, out_rate: u32) -> Result<Self> {
        if in_rate == 0 || out_rate == 0 {
            bail!("sample rates must be non-zero");
        }
        let ratio = in_rate as f64 / out_rate as f64;
        let cutoff = (1.0_f64.min(1.0 / ratio) * ROLL_OFF) / 2.0;
        let half = ((ZERO_CROSSINGS as f64 * ratio.max(1.0)) / 2.0).ceil() as usize;
        Ok(Self {
            ratio,
            cutoff,
            half,
            kernels: std::collections::HashMap::new(),
            input: vec![0.0; half],
            next: half as f64,
        })
    }

    pub fn push(&mut self, samples: &[f32]) -> Vec<f32> {
        let mut joined = Vec::with_capacity(self.input.len() + samples.len());
        joined.extend_from_slice(&self.input);
        joined.extend_from_slice(samples);

        let last = joined.len() as isize - self.half as isize - 1;
        let count = if self.next > last as f64 {
            0
        } else {
            ((last as f64 - self.next) / self.ratio).floor() as usize + 1
        };
        let mut out = Vec::with_capacity(count);
        for i in 0..count {
            let at = self.next + i as f64 * self.ratio;
            let mut whole = at.floor() as isize;
            let mut phase = ((at - whole as f64) * PHASES as f64).round() as usize;
            if phase == PHASES {
                whole += 1;
                phase = 0;
            }
            let from = (whole - self.half as isize + 1) as usize;
            let kernel = self.kernel(phase);
            let mut sum = 0.0_f32;
            for (k, weight) in kernel.iter().enumerate() {
                sum += joined[from + k] * weight;
            }
            out.push(sum);
        }

        let next = self.next + count as f64 * self.ratio;
        let drop_n = (next.floor() as isize - self.half as isize)
            .max(0)
            .min(joined.len() as isize) as usize;
        self.input = joined[drop_n..].to_vec();
        self.next = next - drop_n as f64;
        out
    }

    pub fn flush(&mut self) -> Vec<f32> {
        let pad = vec![0.0; self.half];
        self.push(&pad)
    }

    fn kernel(&mut self, phase: usize) -> &[f32] {
        let half = self.half;
        let cutoff = self.cutoff;
        self.kernels.entry(phase).or_insert_with(|| {
            let len = half * 2;
            let mut k = Vec::with_capacity(len);
            let mut sum = 0.0_f64;
            for i in 0..len {
                let x = i as f64 - half as f64 + 1.0 - phase as f64 / PHASES as f64;
                let sinc = if x == 0.0 {
                    2.0 * cutoff
                } else {
                    (2.0 * PI * cutoff * x).sin() / (PI * x)
                };
                let window = if x.abs() >= half as f64 {
                    0.0
                } else {
                    0.5 + 0.5 * (PI * x / half as f64).cos()
                };
                let v = sinc * window;
                k.push(v);
                sum += v;
            }
            k.into_iter().map(|v| (v / sum) as f32).collect()
        })
    }
}

/// Returns `true` if no 100 ms window reaches `SILENCE_RMS` (~-50 dB).
pub fn is_speech_silent(samples: &[f32], rate: u32) -> bool {
    if samples.is_empty() || rate == 0 {
        return true;
    }
    let step = ((rate as f64 / 10.0).round() as usize).max(1);
    let mut from = 0;
    while from < samples.len() {
        let to = (from + step).min(samples.len());
        let mut sum = 0.0_f64;
        for &s in &samples[from..to] {
            let sf = s as f64;
            sum += sf * sf;
        }
        if (sum / (to - from) as f64).sqrt() >= SILENCE_RMS as f64 {
            return false;
        }
        from += step;
    }
    true
}

/// Encodes mono `f32` audio (at `src_rate` Hz) as a 16 kHz mono 16-bit PCM WAV with the plain
/// 44-byte RIFF/WAVE header accepted by `tools/lobby-bridge` (max 30 s).
pub fn encode_speech_wav_16k_mono_i16(samples: &[f32], src_rate: u32) -> Result<Vec<u8>> {
    if src_rate == 0 {
        bail!("source sample rate must be non-zero");
    }
    if samples.is_empty() {
        bail!("speech clip is empty");
    }
    let pcm_samples: Vec<f32> = if src_rate == CLIP_RATE {
        samples.to_vec()
    } else {
        let mut resampler = StreamResampler::new(src_rate, CLIP_RATE)?;
        let mut out = resampler.push(samples);
        out.extend(resampler.flush());
        out
    };
    let max_samples = (CLIP_RATE as usize) * CLIP_MAX_SEC;
    if pcm_samples.is_empty() {
        bail!("speech clip is empty after resampling");
    }
    if pcm_samples.len() > max_samples {
        bail!(
            "speech clip exceeds {CLIP_MAX_SEC} s limit ({} > {max_samples} samples at {CLIP_RATE} Hz)",
            pcm_samples.len()
        );
    }

    let data_bytes = pcm_samples.len() * 2;
    let total_bytes = WAV_HEADER_BYTES + data_bytes;
    let mut out = Vec::with_capacity(total_bytes);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((total_bytes - 8) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes()); // PCM fmt chunk size
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM format
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&CLIP_RATE.to_le_bytes());
    out.extend_from_slice(&(CLIP_RATE * 2).to_le_bytes()); // byte rate
    out.extend_from_slice(&2u16.to_le_bytes()); // block align
    out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_bytes as u32).to_le_bytes());
    for sample in pcm_samples {
        let s = if sample.is_finite() {
            sample.clamp(-1.0, 1.0)
        } else {
            0.0
        };
        let q = (s * 32_767.0).round() as i16;
        out.extend_from_slice(&q.to_le_bytes());
    }
    Ok(out)
}

/// Standard base64 encoder (RFC 4648) for `speech` audio payloads without extra crate deps.
pub fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}
