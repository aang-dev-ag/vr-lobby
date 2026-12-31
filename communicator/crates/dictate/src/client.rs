//! The one line to the bridge. A minimal bridge lets one client in at a time (protocol/minimal-bridge-v1.md), so the
//! speech, the voice and the agent all go over this one, and the bridge asked has to be this app's own, never the lobby
//! page's. The line is opened when first needed and then kept, which keeps the agent and its conversation alive.

use std::future::Future;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::AUTHORIZATION;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::acp::Agent;
use crate::bridge::{body, hearing, speaking, words, Bridge};

/// The newest version we speak. What we use is as it was in the first, so any bridge from 2 on will do.
const VERSION: u64 = 3;
/// How long a given up question may take to stop before the agent is ended instead.
const STOP_WITHIN: Duration = Duration::from_secs(5);

enum Job {
    /// The fields of an `http.request`.
    Http(Value),
    /// Words to the agent the bridge runs under this id.
    Ask { program: String, text: String },
}

struct Command {
    job: Job,
    within: Duration,
    reply: oneshot::Sender<Result<Value>>,
}

#[derive(Clone)]
pub struct Client {
    commands: mpsc::UnboundedSender<Command>,
}

impl Client {
    /// A client, and the task that keeps its line: spawn it on a tokio runtime. It ends when the last client is gone.
    pub fn new(bridge: Bridge) -> (Self, impl Future<Output = ()> + Send) {
        let (commands, waiting) = mpsc::unbounded_channel();
        (Self { commands }, run(bridge, waiting))
    }

    /// Sends 16 kHz mono 16 bit samples to the speech endpoint and returns what was said.
    pub async fn transcribe(&self, endpoint: &str, pcm: &[u8], within: Duration) -> Result<String> {
        words(&self.call(Job::Http(hearing(endpoint, pcm)), within).await?)
    }

    /// A WAV file of `text` in `voice`, from a voice endpoint.
    pub async fn speak(&self, endpoint: &str, voice: &str, text: &str, within: Duration) -> Result<Vec<u8>> {
        body(&self.call(Job::Http(speaking(endpoint, voice, text)), within).await?, "voice server")
    }

    /// Says `text` to the agent `program` and returns its whole answer. Dropping the future stops the agent.
    pub async fn ask(&self, program: &str, text: &str, within: Duration) -> Result<String> {
        let job = Job::Ask { program: program.to_owned(), text: text.to_owned() };
        let answer = self.call(job, within).await?;
        Ok(answer.as_str().unwrap_or_default().trim().to_owned())
    }

    async fn call(&self, job: Job, within: Duration) -> Result<Value> {
        let (reply, answer) = oneshot::channel();
        self.commands.send(Command { job, within, reply }).map_err(|_| anyhow!("the line is closed"))?;
        answer.await.map_err(|_| anyhow!("the line is closed"))?
    }
}

async fn run(bridge: Bridge, mut waiting: mpsc::UnboundedReceiver<Command>) {
    let mut line = Line::default();
    loop {
        tokio::select! {
            command = waiting.recv() => match command {
                Some(command) => serve(&mut line, &bridge, command).await,
                None => break,
            },
            // Read while nothing is asked, so that pings are answered and an ended agent is noticed.
            frame = line.frame(), if line.socket.is_some() => match frame {
                Ok(frame) => line.meanwhile(&frame),
                Err(error) => {
                    log::debug!("the bridge's line: {error:#}");
                    line.drop_all();
                }
            },
        }
    }
}

async fn serve(line: &mut Line, bridge: &Bridge, mut command: Command) {
    // A question waiting behind another may have been given up before its turn.
    if command.reply.is_closed() {
        return;
    }
    let done = tokio::select! {
        done = tokio::time::timeout(command.within, line.do_job(bridge, command.job)) => Some(done),
        () = command.reply.closed() => None,
    };
    match done {
        Some(Ok(done)) => {
            if line.broken {
                line.drop_all();
            }
            let _ = command.reply.send(done);
        }
        // Out of time or given up: nobody waits for what the agent is still doing.
        Some(Err(_)) => {
            line.stop().await;
            let _ = command.reply.send(Err(anyhow!("no answer in time")));
        }
        None => line.stop().await,
    }
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[derive(Default)]
pub(crate) struct Line {
    socket: Option<Socket>,
    broken: bool,
    last_request: u64,
    pub(crate) agent: Option<Agent>,
}

impl Line {
    async fn do_job(&mut self, bridge: &Bridge, job: Job) -> Result<Value> {
        if self.socket.is_none() {
            self.open(bridge).await?;
        }
        match job {
            Job::Http(mut request) => {
                let req_id = self.request_id();
                request["type"] = "http.request".into();
                request["req_id"] = req_id.into();
                request["timeout_ms"] = 60_000.into();
                self.send(&request).await?;
                self.answer_to(req_id, "http.response").await
            }
            Job::Ask { program, text } => Ok(self.ask(&program, &text).await?.into()),
        }
    }

    async fn open(&mut self, bridge: &Bridge) -> Result<()> {
        let mut request = bridge.url.as_str().into_client_request().context("the bridge's address")?;
        let header = format!("Bearer {}", bridge.token).parse().context("the bridge's token")?;
        request.headers_mut().insert(AUTHORIZATION, header);
        let (socket, _) =
            tokio_tungstenite::connect_async(request).await.context("the Mac's bridge does not answer")?;
        self.socket = Some(socket);
        self.broken = false;
        self.send(&json!({ "type": "hello", "protocol": "minimal", "version": VERSION })).await?;
        loop {
            let frame = self.frame().await?;
            match frame["type"].as_str() {
                Some("welcome") => return Ok(()),
                Some("error") => {
                    self.broken = true;
                    bail!(refusal(&frame));
                }
                _ => {}
            }
        }
    }

    pub(crate) fn request_id(&mut self) -> u64 {
        self.last_request += 1;
        self.last_request
    }

    pub(crate) async fn send(&mut self, frame: &Value) -> Result<()> {
        let socket = self.socket.as_mut().context("no line")?;
        let sent = socket.send(Message::text(frame.to_string())).await;
        self.broken |= sent.is_err();
        sent.context("sending to the bridge")
    }

    /// The bridge's next frame.
    pub(crate) async fn frame(&mut self) -> Result<Value> {
        let socket = self.socket.as_mut().context("no line")?;
        loop {
            let message = match socket.next().await {
                Some(Ok(message)) => message,
                Some(Err(error)) => {
                    self.broken = true;
                    return Err(anyhow::Error::new(error).context("the bridge's line"));
                }
                None => {
                    self.broken = true;
                    bail!("the bridge closed the line");
                }
            };
            match message {
                Message::Text(text) => return serde_json::from_str(&text).context("a frame of the bridge"),
                Message::Close(Some(close)) => {
                    self.broken = true;
                    bail!("the bridge closed: {} {}", u16::from(close.code), close.reason);
                }
                _ => {}
            }
        }
    }

    /// The frame of type `kind` that answers request `req_id`.
    pub(crate) async fn answer_to(&mut self, req_id: u64, kind: &str) -> Result<Value> {
        loop {
            let frame = self.frame().await?;
            if frame["type"] == kind && frame["req_id"] == req_id {
                return Ok(frame);
            }
            if frame["type"] == "error" && (frame["req_id"] == req_id || frame["req_id"].is_null()) {
                bail!(refusal(&frame));
            }
            self.meanwhile(&frame);
        }
    }

    /// What a frame nobody waited for means.
    pub(crate) fn meanwhile(&mut self, frame: &Value) {
        if frame["type"] == "exec.exited" && self.agent.as_ref().is_some_and(|a| frame["handle_id"] == *a.handle) {
            self.agent = None;
        }
    }

    fn drop_all(&mut self) {
        self.socket = None;
        self.agent = None;
        self.broken = false;
    }

    /// Stops the question in hand, keeping the conversation if the agent stops in time.
    async fn stop(&mut self) {
        let stopped = tokio::time::timeout(STOP_WITHIN, self.cancel_prompt()).await;
        if !matches!(stopped, Ok(Ok(()))) || self.broken {
            // With the line gone the bridge ends the agent itself, after its grace time.
            self.drop_all();
        }
    }
}

pub(crate) fn refusal(frame: &Value) -> String {
    format!("the bridge refused: {}", frame["message"].as_str().unwrap_or("?"))
}

#[cfg(test)]
mod tests {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use tokio::net::TcpListener;

    use super::*;

    async fn next(socket: &mut WebSocketStream<TcpStream>) -> Value {
        serde_json::from_str(&socket.next().await.unwrap().unwrap().into_text().unwrap()).unwrap()
    }

    async fn put(socket: &mut WebSocketStream<TcpStream>, frame: Value) {
        socket.send(Message::text(frame.to_string())).await.unwrap();
    }

    /// A bridge with a speech endpoint and an agent that asks for a permission before it answers.
    async fn pretend(listener: TcpListener) {
        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        next(&mut socket).await;
        put(&mut socket, json!({ "type": "welcome", "protocol": "minimal", "version": 3 })).await;
        loop {
            let frame = next(&mut socket).await;
            match frame["type"].as_str().unwrap() {
                "http.request" => {
                    let body = STANDARD.encode(r#"{"text":"heard"}"#);
                    let req_id = frame["req_id"].clone();
                    let answer = json!({ "type": "http.response", "req_id": req_id, "ok": true, "status": 200, "body_b64": body });
                    put(&mut socket, answer).await;
                }
                "exec.spawn" => {
                    let req_id = frame["req_id"].clone();
                    put(
                        &mut socket,
                        json!({ "type": "exec.spawned", "req_id": req_id, "handle_id": "h", "cwd": "/w" }),
                    )
                    .await;
                }
                "exec.write" => {
                    let asked: Value = serde_json::from_str(frame["line"].as_str().unwrap()).unwrap();
                    let id = asked["id"].clone();
                    let say = |message: Value| json!({ "type": "exec.stdout", "handle_id": "h", "seq": 1, "line": message.to_string() });
                    match asked["method"].as_str() {
                        Some("initialize") => put(&mut socket, say(json!({ "id": id, "result": {} }))).await,
                        Some("session/new") => {
                            put(&mut socket, say(json!({ "id": id, "result": { "sessionId": "s" } }))).await;
                        }
                        Some("session/prompt") => {
                            let permission = json!({ "id": 7, "method": "session/request_permission", "params": {} });
                            put(&mut socket, say(permission)).await;
                            let refused = next(&mut socket).await;
                            assert!(refused["line"].as_str().unwrap().contains("cancelled"), "{refused}");
                            let chunk = json!({ "method": "session/update", "params": { "update": {
                                "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Well done." } } } });
                            put(&mut socket, say(chunk)).await;
                            put(&mut socket, say(json!({ "id": id, "result": { "stopReason": "end_turn" } }))).await;
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
    }

    #[tokio::test]
    async fn hears_and_asks_over_one_line() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/minimal/v1", listener.local_addr().unwrap());
        tokio::spawn(pretend(listener));
        let (client, line) = Client::new(Bridge { url, token: "t".into(), endpoint: "stt".into() });
        tokio::spawn(line);
        let within = Duration::from_secs(5);
        assert_eq!(client.transcribe("stt", &[0; 320], within).await.unwrap(), "heard");
        assert_eq!(client.ask("coach", "How was that?", within).await.unwrap(), "Well done.");
        // The second question goes to the same agent.
        assert_eq!(client.ask("coach", "And now?", within).await.unwrap(), "Well done.");
    }
}
