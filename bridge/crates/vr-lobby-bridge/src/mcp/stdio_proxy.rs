//! `mcp-stdio`: how an agent that can only start a program reaches a running bridge's `/mcp`.
//! Every message is passed on, both ways. It holds no tools and no state of its own.

use std::collections::HashSet;
use std::pin::Pin;

use anyhow::{Result, bail};
use rmcp::model::{ErrorData, JsonRpcMessage, ServerJsonRpcMessage};
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::transport::{StreamableHttpClientTransport, Transport};
use rmcp::{RoleClient, RoleServer};
use tokio::sync::mpsc;

/// The variable with the query of the bridge's address. It holds what tells the hosted agent from
/// any other, and a command line can be read by every user of the computer.
pub const QUERY_ENV: &str = "LOBBY_MCP_QUERY";

/// The address to forward to. Only a bridge on this computer is taken.
pub fn address(url: &str, query: Option<&str>) -> Result<url::Url> {
    let mut address = url::Url::parse(url)?;
    let local = address.scheme() == "http"
        && address
            .host_str()
            .is_some_and(|h| ["127.0.0.1", "localhost", "[::1]"].contains(&h));
    if !local {
        bail!(
            "--url has to be the address of a bridge on this computer, like http://127.0.0.1:47810/mcp"
        );
    }
    if let Some(query) = query.filter(|q| !q.is_empty()) {
        address.set_query(Some(query));
    }
    Ok(address)
}

type Sending = Pin<Box<dyn Future<Output = ()> + Send>>;

/// Runs until either side closes. Nothing but MCP is written to stdout.
pub async fn run(address: url::Url) -> Result<()> {
    let client = crate::http_client().no_proxy().build()?;
    let mut upstream = StreamableHttpClientTransport::with_client(
        client,
        StreamableHttpClientTransportConfig::with_uri(address.as_str()),
    );
    let (stdin, stdout) = rmcp::transport::stdio();
    let mut local =
        rmcp::transport::async_rw::AsyncRwTransport::<RoleServer, _, _>::new(stdin, stdout);
    // What goes up is sent one at a time and in order, beside the reading of both sides.
    let (queue, mut queued) = mpsc::channel::<Sending>(64);
    let (refused, mut refusals) = mpsc::channel::<ServerJsonRpcMessage>(64);
    let sender = tokio::spawn(async move {
        while let Some(sending) = queued.recv().await {
            sending.await;
        }
    });

    // What the local side asked and nobody has answered yet.
    let mut pending = HashSet::new();
    loop {
        tokio::select! {
            message = local.receive() => {
                let Some(message) = message else { break };
                let id = match &message {
                    JsonRpcMessage::Request(request) => Some(request.id.clone()),
                    _ => None,
                };
                pending.extend(id.clone());
                let sent = Transport::<RoleClient>::send(&mut upstream, message);
                let refused = refused.clone();
                let sending: Sending = Box::pin(async move {
                    if let Err(error) = sent.await {
                        tracing::warn!("the bridge could not be reached: {error}");
                        // A request must not be left hanging: its caller is told.
                        if let Some(id) = id {
                            let why = format!("The lobby bridge could not be reached: {error}");
                            let error = ErrorData::internal_error(why, None);
                            let _ = refused.send(ServerJsonRpcMessage::error(error, Some(id))).await;
                        }
                    }
                });
                if queue.send(sending).await.is_err() {
                    break;
                }
            }
            message = Transport::<RoleClient>::receive(&mut upstream) => {
                let Some(message) = message else {
                    // The bridge is gone. No request may be left hanging.
                    for id in pending.drain() {
                        let why = "The lobby bridge could not be reached.";
                        let error = ErrorData::internal_error(why, None);
                        let _ = local.send(ServerJsonRpcMessage::error(error, Some(id))).await;
                    }
                    break;
                };
                match &message {
                    JsonRpcMessage::Response(response) => {
                        pending.remove(&response.id);
                    }
                    JsonRpcMessage::Error(error) => {
                        if let Some(id) = &error.id {
                            pending.remove(id);
                        }
                    }
                    _ => {}
                }
                if local.send(message).await.is_err() {
                    break;
                }
            }
            Some(message) = refusals.recv() => {
                if let JsonRpcMessage::Error(error) = &message
                    && let Some(id) = &error.id
                {
                    pending.remove(id);
                }
                if local.send(message).await.is_err() {
                    break;
                }
            }
        }
    }
    // Tells the bridge that this agent has left, rather than letting it find out later.
    drop(queue);
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), sender).await;
    let _ = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        Transport::<RoleClient>::close(&mut upstream),
    )
    .await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_bridge_on_this_computer() {
        let with = address("http://127.0.0.1:47810/mcp", Some("acp=n")).unwrap();
        assert_eq!(with.as_str(), "http://127.0.0.1:47810/mcp?acp=n");
        assert!(address("http://example.com/mcp", None).is_err());
        assert!(address("https://localhost/mcp", None).is_err());
    }
}
