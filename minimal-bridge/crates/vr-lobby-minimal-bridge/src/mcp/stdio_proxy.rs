//! `mcp-stdio --url <url>`: for an agent that only speaks stdio. Wave 1, R3.
//!
//! One JSON-RPC message a line, each posted to the bridge's `/mcp` as it is. Requests run side by
//! side, so that a long one holds up nothing; the page's notifications come over the `GET` stream.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, bail};
use futures_util::StreamExt;
use reqwest::header::{ACCEPT, CONTENT_TYPE};
use reqwest::{Client, Response, StatusCode};
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;
use url::{Host, Url};

const SESSION: &str = "mcp-session-id";
/// Requests waiting at one time.
const MAX_IN_FLIGHT: usize = 64;
/// How long open requests have once the input ends.
const EOF_GRACE: Duration = Duration::from_secs(2);
/// The longest event of a stream that is read.
const MAX_EVENT_BYTES: usize = 16 * 1024 * 1024;

pub fn run(url: &str) -> anyhow::Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let input = BufReader::new(tokio::io::stdin());
    let result = runtime.block_on(proxy(url, input, tokio::io::stdout()));
    // A read of stdin cannot be interrupted: do not wait for it.
    runtime.shutdown_background();
    result
}

struct Link {
    client: Client,
    url: Url,
    session: watch::Sender<Option<String>>,
    output: mpsc::Sender<String>,
}

/// Only the bridge of this computer: nothing of the agent's goes elsewhere.
fn loopback_url(text: &str) -> anyhow::Result<Url> {
    let url = Url::parse(text).context("--url is not a URL")?;
    let loopback = match url.host() {
        Some(Host::Domain(name)) => name == "localhost",
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    };
    let plain = url.username().is_empty() && url.password().is_none();
    if url.scheme() != "http" || !loopback || !plain {
        bail!("--url must be an http:// address of this computer");
    }
    Ok(url)
}

/// [`run`] over any input and output. Ends the session when the input does.
pub async fn proxy<R, W>(url: &str, input: R, mut output: W) -> anyhow::Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let url = loopback_url(url)?;
    let client = crate::tls::direct_client()
        .connect_timeout(Duration::from_secs(5))
        .build()?;
    let (sender, mut lines) = mpsc::channel::<String>(16);
    let link = Arc::new(Link {
        client,
        url,
        session: watch::Sender::new(None),
        output: sender,
    });
    let write = async move {
        while let Some(mut line) = lines.recv().await {
            line.push('\n');
            output.write_all(line.as_bytes()).await?;
            output.flush().await?;
        }
        anyhow::Ok(())
    };
    let (read, written) = tokio::join!(forward(link, input), write);
    read.and(written)
}

async fn forward<R: AsyncBufRead + Unpin>(link: Arc<Link>, input: R) -> anyhow::Result<()> {
    let mut listener = JoinSet::new();
    listener.spawn(listen(Arc::clone(&link)));
    let mut flights = JoinSet::new();
    let mut lines = input.lines();
    let read = loop {
        let line = match lines.next_line().await {
            Ok(Some(line)) => line,
            Ok(None) => break Ok(()),
            Err(error) => break Err(error.into()),
        };
        if line.trim().is_empty() {
            continue;
        }
        let ids = request_ids(&line);
        while flights.try_join_next().is_some() {}
        // Notifications keep their order, and the first message makes the session.
        if ids.is_empty() || link.session.borrow().is_none() {
            send(Arc::clone(&link), line, ids).await;
        } else {
            if flights.len() >= MAX_IN_FLIGHT {
                flights.join_next().await;
            }
            flights.spawn(send(Arc::clone(&link), line, ids));
        }
    };
    let drain = async { while flights.join_next().await.is_some() {} };
    let _ = tokio::time::timeout(EOF_GRACE, drain).await;
    flights.shutdown().await;
    listener.shutdown().await;
    let session = link.session.borrow().clone();
    if let Some(session) = session {
        let delete = link.client.delete(link.url.clone()).timeout(EOF_GRACE);
        if let Err(error) = delete.header(SESSION, session).send().await {
            eprintln!("mcp-stdio: the session was not closed: {error}");
        }
    }
    read
}

/// The ids that a line waits for answers to.
fn request_ids(line: &str) -> Vec<Value> {
    let id = |message: &Value| {
        message.get("method")?;
        message.get("id").cloned()
    };
    match serde_json::from_str::<Value>(line) {
        Ok(Value::Array(batch)) => batch.iter().filter_map(id).collect(),
        Ok(message) => id(&message).into_iter().collect(),
        Err(_) => Vec::new(),
    }
}

/// Posts one line. A request that fails is answered here, or the agent would wait for ever.
async fn send(link: Arc<Link>, line: String, ids: Vec<Value>) {
    if let Err(error) = exchange(&link, line).await {
        eprintln!("mcp-stdio: {error:#}");
        for id in ids {
            let error = json!({ "code": -32000, "message": format!("{error:#}") });
            let answer = json!({ "jsonrpc": "2.0", "id": id, "error": error });
            let _ = link.output.send(answer.to_string()).await;
        }
    }
}

async fn exchange(link: &Link, line: String) -> anyhow::Result<()> {
    let mut session = link.session.borrow().clone();
    let mut retried = false;
    let response = loop {
        let mut request = link
            .client
            .post(link.url.clone())
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "application/json, text/event-stream")
            .body(line.clone());
        if let Some(id) = &session {
            request = request.header(SESSION, id);
        }
        let response = request.send().await.context("the bridge is not reached")?;
        // The bridge was started anew: go on in a new session.
        if response.status() == StatusCode::NOT_FOUND && session.is_some() && !retried {
            retried = true;
            // Unless another request has a new one already.
            link.session
                .send_if_modified(|current| *current == session && current.take().is_some());
            session = link.session.borrow().clone();
            continue;
        }
        break response;
    };
    let status = response.status();
    if !status.is_success() {
        let reason = response.text().await.unwrap_or_default();
        bail!("the bridge answered {status}: {reason}");
    }
    if let Some(id) = response
        .headers()
        .get(SESSION)
        .and_then(|v| v.to_str().ok())
    {
        link.session.send_if_modified(|current| {
            let new = current.as_deref() != Some(id);
            if new {
                *current = Some(id.to_owned());
            }
            new
        });
    }
    if status == StatusCode::ACCEPTED {
        return Ok(());
    }
    let kind = response.headers().get(CONTENT_TYPE);
    if kind.is_some_and(|k| k.as_bytes().starts_with(b"text/event-stream")) {
        return events(link, response).await;
    }
    let body = response.bytes().await.context("the answer broke off")?;
    let answer: Value = serde_json::from_slice(&body).context("the answer is not JSON")?;
    link.output.send(answer.to_string()).await?;
    Ok(())
}

/// Writes the message of every event of a stream, one a line.
async fn events(link: &Link, response: Response) -> anyhow::Result<()> {
    let mut chunks = response.bytes_stream();
    let mut pending = Vec::new();
    let mut data = String::new();
    while let Some(chunk) = chunks.next().await {
        pending.extend_from_slice(&chunk.context("the stream broke off")?);
        let mut start = 0;
        while let Some(length) = pending[start..].iter().position(|b| *b == b'\n') {
            let text = String::from_utf8_lossy(&pending[start..start + length]);
            let text = text.trim_end_matches('\r');
            start += length + 1;
            if let Some(value) = text.strip_prefix("data:") {
                if !data.is_empty() {
                    data.push('\n');
                }
                data.push_str(value.strip_prefix(' ').unwrap_or(value));
            } else if text.is_empty() && !data.is_empty() {
                if let Ok(message) = serde_json::from_str::<Value>(&data) {
                    link.output.send(message.to_string()).await?;
                }
                data.clear();
            }
        }
        pending.drain(..start);
        if pending.len() + data.len() > MAX_EVENT_BYTES {
            bail!("an event of the stream is too large");
        }
    }
    Ok(())
}

/// Keeps a `GET` stream open for the session there is.
async fn listen(link: Arc<Link>) {
    let mut sessions = link.session.subscribe();
    loop {
        let session = sessions.borrow_and_update().clone();
        let stream = async {
            let Some(id) = session else {
                return std::future::pending().await;
            };
            loop {
                let get = link.client.get(link.url.clone());
                let get = get.header(ACCEPT, "text/event-stream").header(SESSION, &id);
                if let Ok(response) = get.send().await
                    && response.status().is_success()
                    && let Err(error) = events(&link, response).await
                {
                    eprintln!("mcp-stdio: {error:#}");
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        };
        tokio::select! {
            () = stream => {}
            changed = sessions.changed() => if changed.is_err() { return },
        }
    }
}
