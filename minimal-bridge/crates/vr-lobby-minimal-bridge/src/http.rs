//! The server: `/minimal/v1`, `/minimal/v1/stream/{id}`, `/minimal/v1/video/{id}` and `/mcp`.
//! It only lets in, and hands on to the features.

mod session;

use std::future::Future;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Context;
use axum::Router;
use axum::extract::ws::{WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::serve::ListenerExt;
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;
use vr_lobby_minimal_bridge_proto::{
    CLOSE_BAD_TOKEN, MCP_PATH, Manifest, STREAM_PATH_PREFIX, VIDEO_WS_PATH_PREFIX, WS_PATH,
};

use crate::config::build_manifest;
use crate::contracts::{BridgeState, FeatureSeam, Secret};
use crate::endpoints::EndpointsFeature;
use crate::exec::ExecFeature;
use crate::mcp::McpFeature;
use crate::optional::OptionalFeature;
use crate::security::{Admission, TOKEN_PROTOCOL, admit};
use crate::tls::TlsListener;
use crate::video::VideoFeature;

pub use session::MAX_FRAME_BYTES;

/// What the page's frames go to, and the routes of `/mcp`.
pub struct Features {
    pub exec: Arc<dyn FeatureSeam>,
    pub mcp: Arc<dyn FeatureSeam>,
    pub mcp_router: Router,
    pub endpoints: Arc<dyn FeatureSeam>,
    pub optional: Arc<dyn FeatureSeam>,
    pub video: Arc<dyn FeatureSeam>,
}

impl Features {
    pub fn new(state: &BridgeState) -> Self {
        let mcp = Arc::new(McpFeature::new(state.clone()));
        Self {
            exec: Arc::new(ExecFeature::new(state.clone())),
            mcp_router: mcp.router(),
            mcp,
            endpoints: Arc::new(EndpointsFeature::new(state.clone())),
            optional: Arc::new(OptionalFeature::new(state.clone())),
            video: Arc::new(VideoFeature::new(state.clone())),
        }
    }
}

struct App {
    state: BridgeState,
    token: Secret,
    /// The address the server listens on.
    local: SocketAddr,
    session: session::Sessions,
}

impl App {
    /// Checks the request, and upgrades it to `serve` or to the close that says why not.
    fn upgrade<F, Fut>(&self, headers: &HeaderMap, ws: WebSocketUpgrade, serve: F) -> Response
    where
        F: FnOnce(WebSocket) -> Fut + Send + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let server = &self.state.config.server;
        let ws = ws.protocols([TOKEN_PROTOCOL]);
        match admit(server, self.local, &self.token, headers) {
            Admission::Accept => ws.on_upgrade(serve),
            Admission::BadToken => ws.on_upgrade(|socket| {
                session::close(socket, CLOSE_BAD_TOKEN, "the pairing token is wrong")
            }),
            Admission::Refuse(status) => status.into_response(),
        }
    }

    fn admitted(&self, headers: &HeaderMap) -> bool {
        let server = &self.state.config.server;
        admit(server, self.local, &self.token, headers) == Admission::Accept
    }
}

async fn page(State(app): State<Arc<App>>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    let ws = ws
        .max_message_size(MAX_FRAME_BYTES)
        .max_frame_size(MAX_FRAME_BYTES);
    let session = app.clone();
    app.upgrade(&headers, ws, |socket| session::run(session, socket))
}

async fn stream(
    State(app): State<Arc<App>>,
    Path(stream_id): Path<String>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    // A ticket is used up only by who may have it.
    let target = if app.admitted(&headers) {
        match app.state.streams.take(&stream_id) {
            Some(target) => Some(target),
            None => return StatusCode::NOT_FOUND.into_response(),
        }
    } else {
        None
    };
    app.upgrade(&headers, ws, |socket| async move {
        if let Some(target) = target {
            target.run(socket).await;
        }
    })
}

async fn video(
    State(app): State<Arc<App>>,
    Path(source_id): Path<String>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let handler = app.state.video_sockets.lookup(&source_id);
    if handler.is_none() && app.admitted(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    app.upgrade(&headers, ws, |socket| async move {
        if let Some(handler) = handler {
            handler.accept(socket).await;
        }
    })
}

/// The routes of a server that listens on `local`.
pub fn router(
    state: BridgeState,
    features: Features,
    token: Secret,
    local: SocketAddr,
    mcp_stdio: PathBuf,
) -> Router {
    let manifest = build_manifest(&state.config, &local, &mcp_stdio);
    assemble(state, features, token, local, manifest)
}

fn assemble(
    state: BridgeState,
    features: Features,
    token: Secret,
    local: SocketAddr,
    manifest: Manifest,
) -> Router {
    let mcp_enabled = state.config.features.mcp_ingress.enabled;
    let mcp_router = features.mcp_router.clone();
    let app = Arc::new(App {
        session: session::Sessions::new(features, manifest),
        state,
        token,
        local,
    });
    let routes = Router::new()
        .route(WS_PATH, any(page))
        .route(&format!("{STREAM_PATH_PREFIX}{{stream_id}}"), any(stream))
        .route(&format!("{VIDEO_WS_PATH_PREFIX}{{source_id}}"), any(video))
        .with_state(app);
    if mcp_enabled {
        routes.merge(mcp_router)
    } else {
        routes
    }
}

/// Serves until the listener fails. Handlers can ask for `ConnectInfo<SocketAddr>`.
pub async fn serve_on(
    listener: TcpListener,
    router: Router,
    tls: Option<TlsAcceptor>,
) -> anyhow::Result<()> {
    let service = router.into_make_service_with_connect_info::<SocketAddr>();
    match tls {
        None => axum::serve(listener, service).await?,
        Some(acceptor) => {
            // `tap_io` is what lets `ConnectInfo` know a listener of ours.
            let listener = TlsListener::new(listener, acceptor)?.tap_io(|_| {});
            axum::serve(listener, service).await?;
        }
    }
    Ok(())
}

/// The bridge with all its features on `listener`, until that fails.
///
/// Local agents and `mcp-stdio` speak plain HTTP to this computer. Where the listener cannot be
/// reached so (TLS, or an address of the network), `/mcp` gets a loopback listener of its own,
/// and that is the one the page is told of.
pub async fn run_on(
    listener: TcpListener,
    state: BridgeState,
    token: Secret,
    tls: Option<TlsAcceptor>,
    mcp_stdio: PathBuf,
) -> anyhow::Result<()> {
    let local = listener.local_addr()?;
    let features = Features::new(&state);
    let mut manifest = build_manifest(&state.config, &local, &mcp_stdio);
    let mut plain = None;
    if let Some(ingress) = &mut manifest.mcp_ingress
        && (tls.is_some() || !local.ip().is_loopback())
    {
        let loopback = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        ingress.url = format!("http://{}{MCP_PATH}", loopback.local_addr()?);
        plain = Some((loopback, features.mcp_router.clone()));
    }
    tracing::info!(%local, tls = tls.is_some(), "listening");
    let router = assemble(state, features, token, local, manifest);
    let plain = async {
        match plain {
            Some((loopback, mcp)) => serve_on(loopback, mcp, None).await,
            None => std::future::pending().await,
        }
    };
    tokio::select! {
        result = serve_on(listener, router, tls) => result,
        result = plain => result,
    }
}

async fn stop_requested() -> anyhow::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminate = signal(SignalKind::terminate())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result?,
            _ = terminate.recv() => {}
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await?;
    Ok(())
}

/// Resolves when standard input ends. A thread of its own: a read of the console cannot be
/// cancelled, and the runtime would wait for it.
async fn stdin_ended() {
    let (ended, wait) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
        let _ = ended.send(());
    });
    let _ = wait.await;
}

/// Runs the bridge until it is told to stop.
pub fn serve(state: BridgeState, token: Secret, exit_with_stdin: bool) -> anyhow::Result<()> {
    let tls = crate::tls::acceptor(&state.config.server)?;
    let mcp_stdio = crate::paths::strip_verbatim(std::env::current_exe()?);
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        let bind = state.config.server.bind;
        let listener = TcpListener::bind(bind)
            .await
            .with_context(|| format!("listening on {bind}"))?;
        tokio::select! {
            result = run_on(listener, state, token, tls, mcp_stdio) => result,
            result = stop_requested() => result,
            () = stdin_ended(), if exit_with_stdin => Ok(()),
        }
    })
}
