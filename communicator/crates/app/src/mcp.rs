//! A small MCP server inside the running app, for an agent to troubleshoot and configure it.
//!
//! It listens on a Unix socket only this user can open, and `frame-communicator --mcp` joins stdio to it. From
//! another computer that is `ssh <headset> <program> --mcp`: SSH is the login, and no network port is opened.

use std::collections::VecDeque;
use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::mpsc::{self, Sender};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use serde_json::{json, Value};

use crate::wake::Wake;

/// What the app is asked for; it answers on `reply` from its own loop.
#[derive(Debug)]
pub struct Request {
    pub tool: String,
    pub args: Value,
    pub reply: Sender<Result<Value, String>>,
}

const ANSWER_WITHIN: Duration = Duration::from_secs(5);
const SAMPLE_EVERY: Duration = Duration::from_millis(200);
const LOG_LINES: usize = 300;

static LOG: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());

/// Keeps a log line for the `logs` tool.
pub fn remember(line: String) {
    if let Ok(mut log) = LOG.lock() {
        if log.len() == LOG_LINES {
            log.pop_front();
        }
        log.push_back(line);
    }
}

fn socket_path() -> PathBuf {
    comm_panel::paths::runtime_dir().join("frame-communicator-mcp.sock")
}

/// Starts listening. Only the copy that holds the lock calls it, so a socket left behind is nobody's.
pub fn serve(wake: Sender<Wake>) -> Result<()> {
    let path = socket_path();
    let _ = std::fs::remove_file(&path);
    let listener = UnixListener::bind(&path).with_context(|| format!("listening on {}", path.display()))?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).context("closing the socket to others")?;
    std::thread::Builder::new().name("mcp".into()).spawn(move || {
        for stream in listener.incoming().flatten() {
            let wake = wake.clone();
            std::thread::spawn(move || {
                if let Err(error) = talk(&stream, &wake) {
                    log::info!("mcp: the connection ended: {error}");
                }
            });
        }
    })?;
    Ok(())
}

/// `--mcp`: stdio to the running app's socket.
pub fn bridge() -> Result<()> {
    let mut stream = UnixStream::connect(socket_path()).context("Frame Communicator is not running on this machine")?;
    let mut out = stream.try_clone()?;
    std::thread::spawn(move || {
        let _ = io::copy(&mut io::stdin().lock(), &mut stream);
        let _ = stream.shutdown(std::net::Shutdown::Write);
    });
    io::copy(&mut out, &mut io::stdout().lock())?;
    Ok(())
}

/// JSON-RPC, one message a line.
fn talk(stream: &UnixStream, wake: &Sender<Wake>) -> io::Result<()> {
    let mut out = stream;
    for line in BufReader::new(stream).lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let answer = match serde_json::from_str::<Value>(&line) {
            Ok(message) => answer(&message, wake),
            Err(error) => Some(failure(Value::Null, -32700, &error.to_string())),
        };
        if let Some(answer) = answer {
            writeln!(out, "{answer}")?;
        }
    }
    Ok(())
}

fn failure(id: Value, code: i32, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// `None` for a notification, which gets no answer.
fn answer(message: &Value, wake: &Sender<Wake>) -> Option<Value> {
    let id = message.get("id")?.clone();
    let params = message.get("params").cloned().unwrap_or(Value::Null);
    let result = match message.get("method").and_then(Value::as_str).unwrap_or_default() {
        "initialize" => json!({
            "protocolVersion": params.get("protocolVersion").cloned().unwrap_or_else(|| json!("2025-06-18")),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "frame-communicator", "version": crate::updates::VERSION },
            "instructions": "The Frame Communicator running on a Steam Frame: its wrist panel and its lobby. Start \
                             with status. To find out why the wrist panel does not show, ask the wearer to hold the \
                             pose and call watch.",
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tools() }),
        "tools/call" => {
            let tool = params.get("name").and_then(Value::as_str).unwrap_or_default();
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let done = call(tool, args, wake);
            let failed = done.is_err();
            let text = done.map_or_else(|error| error, |value| format!("{value:#}"));
            json!({ "content": [{ "type": "text", "text": text }], "isError": failed })
        }
        _ => return Some(failure(id, -32601, "no such method")),
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

fn tools() -> Value {
    let tool = |name: &str, description: &str, properties: Value| {
        json!({ "name": name, "description": description,
                "inputSchema": { "type": "object", "properties": properties } })
    };
    json!([
        tool(
            "status",
            "What the app is doing now: SteamVR, the lobby and, for a wrist panel, whether it shows, the current \
             wrist angle, look angle and distance beside their limits, and which limit fails.",
            json!({}),
        ),
        tool(
            "watch",
            "Samples the wrist readings for a while, five times a second. Ask the wearer to hold the pose in which \
             the panel should show.",
            json!({ "seconds": { "type": "number", "minimum": 1, "maximum": 60, "default": 10 } }),
        ),
        tool("get_config", "The whole configuration. The lobby invite is left out.", json!({})),
        tool(
            "set_config",
            "Changes settings, saved and applied at once. `patch` has the shape of get_config and only what changes, \
             e.g. {\"wrist_show\": {\"look_deg\": 45}}. A patch with an unknown key or a value out of range changes \
             nothing.",
            json!({ "patch": { "type": "object" } }),
        ),
        tool(
            "record_pose",
            "Starts the 4 s countdown after which the pose held then becomes the one that shows the panel.",
            json!({}),
        ),
        tool(
            "logs",
            "The app's latest log lines.",
            json!({ "lines": { "type": "integer", "minimum": 1, "maximum": 300, "default": 60 } }),
        ),
    ])
}

fn call(tool: &str, args: Value, wake: &Sender<Wake>) -> Result<Value, String> {
    match tool {
        "logs" => {
            let wanted = args.get("lines").and_then(Value::as_u64).unwrap_or(60) as usize;
            let log = LOG.lock().map_err(|_| "the log is unreadable".to_owned())?;
            let lines: Vec<&String> = log.iter().skip(log.len().saturating_sub(wanted)).collect();
            Ok(json!(lines))
        }
        "watch" => {
            let seconds = args.get("seconds").and_then(Value::as_f64).unwrap_or(10.0).clamp(1.0, 60.0);
            let start = Instant::now();
            let mut samples = Vec::new();
            while start.elapsed().as_secs_f64() < seconds {
                let mut sample = ask("reading", json!({}), wake)?;
                sample["t"] = json!((start.elapsed().as_secs_f64() * 10.0).round() / 10.0);
                samples.push(sample);
                std::thread::sleep(SAMPLE_EVERY);
            }
            Ok(json!({ "summary": summary(&samples), "samples": samples }))
        }
        _ => ask(tool, args, wake),
    }
}

/// Lowest, middle and highest of each reading, and how often the panel was up.
fn summary(samples: &[Value]) -> Value {
    let spread = |key: &str| {
        let mut values: Vec<f64> = samples.iter().filter_map(|s| s.get(key)?.as_f64()).collect();
        values.sort_by(f64::total_cmp);
        match values.len() {
            0 => Value::Null,
            n => json!({ "min": values[0], "median": values[n / 2], "max": values[n - 1] }),
        }
    };
    let shown = samples.iter().filter(|s| s["shown"] == true).count();
    json!({
        "face_deg": spread("face_deg"), "look_deg": spread("look_deg"), "distance_m": spread("distance_m"),
        "samples": samples.len(), "shown": shown,
    })
}

fn ask(tool: &str, args: Value, wake: &Sender<Wake>) -> Result<Value, String> {
    let (reply, answered) = mpsc::channel();
    let request = Request { tool: tool.to_owned(), args, reply };
    wake.send(Wake::Mcp(request)).map_err(|_| "the app is stopping".to_owned())?;
    answered.recv_timeout(ANSWER_WITHIN).map_err(|_| "the app did not answer".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(message: Value) -> Option<Value> {
        answer(&message, &mpsc::channel().0)
    }

    #[test]
    fn speaks_enough_of_mcp() {
        let hello = told(json!({ "id": 1, "method": "initialize", "params": { "protocolVersion": "x" } })).unwrap();
        assert_eq!(hello["result"]["protocolVersion"], "x");
        assert!(told(json!({ "method": "notifications/initialized" })).is_none());
        let list = told(json!({ "id": 2, "method": "tools/list" })).unwrap();
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 6);
        remember("INFO one".into());
        let logs = told(json!({ "id": 3, "method": "tools/call", "params": { "name": "logs" } })).unwrap();
        assert!(logs["result"]["content"][0]["text"].as_str().unwrap().contains("INFO one"));
        // Nobody to answer: an error result, not a hang.
        let status = told(json!({ "id": 4, "method": "tools/call", "params": { "name": "status" } })).unwrap();
        assert_eq!(status["result"]["isError"], true);
    }
}
