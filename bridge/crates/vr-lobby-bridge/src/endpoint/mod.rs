//! `vr-lobby-bridge endpoint`: one port on a computer that runs agents, writes down speech and
//! speaks for a VR node elsewhere. `GET /info`, `GET /bridge`, `/agents/{id}/acp` for other ACP
//! clients, the node's own speech-to-text routes and `/v1/audio/speech`. Every request needs the
//! token, and none may come from a web page.

pub mod agents;
mod bridge;
pub mod discovery;
pub mod resolver;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol::{Agent, ByteStreams, Client, ConnectTo};
use agent_client_protocol_http::{AcpHttpServer, ServerOptions};
use axum::Router;
use axum::body::Bytes;
use axum::extract::multipart::MultipartRejection;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{DefaultBodyLimit, Multipart, Request, State};
use axum::http::{StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde_json::json;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_rustls::TlsAcceptor;
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};
use tokio_util::sync::CancellationToken;
use vr_lobby_bridge_proto::discovery::{BRIDGE_PATH, EndpointInfo, INFO_PATH, SPEECH_PATH};
use vr_lobby_bridge_proto::{LISTEN_PATH, PROTOCOL_VERSION, TRANSCRIPTIONS_PATH};

use self::agents::{Agents, Started};
use crate::acp::transport::TransportError;
use crate::secrets::Secret;
use crate::security::{api_token, subprotocol_token, token_matches};
use crate::stt::{self, SttRouter};
use crate::swap::Swappable;
use crate::tls::Listener;
use crate::voice::{self, Speaker};

/// Agent processes at one time, for every node and client together.
const MAX_AGENTS: usize = 16;
const MAX_AUDIO_FRAME_BYTES: usize = 1024 * 1024;
const MAX_UPLOAD_BYTES: usize = 512 * 1024 * 1024;
/// Of a `/v1/audio/speech` request: text only.
const MAX_SPEECH_BYTES: usize = 64 * 1024;
const CLOSE_GRACE: Duration = Duration::from_secs(5);

pub struct EndpointOptions {
    pub bind: SocketAddr,
    pub token: Secret,
    /// What it calls itself.
    pub name: String,
    pub agents: Agents,
    pub stt: Option<Arc<SttRouter>>,
    pub tts: Option<Arc<Speaker>>,
    pub tls: Option<TlsAcceptor>,
    /// This program, for an agent that only takes MCP servers on stdin and stdout.
    pub shim: PathBuf,
}

struct App {
    token: Secret,
    name: String,
    agents: Agents,
    stt: Option<Arc<SttRouter>>,
    tts: Option<Arc<Speaker>>,
    shim: PathBuf,
    slots: Arc<Semaphore>,
    stop: CancellationToken,
}

pub struct Endpoint {
    pub addr: SocketAddr,
    routes: Swappable,
    app: Arc<App>,
    stop: CancellationToken,
    server: tokio::task::JoinHandle<std::io::Result<()>>,
}

impl Endpoint {
    /// Takes a changed name, agents and speech without closing the tunnels that are open. A client
    /// of `/agents/{id}/acp` has to initialize again.
    pub fn reconfigure(
        &mut self,
        name: String,
        agents: Agents,
        stt: Option<Arc<SttRouter>>,
        tts: Option<Arc<Speaker>>,
    ) {
        self.app = Arc::new(App {
            token: self.app.token.clone(),
            name,
            agents,
            stt,
            tts,
            shim: self.app.shim.clone(),
            slots: self.app.slots.clone(),
            stop: self.stop.clone(),
        });
        self.routes.set(router(self.app.clone()));
    }

    /// The agent processes that tunnels hold now.
    pub fn running_agents(&self) -> usize {
        MAX_AGENTS - self.app.slots.available_permits()
    }

    pub async fn shutdown(self) {
        self.stop.cancel();
        let mut server = self.server;
        if tokio::time::timeout(CLOSE_GRACE, &mut server)
            .await
            .is_err()
        {
            server.abort();
        }
    }
}

pub async fn start(options: EndpointOptions) -> std::io::Result<Endpoint> {
    crate::init_tls();
    let listener = tokio::net::TcpListener::bind(options.bind).await?;
    let addr = listener.local_addr()?;
    let listener = Listener::new(listener, options.tls)?;
    let stop = CancellationToken::new();
    let app = Arc::new(App {
        token: options.token,
        name: options.name,
        agents: options.agents,
        stt: options.stt,
        tts: options.tts,
        shim: options.shim,
        slots: Arc::new(Semaphore::new(MAX_AGENTS)),
        stop: stop.clone(),
    });
    let routes = Swappable::new(router(app.clone()));
    let router = routes.serving();
    let server = tokio::spawn({
        let stop = stop.clone();
        async move {
            axum::serve(listener, router)
                .with_graceful_shutdown(stop.cancelled_owned())
                .await
        }
    });
    Ok(Endpoint {
        addr,
        routes,
        app,
        stop,
        server,
    })
}

fn router(app: Arc<App>) -> Router {
    let mut router = Router::new()
        .route(INFO_PATH, get(info))
        .route(BRIDGE_PATH, get(bridge::bridge))
        .route(LISTEN_PATH, get(listen))
        .route(
            TRANSCRIPTIONS_PATH,
            post(transcribe).layer(DefaultBodyLimit::max(MAX_UPLOAD_BYTES)),
        )
        .route(
            SPEECH_PATH,
            post(speak).layer(DefaultBodyLimit::max(MAX_SPEECH_BYTES)),
        )
        .with_state(app.clone());
    for agent in &app.agents.list {
        let (app, id) = (app.clone(), agent.id.clone());
        let options = ServerOptions::default()
            .with_path(format!("/agents/{id}/acp"))
            .with_health_endpoint(false);
        let server = AcpHttpServer::new(move || Spawned::new(&app, &id)).with_options(options);
        router = router.merge(server.into_router());
    }
    router.layer(middleware::from_fn_with_state(app, admit))
}

/// The one rule of every route.
async fn admit(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    let headers = request.headers();
    if headers.contains_key(header::ORIGIN) {
        return (StatusCode::FORBIDDEN, "Not for web pages").into_response();
    }
    let text = |name: header::HeaderName| headers.get(name).and_then(|h| h.to_str().ok());
    let token = text(header::AUTHORIZATION)
        .and_then(api_token)
        .or_else(|| text(header::SEC_WEBSOCKET_PROTOCOL).and_then(subprotocol_token));
    if !token_matches(token, &app.token) {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    }
    next.run(request).await
}

async fn info(State(app): State<Arc<App>>) -> Response {
    axum::Json(EndpointInfo {
        name: if app.name.is_empty() {
            discovery::host_name()
        } else {
            app.name.clone()
        },
        version: crate::VERSION.into(),
        protocol_version: PROTOCOL_VERSION,
        agents: app.agents.described(),
        stt: app.stt.as_ref().map(|s| s.described()),
        tts: app.tts.as_ref().map(|s| s.described()),
    })
    .into_response()
}

async fn speak(State(app): State<Arc<App>>, body: Bytes) -> Response {
    voice::speech(app.tts.clone(), body).await
}

async fn listen(
    State(app): State<Arc<App>>,
    upgrade: WebSocketUpgrade,
    request: Request,
) -> Response {
    let language =
        url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
            .find(|(k, _)| k == "language")
            .map(|(_, v)| v.into_owned())
            .filter(|l| !l.is_empty() && l.len() <= 16);
    upgrade
        .max_message_size(MAX_AUDIO_FRAME_BYTES)
        .max_frame_size(MAX_AUDIO_FRAME_BYTES)
        .protocols(["token"])
        .on_upgrade(move |socket| async move {
            let stop = app.stop.clone();
            tokio::select! {
                () = stt::socket(app.stt.clone(), language, socket) => {}
                () = stop.cancelled() => {}
            }
        })
}

async fn transcribe(
    State(app): State<Arc<App>>,
    form: Result<Multipart, MultipartRejection>,
) -> Response {
    let Ok(form) = form else {
        return (
            StatusCode::BAD_REQUEST,
            "Send multipart/form-data with a file",
        )
            .into_response();
    };
    match stt::transcribe_upload(app.stt.clone(), form).await {
        Ok(text) => axum::Json(json!({ "text": text })).into_response(),
        Err((code, message)) => {
            let status = stt::status_of(&code);
            let body = json!({ "error": { "code": code, "message": message } });
            (status, axum::Json(body)).into_response()
        }
    }
}

/// One agent process of `/agents/{id}/acp`, for one connection of an ACP client.
struct Spawned {
    started: Result<Started, TransportError>,
    _slot: Option<OwnedSemaphorePermit>,
}

impl Spawned {
    fn new(app: &App, id: &str) -> Self {
        let slot = app.slots.clone().try_acquire_owned().ok();
        let started = match (&slot, app.agents.get(id)) {
            (Some(_), Some(agent)) => app.agents.start(agent, false),
            (None, _) => Err(TransportError::spawn(
                "too many agents are running here already",
            )),
            (_, None) => Err(TransportError::spawn("there is no such agent here")),
        };
        if let Err(error) = &started {
            tracing::warn!(agent = %id, "an ACP client's agent did not start: {}", error.message);
        }
        Self {
            started,
            _slot: slot,
        }
    }
}

impl ConnectTo<Client> for Spawned {
    async fn connect_to(
        self,
        client: impl ConnectTo<Agent>,
    ) -> Result<(), agent_client_protocol::Error> {
        let started = self.started.map_err(|e| {
            agent_client_protocol::Error::internal_error().data(serde_json::Value::from(e.message))
        })?;
        let transport = started.transport;
        let streams = ByteStreams::new(transport.input.compat_write(), transport.output.compat());
        let result = ConnectTo::<Client>::connect_to(streams, client).await;
        transport.control.close().await;
        result
    }
}
