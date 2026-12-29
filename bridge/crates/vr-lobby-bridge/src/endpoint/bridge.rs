//! `GET /bridge`: one agent for one tunnel. The agent is started first, so that a node learns in
//! the response why it could not be; then its input and output are the tunnel's first stream, and
//! every connection it makes to the MCP address it was given is another stream back to the node.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{FromRequestParts, Request, State};
use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use tokio::net::TcpListener;
use tokio::task::JoinSet;
use tokio_util::compat::FuturesAsyncReadCompatExt;
use vr_lobby_bridge_proto::MCP_PATH;

use super::App;
use super::agents::Started;
use crate::tunnel::{self, PEER_HEADER, PeerInfo};

/// How long a node has to start speaking ACP.
const FIRST_STREAM: Duration = Duration::from_secs(30);
/// Messages of the tunnel, which yamux keeps small.
const MAX_FRAME_BYTES: usize = 1024 * 1024;
/// MCP connections of one agent at one time.
const MAX_CONNECTIONS: usize = 32;

fn refuse(status: StatusCode, message: impl Into<String>) -> Response {
    (status, message.into()).into_response()
}

pub(super) async fn bridge(State(app): State<Arc<App>>, request: Request) -> Response {
    let query = request.uri().query().unwrap_or_default().to_owned();
    let query = |name: &str| {
        url::form_urlencoded::parse(query.as_bytes())
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    let (mut parts, _) = request.into_parts();
    let upgrade = match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
        Ok(upgrade) => upgrade,
        Err(rejection) => return rejection.into_response(),
    };
    let id = query("agent").unwrap_or_default();
    let Some(section) = app.agents.get(&id).cloned() else {
        return refuse(StatusCode::NOT_FOUND, "there is no such agent here");
    };
    let allow_auto = query("auto").as_deref() == Some("1");
    let Ok(slot) = app.slots.clone().try_acquire_owned() else {
        return refuse(
            StatusCode::SERVICE_UNAVAILABLE,
            "too many agents are running here already",
        );
    };
    let listener = match TcpListener::bind("127.0.0.1:0").await {
        Ok(listener) => listener,
        Err(error) => {
            return refuse(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("no port for its tools: {error}"),
            );
        }
    };
    let Ok(port) = listener.local_addr().map(|a| a.port()) else {
        return refuse(StatusCode::INTERNAL_SERVER_ERROR, "no port for its tools");
    };
    // Preparing and starting a program blocks for a moment.
    let started = {
        let (app, section) = (app.clone(), section.clone());
        tokio::task::spawn_blocking(move || app.agents.start(&section, allow_auto)).await
    };
    let started = match started {
        Ok(Ok(started)) => started,
        Ok(Err(error)) => return refuse(StatusCode::BAD_GATEWAY, error.message),
        Err(_) => return refuse(StatusCode::INTERNAL_SERVER_ERROR, "it could not be started"),
    };
    let info = PeerInfo {
        cwd: started.cwd.display().to_string(),
        mcp_url: format!("http://127.0.0.1:{port}{MCP_PATH}"),
        shim: app.shim.display().to_string(),
        ask_mode: app.agents.ask_mode(&section),
        auto_modes: app.agents.auto_modes(&section),
        extra_mcp: started.extra_mcp.clone(),
    };
    let Some(header) = serde_json::to_vec(&info)
        .ok()
        .and_then(|json| HeaderValue::from_str(&URL_SAFE_NO_PAD.encode(json)).ok())
    else {
        return refuse(
            StatusCode::INTERNAL_SERVER_ERROR,
            "it could not be described",
        );
    };
    tracing::info!(agent = %id, "a node's agent started");
    let mut response = upgrade
        .max_message_size(MAX_FRAME_BYTES)
        .max_frame_size(MAX_FRAME_BYTES)
        .on_upgrade(move |socket| async move {
            let _slot = slot;
            serve(&app, tunnel::pipe(socket), started, listener).await;
            tracing::info!(agent = %id, "a node's agent ended");
        });
    response.headers_mut().insert(PEER_HEADER, header);
    response
}

/// Until the agent ends or the node goes.
async fn serve(app: &App, pipe: tunnel::Pipe, started: Started, listener: TcpListener) {
    let closer = pipe.closer();
    let gone = pipe.ended.gone.clone();
    let (mux, mut streams) = tunnel::mux(pipe.io, yamux::Mode::Server);
    let mux = Arc::new(mux);
    let crate::acp::transport::Transport {
        mut input,
        mut output,
        control,
        peer: _,
    } = started.transport;

    let acp = tokio::select! {
        acp = streams.recv() => acp,
        () = gone.cancelled() => None,
        () = app.stop.cancelled() => None,
        () = tokio::time::sleep(FIRST_STREAM) => None,
    };
    let Some(acp) = acp else {
        control.close().await;
        return;
    };

    // Ends with this function, and with it every connection.
    let mut proxy = JoinSet::new();
    proxy.spawn({
        let mux = mux.clone();
        async move {
            let mut connections = JoinSet::new();
            loop {
                while connections.try_join_next().is_some() {}
                if connections.len() >= MAX_CONNECTIONS {
                    let _ = connections.join_next().await;
                }
                let Ok((mut local, _)) = listener.accept().await else {
                    break;
                };
                let mux = mux.clone();
                connections.spawn(async move {
                    if let Ok(stream) = mux.open().await {
                        let _ =
                            tokio::io::copy_bidirectional(&mut local, &mut stream.compat()).await;
                    }
                });
            }
        }
    });

    let (mut from_node, mut to_node) = tokio::io::split(acp.compat());
    let exited = {
        let reading = async {
            let _ = tokio::io::copy(&mut from_node, &mut input).await;
        };
        let writing = async {
            let _ = tokio::io::copy(&mut output, &mut to_node).await;
            // Its output ended: it is ending, and says how in a moment.
            let _ = tokio::time::timeout(Duration::from_secs(2), control.closed()).await;
        };
        tokio::select! {
            () = reading => false,
            () = writing => true,
            () = control.closed() => true,
            () = gone.cancelled() => false,
            () = app.stop.cancelled() => false,
        }
    };
    if exited {
        // What it said last goes out before the reason does.
        tokio::time::sleep(Duration::from_millis(100)).await;
        closer.close(&control.last_error());
    } else {
        closer.close(if app.stop.is_cancelled() {
            "(the endpoint is stopping)."
        } else {
            ""
        });
    }
    drop(input);
    control.close().await;
    // The reason has to be on its way before the streams are torn down.
    let _ = tokio::time::timeout(Duration::from_secs(3), gone.cancelled()).await;
}
