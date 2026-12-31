//! The agent side of the line: a program the bridge runs, spoken to in the Agent Client Protocol, a line of JSON each
//! way. Its tools and what it may do are set up where it runs; a permission it asks for here is refused.

use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};

use crate::client::{refusal, Line};

/// A running agent and the conversation with it.
pub(crate) struct Agent {
    program: String,
    pub(crate) handle: String,
    session: String,
    last_id: u64,
    /// The question it is working on.
    prompt: Option<u64>,
}

impl Line {
    /// The whole answer of agent `program`, started if it does not run yet.
    pub(crate) async fn ask(&mut self, program: &str, text: &str) -> Result<String> {
        if self.agent.as_ref().is_none_or(|a| a.program != program) {
            self.start(program).await?;
        }
        let agent = self.agent.as_ref().context("no agent")?;
        let params = json!({ "sessionId": agent.session, "prompt": [{ "type": "text", "text": text }] });
        let id = self.request("session/prompt", params).await?;
        self.agent.as_mut().context("the agent ended")?.prompt = Some(id);
        let mut said = String::new();
        let answer = self.result_of(id, &mut said).await;
        if let Some(agent) = &mut self.agent {
            agent.prompt = None;
        }
        answer?;
        Ok(said)
    }

    async fn start(&mut self, program: &str) -> Result<()> {
        if let Some(old) = self.agent.take() {
            self.send(&json!({ "type": "exec.close", "handle_id": old.handle })).await?;
        }
        let req_id = self.request_id();
        self.send(&json!({ "type": "exec.spawn", "req_id": req_id, "id": program })).await?;
        let spawned = self.answer_to(req_id, "exec.spawned").await?;
        let text = |key: &str| spawned[key].as_str().map(str::to_owned).with_context(|| format!("no {key}"));
        let cwd = text("cwd")?;
        self.agent = Some(Agent {
            program: program.to_owned(),
            handle: text("handle_id")?,
            session: String::new(),
            last_id: 0,
            prompt: None,
        });
        let started = self.open_session(&cwd).await;
        if started.is_err() {
            self.agent = None;
        }
        started
    }

    async fn open_session(&mut self, cwd: &str) -> Result<()> {
        let id = self.request("initialize", json!({ "protocolVersion": 1, "clientCapabilities": {} })).await?;
        self.result_of(id, &mut String::new()).await?;
        let id = self.request("session/new", json!({ "cwd": cwd, "mcpServers": [] })).await?;
        let new = self.result_of(id, &mut String::new()).await?;
        let session = new["sessionId"].as_str().context("the agent opened no session")?.to_owned();
        self.agent.as_mut().context("the agent ended")?.session = session;
        Ok(())
    }

    async fn write(&mut self, mut message: Value) -> Result<()> {
        message["jsonrpc"] = "2.0".into();
        let handle = self.agent.as_ref().context("the agent ended")?.handle.clone();
        self.send(&json!({ "type": "exec.write", "handle_id": handle, "line": message.to_string() })).await
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<u64> {
        let agent = self.agent.as_mut().context("the agent ended")?;
        agent.last_id += 1;
        let id = agent.last_id;
        self.write(json!({ "id": id, "method": method, "params": params })).await?;
        Ok(id)
    }

    /// Reads the agent until it answers request `id`, gathering what it says and answering what it asks.
    async fn result_of(&mut self, id: u64, said: &mut String) -> Result<Value> {
        loop {
            let frame = self.frame().await?;
            let handle = self.agent.as_ref().context("the agent ended")?.handle.clone();
            if frame["type"] == "error" {
                bail!(refusal(&frame));
            }
            self.meanwhile(&frame);
            if self.agent.is_none() {
                bail!("the agent ended");
            }
            if frame["type"] != "exec.stdout" || frame["handle_id"] != *handle {
                continue;
            }
            let Ok(message) = serde_json::from_str::<Value>(frame["line"].as_str().unwrap_or_default()) else {
                continue;
            };
            match message["method"].as_str() {
                Some("session/update") => gather(&message["params"]["update"], said),
                Some(method) if !message["id"].is_null() => {
                    let answer = if method == "session/request_permission" {
                        json!({ "id": message["id"], "result": { "outcome": { "outcome": "cancelled" } } })
                    } else {
                        json!({ "id": message["id"], "error": { "code": -32601, "message": "not here" } })
                    };
                    self.write(answer).await?;
                }
                Some(_) => {}
                None if message["id"] == id => {
                    if let Some(error) = message.get("error") {
                        return Err(anyhow!("the agent: {}", error["message"].as_str().unwrap_or("failed")));
                    }
                    return Ok(message["result"].clone());
                }
                None => {}
            }
        }
    }

    /// Stops the question in hand and waits for the agent to say that it has.
    pub(crate) async fn cancel_prompt(&mut self) -> Result<()> {
        let agent = self.agent.as_ref().context("no agent")?;
        let (id, session) = (agent.prompt.context("no question")?, agent.session.clone());
        self.write(json!({ "method": "session/cancel", "params": { "sessionId": session } })).await?;
        self.result_of(id, &mut String::new()).await?;
        if let Some(agent) = &mut self.agent {
            agent.prompt = None;
        }
        Ok(())
    }
}

/// One `session/update`: its words are added; a tool in between parts what was said before it from what follows.
fn gather(update: &Value, said: &mut String) {
    match update["sessionUpdate"].as_str() {
        Some("agent_message_chunk") => said.push_str(update["content"]["text"].as_str().unwrap_or_default()),
        Some("tool_call") if !said.is_empty() && !said.ends_with(' ') => said.push(' '),
        _ => {}
    }
}
