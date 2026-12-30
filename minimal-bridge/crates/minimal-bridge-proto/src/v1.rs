//! The JSON text frames of `/minimal/v1`: [`PageFrame`] from the page, [`BridgeFrame`] from the
//! bridge. Unknown fields are ignored, so that a newer side may add them.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::manifest::Manifest;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct HttpHeader {
    pub name: String,
    pub value: String,
}

/// A process of a `stdio-lines` executable that still runs, or is within its grace time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ActiveExecHandle {
    pub handle_id: String,
    /// The executable it was spawned from.
    pub id: String,
    pub cwd: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum VideoStreamState {
    Idle,
    Starting,
    Live,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum PointerAction {
    Move,
    Down,
    Up,
    Scroll,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum PointerButton {
    Left,
    Right,
    Middle,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct PointerInput {
    pub action: PointerAction,
    /// Across and down the picture, 0 to 1.
    pub u: f64,
    pub v: f64,
    /// For `down` and `up`; `left` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub button: Option<PointerButton>,
    /// For `scroll`, in wheel steps.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub dy: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum KeyboardAction {
    /// Types `text`.
    Text,
    /// Presses Backspace `count` times.
    Erase,
    /// Selects all of the focused field and deletes it.
    Clear,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct KeyboardInput {
    pub action: KeyboardAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub count: Option<u32>,
}

/// What the page sends.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "type")]
pub enum PageFrame {
    /// The first frame of a connection.
    #[serde(rename = "hello")]
    Hello {
        protocol: String,
        version: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        client_version: Option<String>,
    },
    #[serde(rename = "exec.spawn")]
    ExecSpawn {
        req_id: u32,
        /// Of an executable in the manifest.
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        args_extra: Option<Vec<String>>,
        /// A folder below the executable's `cwd`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        cwd_subpath: Option<String>,
        /// Variables, where the manifest says `page_env`. Protocol 2.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        env: Option<BTreeMap<String, String>>,
        /// Variables that name a folder, created below the configuration's folder. Protocol 2.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        env_dirs: Option<BTreeMap<String, String>>,
    },
    /// Takes over a running process again, after a reload.
    #[serde(rename = "exec.attach")]
    ExecAttach { req_id: u32, handle_id: String },
    /// One line to the process's input, without its newline.
    #[serde(rename = "exec.write")]
    ExecWrite { handle_id: String, line: String },
    #[serde(rename = "exec.close")]
    ExecClose { handle_id: String },
    #[serde(rename = "exec.list")]
    ExecList { req_id: u32 },
    #[serde(rename = "exec.run")]
    ExecRun {
        req_id: u32,
        id: String,
        /// Values for the `{name}` places of the command that its configuration allows.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        placeholders: Option<BTreeMap<String, String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        stdin_b64: Option<String>,
        /// Written to the file that `{file}` names, before the run.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        input_file_b64: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        timeout_ms: Option<u32>,
    },
    /// The answer to an `mcp.request`.
    #[serde(rename = "mcp.response")]
    McpResponse {
        call_id: u32,
        /// The JSON-RPC response, passed on as it is.
        #[ts(type = "unknown")]
        payload: Value,
    },
    /// A JSON-RPC notification from the page's server to one MCP client.
    #[serde(rename = "mcp.notify_client")]
    McpNotifyClient {
        session_id: String,
        #[ts(type = "unknown")]
        payload: Value,
    },
    #[serde(rename = "http.request")]
    HttpRequest {
        req_id: u32,
        /// Of an `http` endpoint in the manifest.
        id: String,
        method: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        path_suffix: Option<String>,
        /// Without the `?`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        query: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        headers: Option<Vec<HttpHeader>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        body_b64: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        timeout_ms: Option<u32>,
    },
    #[serde(rename = "stream.open")]
    StreamOpen {
        req_id: u32,
        /// Of a `ws` or `tcp` endpoint in the manifest.
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        path_suffix: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        query: Option<String>,
        /// Asked of a `ws` endpoint.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        subprotocols: Option<Vec<String>>,
    },
    #[serde(rename = "stream.close")]
    StreamClose { stream_id: String },
    #[serde(rename = "video.start")]
    VideoStart {
        source_id: String,
        width: u32,
        height: u32,
        fps: u32,
        bitrate_kbps: u32,
        /// The program of the other computer to show, as Moonlight names it.
        app: String,
    },
    #[serde(rename = "video.answer")]
    VideoAnswer { source_id: String, sdp: String },
    #[serde(rename = "video.keyframe")]
    VideoKeyframe { source_id: String },
    #[serde(rename = "video.stop")]
    VideoStop { source_id: String },
    #[serde(rename = "video.pointer")]
    VideoPointer {
        source_id: String,
        input: PointerInput,
    },
    #[serde(rename = "video.keyboard")]
    VideoKeyboard {
        source_id: String,
        input: KeyboardInput,
    },
    #[serde(rename = "web.fetch")]
    WebFetch { req_id: u32, url: String },
    #[serde(rename = "url.open")]
    UrlOpen { req_id: u32, url: String },
    #[serde(rename = "fs.read")]
    FsRead { req_id: u32, path: String },
}

/// What the bridge sends.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "type")]
pub enum BridgeFrame {
    #[serde(rename = "welcome")]
    Welcome {
        protocol: String,
        version: u32,
        server_version: String,
        manifest: Manifest,
    },
    #[serde(rename = "exec.spawned")]
    ExecSpawned {
        req_id: u32,
        handle_id: String,
        cwd: String,
    },
    /// The buffered output follows, as `exec.stdout` and `exec.stderr`.
    #[serde(rename = "exec.attached")]
    ExecAttached {
        req_id: u32,
        handle_id: String,
        cwd: String,
        /// The buffer was too small for all of it: the oldest lines are gone.
        truncated: bool,
    },
    #[serde(rename = "exec.listed")]
    ExecListed {
        req_id: u32,
        handles: Vec<ActiveExecHandle>,
    },
    #[serde(rename = "exec.stdout")]
    ExecStdout {
        handle_id: String,
        /// Counts the lines of this process, so that a replayed line is known.
        seq: u64,
        line: String,
    },
    #[serde(rename = "exec.stderr")]
    ExecStderr { handle_id: String, text: String },
    #[serde(rename = "exec.exited")]
    ExecExited {
        handle_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        code: Option<i32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        signal: Option<i32>,
    },
    #[serde(rename = "exec.result")]
    ExecResult {
        req_id: u32,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        stdout_b64: Option<String>,
        /// The file that `{file}` named, after the run.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        output_file_b64: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        stderr: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        error: Option<String>,
    },
    #[serde(rename = "mcp.session_open")]
    McpSessionOpen {
        session_id: String,
        /// The `?tag=` of the client's URL.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        tag: Option<String>,
    },
    /// A JSON-RPC request of an MCP client, to be answered with `mcp.response`.
    #[serde(rename = "mcp.request")]
    McpRequest {
        session_id: String,
        call_id: u32,
        #[ts(type = "unknown")]
        payload: Value,
    },
    #[serde(rename = "mcp.notify")]
    McpNotify {
        session_id: String,
        #[ts(type = "unknown")]
        payload: Value,
    },
    #[serde(rename = "mcp.session_close")]
    McpSessionClose { session_id: String },
    /// The client gave up on an `mcp.request`.
    #[serde(rename = "mcp.cancel")]
    McpCancel { call_id: u32 },
    #[serde(rename = "http.response")]
    HttpResponse {
        req_id: u32,
        /// An answer arrived, whatever its status.
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        status: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        headers: Option<Vec<HttpHeader>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        body_b64: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        error: Option<String>,
    },
    #[serde(rename = "stream.opened")]
    StreamOpened { req_id: u32, stream_id: String },
    #[serde(rename = "stream.closed")]
    StreamClosed {
        stream_id: String,
        /// The close code of a `ws` endpoint.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        code: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        reason: Option<String>,
    },
    #[serde(rename = "video.offer")]
    VideoOffer { source_id: String, sdp: String },
    #[serde(rename = "video.state")]
    VideoState {
        source_id: String,
        state: VideoStreamState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        detail: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        width: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        height: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        fps: Option<u32>,
        /// Whether `video.pointer` moves that computer's mouse.
        pointer: bool,
        /// Whether `video.keyboard` types on it.
        keyboard: bool,
    },
    #[serde(rename = "web.fetched")]
    WebFetched {
        req_id: u32,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        final_url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        content_type: Option<String>,
        /// The bytes as they came; the page reads them.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        body_b64: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        truncated: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        error: Option<String>,
    },
    #[serde(rename = "url.opened")]
    UrlOpened { req_id: u32 },
    #[serde(rename = "fs.read_result")]
    FsReadResult {
        req_id: u32,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        body_b64: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        size_bytes: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        error: Option<String>,
    },
    /// A frame was refused, or something that has no reply of its own failed.
    #[serde(rename = "error")]
    Error {
        /// Of the frame it answers, where that had one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        req_id: Option<u32>,
        /// `invalid`, `unknown_id`, `disabled`, `denied`, `limit`, `not_found` or `failed`.
        code: String,
        message: String,
    },
}
