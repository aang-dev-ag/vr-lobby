//! Frames as the specification writes them (protocol/minimal-bridge-v1.md) are read and written
//! back unchanged.

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use vr_lobby_minimal_bridge_proto::{BridgeFrame, Manifest, PageFrame};

fn round_trip<T: Serialize + DeserializeOwned>(wire: Value) {
    let parsed: T = serde_json::from_value(wire.clone()).expect("the frame is read");
    let written = serde_json::to_value(&parsed).expect("the frame is written");
    assert_eq!(written, wire);
}

#[test]
fn page_frames() {
    for wire in [
        json!({"type": "hello", "protocol": "minimal", "version": 1}),
        json!({"type": "exec.spawn", "req_id": 1, "id": "claude", "args_extra": ["--x"]}),
        json!({"type": "exec.attach", "req_id": 2, "handle_id": "h1"}),
        json!({"type": "exec.write", "handle_id": "h1", "line": "{}"}),
        json!({"type": "exec.run", "req_id": 3, "id": "say", "placeholders": {"voice": "Alex"}}),
        json!({"type": "mcp.response", "call_id": 4, "payload": {"jsonrpc": "2.0", "id": 1, "result": {}}}),
        json!({"type": "http.request", "req_id": 5, "id": "tts", "method": "POST",
               "headers": [{"name": "content-type", "value": "application/json"}]}),
        json!({"type": "stream.open", "req_id": 6, "id": "piper"}),
        json!({"type": "video.start", "source_id": "laptop", "width": 1920, "height": 1080,
               "fps": 60, "bitrate_kbps": 20000, "app": "Desktop"}),
        json!({"type": "video.pointer", "source_id": "laptop",
               "input": {"action": "down", "u": 0.5, "v": 0.25, "button": "left"}}),
        json!({"type": "video.keyboard", "source_id": "laptop",
               "input": {"action": "erase", "count": 2}}),
        json!({"type": "url.open", "req_id": 7, "url": "https://example.com/"}),
        json!({"type": "fs.read", "req_id": 8, "path": "/tmp/a"}),
    ] {
        round_trip::<PageFrame>(wire);
    }
}

#[test]
fn bridge_frames() {
    for wire in [
        json!({"type": "exec.attached", "req_id": 2, "handle_id": "h1", "cwd": "/w", "truncated": false}),
        json!({"type": "exec.stdout", "handle_id": "h1", "seq": 7, "line": "{}"}),
        json!({"type": "exec.exited", "handle_id": "h1", "code": 0}),
        json!({"type": "exec.listed", "req_id": 9, "handles": [{"handle_id": "h1", "id": "claude", "cwd": "/w"}]}),
        json!({"type": "mcp.session_open", "session_id": "s1", "tag": "claude"}),
        json!({"type": "mcp.request", "session_id": "s1", "call_id": 4, "payload": {"method": "ping"}}),
        json!({"type": "http.response", "req_id": 5, "ok": true, "status": 204}),
        json!({"type": "stream.opened", "req_id": 6, "stream_id": "abc"}),
        json!({"type": "video.state", "source_id": "laptop", "state": "live", "pointer": true, "keyboard": false}),
        json!({"type": "web.fetched", "req_id": 1, "ok": false, "error": "refused"}),
        json!({"type": "fs.read_result", "req_id": 8, "ok": true, "body_b64": "aGk=", "size_bytes": 2}),
        json!({"type": "error", "code": "disabled", "message": "open_url is off"}),
    ] {
        round_trip::<BridgeFrame>(wire);
    }
}

#[test]
fn the_welcome_and_its_manifest() {
    let manifest = json!({
        "executables": [{"id": "claude", "kind": "stdio-lines", "cwd": "/w"}, {"id": "say", "kind": "oneshot-file"}],
        "endpoints": [{"id": "mac-bridge", "protocol": "ws"}],
        "video": [{"id": "laptop", "control": true}],
        "mcp_ingress": {"url": "http://127.0.0.1:47815/mcp", "mcp_stdio": "/usr/bin/vr-lobby-minimal-bridge"},
        "features": {"web_fetch": false, "open_url": false, "file_read": false},
    });
    round_trip::<Manifest>(manifest.clone());
    round_trip::<BridgeFrame>(json!({
        "type": "welcome", "protocol": "minimal", "version": 1, "server_version": "0.1.0",
        "manifest": manifest,
    }));
}

#[test]
fn a_newer_side_may_add_fields() {
    let hello = json!({"type": "hello", "protocol": "minimal", "version": 2, "new": true});
    serde_json::from_value::<PageFrame>(hello).unwrap();
}
