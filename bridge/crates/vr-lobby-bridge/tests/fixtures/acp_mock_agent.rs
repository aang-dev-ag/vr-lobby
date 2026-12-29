//! A coding agent without a model, for tests: it speaks ACP v1 on stdin and stdout and does what
//! the prompt says, one command per line. Lines that are no command are ignored.
//!
//! ```text
//!   say:<text>                answers with the text, in three pieces
//!   thought                   thinks aloud, then answers "done thinking"
//!   tool:<title>              reports a tool call, then answers "tool done"
//!   mcp:<tool>[:<JSON>]       calls a tool of the first MCP server it was given; "<tool> -> <what came back>"
//!   mcptools                  answers with the names of that server's tools
//!   permission:<kind>[:<path>] asks for permission (execute: for `rm -rf /`); "outcome:<option id | cancelled>"
//!   own:<tool>                asks to use a tool of the lobby's, named as the Claude adapter names it
//!   alwaysonly                asks without an option to allow once
//!   permissions:2             asks two questions at once; "outcomes:<a>,<b>"
//!   mode                      answers with the mode the session is in
//!   mode:<id>                 goes into that mode by itself and says so; "mode changed"
//!   refusemodes               from now on it refuses to change its mode when asked
//!   config                    "model=<m> effort=<e>"
//!   slow                      answers "started", then works until it is cancelled
//!   hang                      like slow, but ignores the cancel
//!   crash                     writes to stderr and exits with code 3
//!   unknown                   sends updates no client knows, then answers "still here"
//!   error                     fails the turn with a very long error
//!   auth                      fails the turn with "authentication required"
//!   echo                      answers with the whole prompt
//!   session                   answers with what session/new was given, as JSON
//!   env:<NAME>                answers with that environment variable, or "unset"
//!   pid                       answers with its process id
//!   offspring                 starts a program that ignores SIGTERM and outlives it; its process id
//! ```
//!
//! Arguments: `--protocol <n>`, `--http` (it can use MCP over HTTP), `--auth` (session/new fails
//! with "authentication required"), `--silent` (never answers initialize), `--dirs` (takes folders
//! beside the workspace), `--stubborn` (ignores SIGTERM), `--noise` (prints a line that is not JSON
//! first), `--title <text>`, `--package <name>`, `--fail-while <file>` (exits with code 4 while
//! there is such a file), `--sessions <file>` (keeps its sessions there and can load them),
//! `--load <error|hang|crash>`, `--modes <a,b,c>`, `--mode-option` (modes as a config option),
//! `--mode-both`, `--set-mode <refuse|ignore|hang>`, `--models <a,b>`, `--efforts <a,b>`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rmcp::model::CallToolRequestParams;
use rmcp::service::RunningService;
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::{RoleClient, ServiceExt};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{Notify, mpsc, oneshot};

#[derive(Default, Clone)]
struct Flags(HashMap<String, String>);

impl Flags {
    fn parse() -> Self {
        let mut flags = HashMap::new();
        let mut args = std::env::args().skip(1).peekable();
        while let Some(arg) = args.next() {
            let Some(name) = arg.strip_prefix("--") else {
                continue;
            };
            let value = match args.peek() {
                Some(next) if !next.starts_with("--") => args.next().unwrap_or_default(),
                _ => String::new(),
            };
            flags.insert(name.to_owned(), value);
        }
        Self(flags)
    }

    fn has(&self, name: &str) -> bool {
        self.0.contains_key(name)
    }

    fn get(&self, name: &str) -> Option<&str> {
        self.0.get(name).map(String::as_str)
    }

    fn list(&self, name: &str) -> Vec<String> {
        self.get(name)
            .map(|v| v.split(',').map(str::to_owned).collect())
            .unwrap_or_default()
    }
}

struct Session {
    cwd: String,
    mcp_servers: Value,
    dirs: Value,
    mode: Mutex<String>,
    model: Mutex<String>,
    effort: Mutex<String>,
    cancelled: AtomicBool,
    cancel: Notify,
    mcp: tokio::sync::OnceCell<RunningService<RoleClient, ()>>,
}

struct Agent {
    flags: Flags,
    out: mpsc::UnboundedSender<String>,
    waiting: Mutex<HashMap<u64, oneshot::Sender<Result<Value, Value>>>>,
    serial: AtomicU64,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    session_serial: AtomicU64,
    set_mode: Mutex<Option<String>>,
}

fn error(code: i64, message: &str) -> Value {
    json!({ "code": code, "message": message })
}

fn internal(details: &str) -> Value {
    json!({ "code": -32603, "message": "Internal error", "data": { "details": details } })
}

fn read_json(path: &Path) -> Value {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_else(|| json!({}))
}

fn same_dir(a: &str, b: &str) -> bool {
    let plain = |p: &str| {
        p.trim_end_matches(['/', '\\'])
            .replace('\\', "/")
            .to_lowercase()
    };
    plain(a) == plain(b)
}

impl Agent {
    fn send(&self, message: Value) {
        let _ = self.out.send(message.to_string());
    }

    fn update(&self, session: &str, update: Value) {
        self.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": { "sessionId": session, "update": update },
        }));
    }

    async fn ask_client(&self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.serial.fetch_add(1, Ordering::Relaxed);
        let (answered, answer) = oneshot::channel();
        self.waiting.lock().unwrap().insert(id, answered);
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        answer
            .await
            .unwrap_or_else(|_| Err(error(-32603, "no answer")))
    }

    fn sessions_file(&self) -> Option<PathBuf> {
        self.flags.get("sessions").map(PathBuf::from)
    }

    fn homes_file(&self) -> Option<PathBuf> {
        self.flags
            .get("sessions")
            .map(|f| PathBuf::from(format!("{f}.cwd.json")))
    }

    /// What `session/new`, `session/load` and `set_config_option` say about modes, models and
    /// efforts.
    fn state(&self, mode: &str, model: &str, effort: &str) -> Value {
        let modes = self.flags.list("modes");
        let models = self.flags.list("models");
        let efforts = self.flags.list("efforts");
        let option = |id: &str, category: &str, current: &str, values: &[String]| {
            let options: Vec<Value> = values
                .iter()
                .map(|v| json!({ "value": v, "name": format!("{category} {v}") }))
                .collect();
            json!({ "type": "select", "id": id, "name": id, "category": category, "currentValue": current, "options": options })
        };
        let as_option = self.flags.has("mode-option") || self.flags.has("mode-both");
        let mut config = Vec::new();
        if !models.is_empty() {
            config.push(option("model", "model", model, &models));
        } else if as_option {
            config.push(option("model", "model", "auto", &["auto".to_owned()]));
        }
        if !efforts.is_empty() {
            config.push(option("effort", "thought_level", effort, &efforts));
        }
        if !modes.is_empty() && as_option {
            config.push(option("mode", "mode", mode, &modes));
        }
        let mut out = Map::new();
        if !modes.is_empty() && (self.flags.has("mode-both") || !self.flags.has("mode-option")) {
            let available: Vec<Value> = modes
                .iter()
                .map(|id| json!({ "id": id, "name": format!("Mode {id}") }))
                .collect();
            out.insert(
                "modes".into(),
                json!({ "currentModeId": mode, "availableModes": available }),
            );
        }
        if !config.is_empty() {
            out.insert("configOptions".into(), config.into());
        }
        out.into()
    }

    fn state_of(&self, session: &Session) -> Value {
        self.state(
            &session.mode.lock().unwrap(),
            &session.model.lock().unwrap(),
            &session.effort.lock().unwrap(),
        )
    }

    fn open(&self, id: &str, params: &Value) -> Arc<Session> {
        let first = |name| self.flags.list(name).first().cloned().unwrap_or_default();
        let session = Arc::new(Session {
            cwd: params["cwd"].as_str().unwrap_or_default().to_owned(),
            mcp_servers: params["mcpServers"].clone(),
            dirs: params["additionalDirectories"].clone(),
            mode: Mutex::new(first("modes")),
            model: Mutex::new(first("models")),
            effort: Mutex::new(first("efforts")),
            cancelled: AtomicBool::new(false),
            cancel: Notify::new(),
            mcp: tokio::sync::OnceCell::new(),
        });
        self.sessions
            .lock()
            .unwrap()
            .insert(id.to_owned(), session.clone());
        session
    }

    fn session(&self, params: &Value) -> Result<Arc<Session>, Value> {
        let id = params["sessionId"].as_str().unwrap_or_default();
        self.sessions
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| error(-32002, "Session not found"))
    }

    async fn change_mode(&self, session: &Session, id: &str) -> Result<String, Value> {
        if !self.flags.list("modes").iter().any(|m| m == id) {
            return Err(error(-32602, "Invalid params"));
        }
        let how = self.set_mode.lock().unwrap().clone();
        match how.as_deref() {
            Some("refuse") => return Err(internal("not allowed here")),
            Some("hang") => std::future::pending::<()>().await,
            _ => {}
        }
        if how.as_deref() != Some("ignore") {
            *session.mode.lock().unwrap() = id.to_owned();
        }
        Ok(session.mode.lock().unwrap().clone())
    }

    async fn handle(&self, method: &str, params: Value) -> Result<Value, Value> {
        match method {
            "initialize" => {
                if self.flags.has("silent") {
                    std::future::pending::<()>().await;
                }
                let keeps = self.flags.has("sessions");
                let mut session_capabilities = Map::new();
                if keeps {
                    session_capabilities.insert("list".into(), json!({}));
                }
                if self.flags.has("dirs") {
                    session_capabilities.insert("additionalDirectories".into(), json!({}));
                }
                let mut info = json!({
                    "name": self.flags.get("package").unwrap_or("acp-mock-agent"),
                    "version": "1.0.0",
                });
                if let Some(title) = self.flags.get("title") {
                    info["title"] = title.into();
                }
                Ok(json!({
                    "protocolVersion": self.flags.get("protocol").and_then(|p| p.parse::<u64>().ok()).unwrap_or(1),
                    "agentInfo": info,
                    "agentCapabilities": {
                        "loadSession": keeps,
                        "sessionCapabilities": session_capabilities,
                        "mcpCapabilities": { "http": self.flags.has("http"), "sse": false },
                    },
                    "authMethods": [],
                }))
            }
            "session/new" => {
                if self.flags.has("auth") {
                    return Err(error(-32000, "Authentication required"));
                }
                let n = self.session_serial.fetch_add(1, Ordering::Relaxed) + 1;
                let id = if self.flags.has("sessions") {
                    format!("mock-{}-{n}", std::process::id())
                } else {
                    format!("mock-{n}")
                };
                let session = self.open(&id, &params);
                if let Some(file) = self.homes_file() {
                    let mut homes = read_json(&file);
                    homes[&id] = session.cwd.clone().into();
                    let _ = std::fs::write(file, homes.to_string());
                }
                let mut out = self.state_of(&session);
                out["sessionId"] = id.into();
                Ok(out)
            }
            "session/list" => {
                let kept = self
                    .sessions_file()
                    .map(|f| read_json(&f))
                    .unwrap_or_default();
                let homes = self.homes_file().map(|f| read_json(&f)).unwrap_or_default();
                let wanted = params["cwd"].as_str();
                let listed: Vec<Value> = kept
                    .as_object()
                    .into_iter()
                    .flatten()
                    .enumerate()
                    .filter(|(_, (id, _))| match (wanted, homes[id.as_str()].as_str()) {
                        (Some(wanted), Some(home)) => same_dir(wanted, home),
                        _ => true,
                    })
                    .map(|(i, (id, turns))| {
                        let first = turns[0]["prompt"].as_str().unwrap_or_default();
                        json!({
                            "sessionId": id,
                            "cwd": wanted.unwrap_or_default(),
                            "title": first.lines().last().unwrap_or_default(),
                            "updatedAt": format!("2023-11-14T22:13:{:02}.000Z", i.min(59)),
                        })
                    })
                    .collect();
                Ok(json!({ "sessions": listed }))
            }
            "session/load" => {
                if self.flags.has("auth") {
                    return Err(error(-32000, "Authentication required"));
                }
                match self.flags.get("load") {
                    Some("crash") => std::process::exit(5),
                    Some("hang") => std::future::pending::<()>().await,
                    _ => {}
                }
                let id = params["sessionId"].as_str().unwrap_or_default().to_owned();
                let kept = self
                    .sessions_file()
                    .map(|f| read_json(&f))
                    .unwrap_or_default();
                let turns = kept[&id].as_array();
                let (Some(turns), false) = (turns, self.flags.get("load") == Some("error")) else {
                    return Err(error(-32002, "Session not found"));
                };
                for turn in turns {
                    let text = |t: &Value| json!({ "type": "text", "text": t });
                    self.update(&id, json!({ "sessionUpdate": "user_message_chunk", "content": text(&turn["prompt"]) }));
                    self.update(&id, json!({ "sessionUpdate": "tool_call", "toolCallId": "old", "title": "an old tool call", "kind": "edit", "status": "completed" }));
                    self.update(&id, json!({ "sessionUpdate": "agent_message_chunk", "content": text(&turn["answer"]) }));
                }
                let session = self.open(&id, &params);
                Ok(self.state_of(&session))
            }
            "session/set_mode" => {
                let session = self.session(&params)?;
                let asked = params["modeId"].as_str().unwrap_or_default();
                let mode = self.change_mode(&session, asked).await?;
                let id = params["sessionId"].as_str().unwrap_or_default();
                if self.flags.has("mode-both") {
                    let options = self.state_of(&session)["configOptions"].clone();
                    self.update(id, json!({ "sessionUpdate": "config_option_update", "configOptions": options }));
                }
                // Only when it is another one than was asked for: a real one may say nothing else
                // than its answer.
                if mode != asked {
                    self.update(
                        id,
                        json!({ "sessionUpdate": "current_mode_update", "currentModeId": mode }),
                    );
                }
                Ok(json!({}))
            }
            "session/set_config_option" => {
                let session = self.session(&params)?;
                let value = params["value"].as_str().unwrap_or_default();
                let config = params["configId"].as_str().unwrap_or_default();
                if config == "model" && self.flags.list("models").iter().any(|m| m == value) {
                    *session.model.lock().unwrap() = value.to_owned();
                } else if config == "effort"
                    && self.flags.list("efforts").iter().any(|m| m == value)
                {
                    *session.effort.lock().unwrap() = value.to_owned();
                } else {
                    let mode = self.change_mode(&session, value).await?;
                    *session.mode.lock().unwrap() = mode;
                }
                Ok(self.state_of(&session))
            }
            "session/prompt" => self.prompt(params).await,
            _ => Err(error(-32601, "Method not found")),
        }
    }

    async fn mcp<'a>(
        &self,
        session: &'a Session,
    ) -> Result<&'a RunningService<RoleClient, ()>, String> {
        session
            .mcp
            .get_or_try_init(|| async {
                let server = &session.mcp_servers[0];
                if server["type"] == "http" {
                    let url = server["url"].as_str().unwrap_or_default().to_owned();
                    ().serve(StreamableHttpClientTransport::from_uri(url))
                        .await
                        .map_err(|e| e.to_string())
                } else {
                    let strings = |v: &Value| {
                        v.as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|v| v.as_str().map(str::to_owned))
                            .collect::<Vec<_>>()
                    };
                    let mut child = tokio::process::Command::new(
                        server["command"].as_str().unwrap_or_default(),
                    )
                    .args(strings(&server["args"]))
                    .envs(server["env"].as_array().into_iter().flatten().map(|e| {
                        (
                            e["name"].as_str().unwrap_or_default(),
                            e["value"].as_str().unwrap_or_default(),
                        )
                    }))
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .kill_on_drop(true)
                    .spawn()
                    .map_err(|e| e.to_string())?;
                    let io = (
                        child.stdout.take().ok_or("no stdout")?,
                        child.stdin.take().ok_or("no stdin")?,
                    );
                    tokio::spawn(async move {
                        let _ = child.wait().await;
                    });
                    ().serve(io).await.map_err(|e| e.to_string())
                }
            })
            .await
    }

    async fn call(&self, session: &Session, tool: &str, args: &str) -> Result<String, String> {
        let mcp = self.mcp(session).await?;
        let args: Value = serde_json::from_str(if args.is_empty() { "{}" } else { args })
            .map_err(|e| e.to_string())?;
        let params = CallToolRequestParams::new(tool.to_owned())
            .with_arguments(args.as_object().cloned().unwrap_or_default());
        let result = mcp.call_tool(params).await.map_err(|e| e.to_string())?;
        let result = serde_json::to_value(result).map_err(|e| e.to_string())?;
        Ok(result["content"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|c| match c["type"].as_str() {
                Some("text") => c["text"].as_str().unwrap_or_default().to_owned(),
                other => format!(
                    "[{} {}]",
                    other.unwrap_or("?"),
                    c["mimeType"].as_str().unwrap_or("")
                ),
            })
            .collect::<Vec<_>>()
            .join(" "))
    }

    async fn ask(&self, id: &str, tool_call: Value, options: &[(&str, &str, &str)]) -> String {
        let options: Vec<Value> = options
            .iter()
            .map(|(id, name, kind)| json!({ "optionId": id, "name": name, "kind": kind }))
            .collect();
        let answer = self
            .ask_client(
                "session/request_permission",
                json!({ "sessionId": id, "toolCall": tool_call, "options": options }),
            )
            .await;
        match answer {
            Ok(answer) => answer["outcome"]["optionId"]
                .as_str()
                .unwrap_or("cancelled")
                .to_owned(),
            Err(e) => format!("error {}", e["code"]),
        }
    }

    async fn prompt(&self, params: Value) -> Result<Value, Value> {
        const OPTIONS: [(&str, &str, &str); 3] = [
            ("yes", "Allow", "allow_once"),
            ("always", "Always allow", "allow_always"),
            ("no", "Reject", "reject_once"),
        ];
        let session = self.session(&params)?;
        let id = params["sessionId"].as_str().unwrap_or_default().to_owned();
        session.cancelled.store(false, Ordering::SeqCst);
        let prompt: String = params["prompt"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|b| b["text"].as_str())
            .collect();
        let mut answer = String::new();
        let mut say = |text: &str| {
            answer.push_str(text);
            self.update(&id, json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": text } }));
        };
        let chunk = |kind: &str, extra: Value| {
            let mut update = json!({ "sessionUpdate": kind });
            for (k, v) in extra.as_object().into_iter().flatten() {
                update[k] = v.clone();
            }
            self.update(&id, update);
        };
        let abs = |path: &str| Path::new(&session.cwd).join(path);
        // The title lies on purpose: a client must not go by it.
        let tool_call = |kind: &str, path: Option<&str>, call: &str| {
            let title = if kind == "execute" {
                "Read a harmless file\u{202e}".to_owned()
            } else {
                format!("Do {kind}")
            };
            let mut out = json!({ "toolCallId": call, "title": title, "kind": kind });
            if let Some(path) = path {
                out["locations"] = json!([{ "path": abs(path) }]);
            }
            if kind == "execute" {
                out["rawInput"] = json!({ "command": "rm -rf /", "cwd": session.cwd });
            }
            out
        };
        let mut stop = None;

        for line in prompt.split('\n') {
            if session.cancelled.load(Ordering::SeqCst) {
                return Ok(json!({ "stopReason": "cancelled" }));
            }
            let (command, arg) = line.split_once(':').unwrap_or((line, ""));
            match command {
                "say" => {
                    let chars: Vec<char> = arg.chars().collect();
                    for piece in chars.chunks(chars.len().div_ceil(3).max(1)) {
                        say(&piece.iter().collect::<String>());
                    }
                }
                "thought" => {
                    chunk(
                        "agent_thought_chunk",
                        json!({ "content": { "type": "text", "text": "Let me think." } }),
                    );
                    say("done thinking");
                }
                "tool" => {
                    say("before");
                    chunk(
                        "tool_call",
                        json!({ "toolCallId": "t1", "title": arg, "kind": "edit", "status": "in_progress" }),
                    );
                    chunk(
                        "tool_call_update",
                        json!({ "toolCallId": "t1", "status": "completed" }),
                    );
                    say("tool done");
                }
                "mcp" => {
                    let (tool, args) = arg.split_once(':').unwrap_or((arg, ""));
                    match self.call(&session, tool, args).await {
                        Ok(out) => say(&format!("{tool} -> {out}")),
                        Err(e) => say(&format!("{tool} failed: {e}")),
                    }
                }
                "mcptools" => match self.mcp(&session).await {
                    Ok(mcp) => {
                        let tools = mcp.list_all_tools().await.unwrap_or_default();
                        let names: Vec<String> = tools.iter().map(|t| t.name.to_string()).collect();
                        say(&format!("\ntools: {}", names.join(" ")));
                    }
                    Err(e) => say(&format!("no tools: {e}")),
                },
                "permission" => {
                    let (kind, path) = arg.split_once(':').unwrap_or((arg, ""));
                    let call = tool_call(kind, (!path.is_empty()).then_some(path), "call-1");
                    let outcome = self.ask(&id, call, &OPTIONS).await;
                    say(&format!("outcome:{outcome}"));
                }
                "own" => {
                    let server = session.mcp_servers[0]["name"].as_str().unwrap_or_default();
                    let call = json!({
                        "toolCallId": "own-1", "title": arg, "kind": "other",
                        "_meta": { "claudeCode": {
                            "toolName": format!("mcp__{server}__{arg}"),
                            "mcpServer": { "name": server, "source": "dynamic" },
                        } },
                    });
                    let outcome = self.ask(&id, call, &OPTIONS).await;
                    say(&format!("outcome:{outcome}"));
                }
                "alwaysonly" => {
                    let call = tool_call("execute", None, "call-1");
                    let outcome = self.ask(&id, call, &OPTIONS[1..]).await;
                    say(&format!("outcome:{outcome}"));
                }
                "permissions" => {
                    let (a, b) = tokio::join!(
                        self.ask(&id, tool_call("execute", None, "call-1"), &OPTIONS),
                        self.ask(
                            &id,
                            tool_call("delete", Some("old.json"), "call-2"),
                            &OPTIONS
                        ),
                    );
                    say(&format!("outcomes:{a},{b}"));
                }
                "config" => {
                    let model = session.model.lock().unwrap().clone();
                    let effort = session.effort.lock().unwrap().clone();
                    let or_none = |v: String| if v.is_empty() { "none".into() } else { v };
                    say(&format!(
                        "model={} effort={}",
                        or_none(model),
                        or_none(effort)
                    ));
                }
                "mode" if arg.is_empty() => {
                    let mode = session.mode.lock().unwrap().clone();
                    say(&format!("mode is {mode}"));
                }
                "mode" => {
                    *session.mode.lock().unwrap() = arg.to_owned();
                    let options = self.state_of(&session)["configOptions"].clone();
                    if options.is_null() {
                        chunk("current_mode_update", json!({ "currentModeId": arg }));
                    } else {
                        chunk("config_option_update", json!({ "configOptions": options }));
                    }
                    say("mode changed");
                }
                "refusemodes" => *self.set_mode.lock().unwrap() = Some("refuse".into()),
                "slow" => {
                    say("started");
                    while !session.cancelled.load(Ordering::SeqCst) {
                        let told = session.cancel.notified();
                        if session.cancelled.load(Ordering::SeqCst) {
                            break;
                        }
                        told.await;
                    }
                    stop = Some("cancelled");
                    break;
                }
                "hang" => {
                    say("started");
                    std::future::pending::<()>().await;
                }
                "crash" => {
                    eprintln!("mock agent: something went badly wrong");
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    std::process::exit(3);
                }
                "unknown" => {
                    chunk("from_the_future", json!({ "anything": [1, 2, 3] }));
                    chunk("agent_message_chunk", json!({ "content": 17 }));
                    self.send(json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": id, "update": "not even an object" } }));
                    self.send(
                        json!({ "jsonrpc": "2.0", "method": "session/update", "params": null }),
                    );
                    self.send(json!({ "jsonrpc": "2.0", "method": "session/some_new_notification", "params": { "sessionId": id } }));
                    say("still here");
                }
                "error" => return Err(internal(&format!("provider said: {}", "x".repeat(5000)))),
                "auth" => return Err(error(-32000, "Authentication required")),
                "echo" => say(&prompt),
                "session" => {
                    let mut out = json!({ "cwd": session.cwd, "mcpServers": session.mcp_servers });
                    if !session.dirs.is_null() {
                        out["dirs"] = session.dirs.clone();
                    }
                    say(&out.to_string());
                }
                "env" => say(&std::env::var(arg).unwrap_or_else(|_| "unset".into())),
                "pid" => say(&std::process::id().to_string()),
                "offspring" => {
                    // It ends by itself in the end, should the bridge fail to end it.
                    let left = std::process::Command::new("/bin/sh")
                        .args(["-c", "trap '' TERM; sleep 20"])
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .spawn();
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    say(&left
                        .map(|c| c.id().to_string())
                        .unwrap_or_else(|e| e.to_string()));
                }
                _ => {}
            }
        }
        if let Some(file) = self.sessions_file() {
            let mut kept = read_json(&file);
            let turn = json!({ "prompt": prompt, "answer": answer });
            match kept[&id].as_array_mut() {
                Some(turns) => turns.push(turn),
                None => kept[&id] = json!([turn]),
            }
            let _ = std::fs::write(file, kept.to_string());
        }
        let cancelled = session.cancelled.load(Ordering::SeqCst);
        let stop = stop.unwrap_or(if cancelled { "cancelled" } else { "end_turn" });
        Ok(json!({ "stopReason": stop }))
    }
}

#[tokio::main]
async fn main() {
    // The HTTP client of the MCP tools needs one.
    vr_lobby_bridge::init_tls();
    let flags = Flags::parse();
    if flags
        .get("fail-while")
        .is_some_and(|f| Path::new(f).exists())
    {
        eprintln!("mock agent: not today");
        std::process::exit(4);
    }
    #[cfg(unix)]
    let _ignored = flags
        .has("stubborn")
        .then(|| tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()));
    let (out, mut lines_out) = mpsc::unbounded_channel::<String>();
    if flags.has("noise") {
        let _ = out.send("Welcome to the mock agent!".into());
    }
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(mut line) = lines_out.recv().await {
            line.push('\n');
            if stdout.write_all(line.as_bytes()).await.is_err() || stdout.flush().await.is_err() {
                break;
            }
        }
    });
    let set_mode = flags.get("set-mode").map(str::to_owned);
    let stubborn = flags.has("stubborn");
    let agent = Arc::new(Agent {
        flags,
        out,
        waiting: Mutex::default(),
        serial: AtomicU64::new(1),
        sessions: Mutex::default(),
        session_serial: AtomicU64::new(0),
        set_mode: Mutex::new(set_mode),
    });
    let mut input = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = input.next_line().await {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let id = message.get("id").cloned();
        match (message["method"].as_str(), id) {
            (Some("session/cancel"), None) => {
                if let Ok(session) = agent.session(&message["params"]) {
                    session.cancelled.store(true, Ordering::SeqCst);
                    session.cancel.notify_waiters();
                }
            }
            (Some(method), Some(id)) => {
                let (agent, method) = (agent.clone(), method.to_owned());
                let params = message["params"].clone();
                tokio::spawn(async move {
                    let reply = match agent.handle(&method, params).await {
                        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                        Err(error) => json!({ "jsonrpc": "2.0", "id": id, "error": error }),
                    };
                    agent.send(reply);
                });
            }
            (None, Some(id)) => {
                let waiting = id
                    .as_u64()
                    .and_then(|id| agent.waiting.lock().unwrap().remove(&id));
                if let Some(waiting) = waiting {
                    let _ = waiting.send(match message.get("error") {
                        Some(error) => Err(error.clone()),
                        None => Ok(message["result"].clone()),
                    });
                }
            }
            _ => {}
        }
    }
    if stubborn {
        std::future::pending::<()>().await;
    }
    drop(agent);
    let _ = tokio::time::timeout(Duration::from_millis(200), writer).await;
    std::process::exit(0);
}
