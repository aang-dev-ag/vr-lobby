//! The VR node's one server: `/v2/page` for the lobby page, `/mcp` for agents, and
//! `/v2/world/op/{op}` and `/v2/asset` for scripts.

use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use axum::Router;
use axum::body::{Body, Bytes, to_bytes};
use axum::extract::multipart::MultipartRejection;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, FromRequestParts, Multipart, Path, Request, State};
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use http_body::{Body as HttpBody, Frame, SizeHint};
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use vr_lobby_bridge_proto::v2_page::{BridgeMessage, PageMessage, capability};
use vr_lobby_bridge_proto::{
    CLOSE_BAD_TOKEN, CLOSE_PROTOCOL, LISTEN_PATH, MCP_PATH, PAGE_PATH, PROTOCOL_VERSION,
    TRANSCRIPTIONS_PATH, VIDEO_SOCKET_PATH,
};

use crate::assets::{self, MAX_ASSET_BYTES};
use crate::config::VideoSourceSection;
use crate::hub::{API_AGENT_ID, Hub, Reach};
use crate::mcp::sessions::Sessions;
use crate::mcp::{CallerGone, McpSession, RemoteCaller, SESSION_HEADER};
use crate::page_link::{OP_TIMEOUT, Outbound, PageError};
use crate::persona::Personas;
use crate::secrets::Secret;
use crate::security::{api_token, bearer, is_loopback_host, subprotocol_token, token_matches};
use crate::stt::{self, SttRouter};
use crate::swap::Swappable;
use crate::tls;
use crate::ui::Panels;
use crate::video::{self, Forwarder, VideoOptions};

/// 256 entities at the world protocol's 16 KiB each, with room to spare.
const MAX_PAGE_FRAME_BYTES: usize = 8 * 1024 * 1024;
/// A rule script of 64 KiB, with every character escaped in the JSON around it.
const MAX_API_BODY_BYTES: usize = 256 * 1024;
/// A frame of audio: half a minute is far more than a live client sends at once.
const MAX_AUDIO_FRAME_BYTES: usize = 1024 * 1024;
/// An uploaded recording, held in memory: over four hours of it.
const MAX_UPLOAD_BYTES: usize = 512 * 1024 * 1024;
/// How long a client has to say hello.
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a client that was told to close has to do so.
const CLOSE_GRACE: Duration = Duration::from_secs(5);

/// The ops of `/v2/world/op/{op}`, by the names used on the wire. `ui_screenshot` is left out: it
/// is for the hosted agent to check its own panel, which is private to the player.
pub const API_OPS: [&str; 13] = [
    "spawn",
    "update",
    "remove",
    "clear",
    "get",
    "set_physics",
    "say",
    "asset_list",
    "play_sound",
    "screenshot",
    "rules_load",
    "rules_unload",
    "rules_list",
];

pub struct NodeOptions {
    pub bind: SocketAddr,
    pub token: Secret,
    /// Page origins that may connect.
    pub origins: Vec<String>,
    /// A client without an `Origin` (Steam Frame) may connect to `/v2/page` with the token.
    pub allow_native_client: bool,
    /// Where speech is written down, when that is configured.
    pub stt: Option<Arc<SttRouter>>,
    /// With it, others than this computer are served over TLS only.
    pub tls: Option<tokio_rustls::TlsAcceptor>,
    /// Video that is forwarded to the page.
    pub video: Option<VideoOptions>,
}

struct App {
    hub: Arc<Hub>,
    token: Secret,
    origins: Vec<String>,
    allow_native_client: bool,
    stt: Option<Arc<SttRouter>>,
    video: Option<Arc<Forwarder>>,
    stop: CancellationToken,
}

/// A running VR node.
pub struct Node {
    pub addr: SocketAddr,
    pub hub: Arc<Hub>,
    sessions: Arc<Sessions>,
    /// `/mcp` alone, as agents on other computers reach it.
    tools: Router,
    routes: Swappable,
    app: Arc<App>,
    stop: CancellationToken,
    server: tokio::task::JoinHandle<std::io::Result<()>>,
}

impl Node {
    /// This node's `/mcp` for the tunnel of an endpoint. Its callers are on another computer, so
    /// they may not name files of this one.
    pub fn tunnelled_tools(&self) -> Router {
        self.tools.clone().layer(axum::Extension(RemoteCaller))
    }

    /// Takes changed pages and speech without closing anything: connections that are open keep
    /// what they started with.
    pub fn reconfigure(
        &mut self,
        origins: Vec<String>,
        allow_native_client: bool,
        stt: Option<Arc<SttRouter>>,
        video: Vec<VideoSourceSection>,
    ) {
        if let Some(forwarder) = &self.app.video
            && forwarder.list().len() + video.len() > 0
        {
            forwarder.reconfigure(video);
        }
        self.app = Arc::new(App {
            hub: self.hub.clone(),
            token: self.app.token.clone(),
            origins,
            allow_native_client,
            stt,
            video: self.app.video.clone(),
            stop: self.stop.clone(),
        });
        self.routes
            .set(router(self.app.clone(), self.tools.clone()));
    }

    /// The video forwarder, if there is one.
    pub fn video(&self) -> Option<&Arc<Forwarder>> {
        self.app.video.as_ref()
    }

    pub async fn shutdown(self) {
        if let Some(video) = &self.app.video {
            video.shutdown().await;
        }
        self.sessions.close_all().await;
        self.stop.cancel();
        let _ = tokio::time::timeout(CLOSE_GRACE, self.server).await;
    }
}

/// Starts serving. Resolves once it listens.
pub async fn start(hub: Arc<Hub>, options: NodeOptions) -> std::io::Result<Node> {
    crate::init_tls();
    let listener = tokio::net::TcpListener::bind(options.bind).await?;
    let addr = listener.local_addr()?;
    hub.pictures.set_local_port(addr.port());
    let listener = tls::Listener::new(listener, options.tls)?;
    let stop = CancellationToken::new();
    let sessions = Arc::new(Sessions::new(hub.clone()));
    let app = Arc::new(App {
        hub: hub.clone(),
        token: options.token,
        origins: options.origins,
        allow_native_client: options.allow_native_client,
        stt: options.stt,
        video: options.video.map(|options| Forwarder::new(&hub, options)),
        stop: stop.clone(),
    });
    let tools = mcp_routes(&app, sessions.clone());
    let routes = Swappable::new(router(app.clone(), tools.clone()));
    let router = routes.serving();
    tokio::spawn(crate::hub::recount(hub.clone(), stop.clone()));
    tokio::spawn(crate::ext::pack::fetch::run(hub.clone(), stop.clone()));
    let server = tokio::spawn({
        let stop = stop.clone();
        async move {
            axum::serve(listener, router)
                .with_graceful_shutdown(stop.cancelled_owned())
                .await
        }
    });
    Ok(Node {
        addr,
        hub,
        sessions,
        tools,
        routes,
        app,
        stop,
        server,
    })
}

/// `/mcp`, for programs.
fn mcp_routes(app: &Arc<App>, sessions: Arc<Sessions>) -> Router {
    let hub = app.hub.clone();
    let config = StreamableHttpServerConfig::default()
        .with_cancellation_token(app.stop.child_token())
        // An asset as base64 in a tool call, with room for the JSON around it.
        .with_max_request_body_bytes(2 * MAX_ASSET_BYTES);
    let mcp = StreamableHttpService::new(
        move || Ok(McpSession::new(hub.clone(), Reach::Http)),
        sessions,
        config,
    );
    let mcp_router = Router::new()
        .route_service(MCP_PATH, mcp)
        .layer(middleware::from_fn_with_state(app.clone(), track));
    let pictures_router = Router::new()
        .route(
            &format!("{}/{{id}}", crate::pictures::PICTURES_PATH),
            get(picture),
        )
        .with_state(app.clone());
    mcp_router
        .merge(pictures_router)
        .layer(middleware::from_fn(programs_only))
}

fn router(app: Arc<App>, tools: Router) -> Router {
    let programs = tools.merge(
        Router::new()
            .route("/v2/video", get(video_list))
            .route("/v2/video/{id}/{action}", post(video_action))
            .route("/v2/world/op/{op}", post(world_op))
            .route("/v2/asset", post(asset))
            .with_state(app.clone())
            .layer(middleware::from_fn(programs_only)),
    );
    let speech = Router::new()
        .route(LISTEN_PATH, get(listen))
        .route(
            TRANSCRIPTIONS_PATH,
            post(transcribe).layer(DefaultBodyLimit::max(MAX_UPLOAD_BYTES)),
        )
        .with_state(app.clone());
    Router::new()
        .route(PAGE_PATH, get(page))
        .route(VIDEO_SOCKET_PATH, get(video_socket))
        .route("/{*rest}", any(async || StatusCode::NOT_FOUND))
        .with_state(app.clone())
        .merge(programs)
        .merge(speech)
}

fn loopback(headers: &HeaderMap) -> bool {
    headers
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .is_some_and(is_loopback_host)
}

fn refuse(status: StatusCode, message: &str) -> Response {
    let body = json!({
        "jsonrpc": "2.0",
        "error": { "code": -32000, "message": message },
        "id": null,
    });
    (status, axum::Json(body)).into_response()
}

/// Agents and scripts are programs on this computer. They send no `Origin`; a browser always does
/// on a POST, and no web page has business here, the lobby's included.
async fn programs_only(request: Request, next: Next) -> Response {
    if !loopback(request.headers()) {
        return refuse(StatusCode::FORBIDDEN, "Host not allowed");
    }
    if request.headers().contains_key(header::ORIGIN) {
        return refuse(StatusCode::FORBIDDEN, "Not for web pages");
    }
    next.run(request).await
}

/// Ends the bookkeeping of one `/mcp` request when its response is done or dropped.
struct Tracked {
    body: Body,
    done: bool,
    gone: CancellationToken,
    session: Option<String>,
    /// The request is the stream the session listens on.
    stream: bool,
    hub: Arc<Hub>,
}

impl HttpBody for Tracked {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, axum::Error>>> {
        let polled = Pin::new(&mut self.body).poll_frame(context);
        if matches!(polled, Poll::Ready(None)) {
            self.done = true;
        }
        polled
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

impl Drop for Tracked {
    fn drop(&mut self) {
        // Dropped before its end: the client hung up.
        if !self.done && !self.body.is_end_stream() {
            self.gone.cancel();
        }
        if let Some(session) = &self.session {
            if self.stream {
                self.hub.session_stream(session, -1);
            }
            self.hub.session_activity(session, -1);
        }
    }
}

async fn track(State(app): State<Arc<App>>, mut request: Request, next: Next) -> Response {
    let session = request
        .headers()
        .get(SESSION_HEADER)
        .and_then(|h| h.to_str().ok())
        .map(str::to_owned);
    let gone = CancellationToken::new();
    request.extensions_mut().insert(CallerGone(gone.clone()));
    let stream = request.method() == axum::http::Method::GET;
    if let Some(session) = &session {
        app.hub.session_activity(session, 1);
        if stream {
            app.hub.session_stream(session, 1);
        }
        app.hub.announce(false);
    }
    // Made before the call, so that a client that hangs up during it is seen too.
    let mut tracked = Tracked {
        body: Body::empty(),
        done: false,
        gone,
        session,
        stream,
        hub: app.hub.clone(),
    };
    let unanswered = tracked.gone.clone().drop_guard();
    let response = next.run(request).await;
    unanswered.disarm();
    response.map(|body| {
        tracked.body = body;
        Body::new(tracked)
    })
}

// --- /v2/world and /v2/asset ---

fn status_of(code: &str) -> StatusCode {
    match code {
        "invalid" | "limit" => StatusCode::BAD_REQUEST,
        "unauthorized" => StatusCode::UNAUTHORIZED,
        "not_found" | "unknown_op" => StatusCode::NOT_FOUND,
        "exists" => StatusCode::CONFLICT,
        "no_page" | "unavailable" | "page_gone" => StatusCode::SERVICE_UNAVAILABLE,
        "timeout" => StatusCode::GATEWAY_TIMEOUT,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

fn answer(outcome: Result<Value, PageError>) -> Response {
    let (status, body) = match outcome {
        Ok(result) => (StatusCode::OK, json!({ "ok": true, "result": result })),
        Err(e) => (
            status_of(&e.code),
            json!({ "ok": false, "error": { "code": e.code, "message": e.message } }),
        ),
    };
    (
        status,
        [(header::CACHE_CONTROL, "no-store")],
        axum::Json(body),
    )
        .into_response()
}

fn authorised(app: &App, headers: &HeaderMap) -> Result<(), PageError> {
    let given = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(bearer);
    if token_matches(given, &app.token) {
        Ok(())
    } else {
        Err(PageError::new(
            "unauthorized",
            "Send the pairing token as \"Authorization: Bearer <token>\".",
        ))
    }
}

async fn picture(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let token = query(&uri, "t").or_else(|| {
        headers
            .get(header::AUTHORIZATION)
            .and_then(|h| h.to_str().ok())
            .and_then(bearer)
            .map(str::to_owned)
    });
    match app.hub.pictures.fetch(&id, token.as_deref()) {
        Some((mime, bytes)) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, mime),
                (header::CACHE_CONTROL, "no-store".to_owned()),
            ],
            bytes,
        )
            .into_response(),
        None => (
            StatusCode::NOT_FOUND,
            [(header::CACHE_CONTROL, "no-store")],
            "picture not found",
        )
            .into_response(),
    }
}

async fn world_op(
    State(app): State<Arc<App>>,
    Path(op): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let outcome = async {
        authorised(&app, &headers)?;
        if !API_OPS.contains(&op.as_str()) {
            return Err(PageError::new(
                "unknown_op",
                format!("No such operation: {op}"),
            ));
        }
        let body = to_bytes(body, MAX_API_BODY_BYTES)
            .await
            .map_err(|_| PageError::invalid("Request body is too large."))?;
        let args: Value = if body.is_empty() {
            json!({})
        } else {
            serde_json::from_slice(&body)
                .map_err(|_| PageError::invalid("Request body is not JSON."))?
        };
        if !args.is_object() {
            return Err(PageError::invalid("Request body is not a JSON object."));
        }
        if !app.hub.page.connected() {
            return Err(PageError::no_page());
        }
        if op == "say" {
            app.hub.api_seen();
            let text = args["text"].as_str().unwrap_or_default();
            app.hub.say(API_AGENT_ID, text, None).await
        } else {
            app.hub.page.request(&op, args, OP_TIMEOUT).await
        }
    }
    .await;
    answer(outcome)
}

/// The body is the file itself, with its type in `Content-Type`. Types that say nothing (what curl
/// sends by itself) are left to the page to find out.
async fn asset(State(app): State<Arc<App>>, headers: HeaderMap, body: Body) -> Response {
    let outcome = async {
        authorised(&app, &headers)?;
        let declared = headers
            .get(header::CONTENT_TYPE)
            .and_then(|h| h.to_str().ok())
            .and_then(|h| h.split(';').next())
            .map(|h| h.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let vague = [
            "",
            "application/octet-stream",
            "application/x-www-form-urlencoded",
        ]
        .contains(&declared.as_str());
        if !vague && !assets::is_asset_type(&declared) {
            let all: Vec<&str> = assets::ASSET_TYPES.iter().map(|(m, _)| *m).collect();
            return Err(PageError::invalid(format!(
                "Content-Type \"{declared}\" is not supported; use {}, and send the file itself as the body",
                all.join(", ")
            )));
        }
        let bytes = to_bytes(body, MAX_ASSET_BYTES).await.map_err(|_| {
            PageError::new(
                "limit",
                format!("the asset is over {MAX_ASSET_BYTES} bytes (4 MiB)"),
            )
        })?;
        if bytes.is_empty() {
            return Err(PageError::invalid(
                "the request has no body; send the file itself (curl: --data-binary @file)",
            ));
        }
        if !app.hub.page.connected() {
            return Err(PageError::no_page());
        }
        let mime = (!vague).then_some(declared.as_str());
        assets::put(&app.hub.page, mime, assets::encode(&bytes)).await
    }
    .await;
    answer(outcome)
}

// --- /v2/page and /v1 ---

/// Who may open a WebSocket: a lobby page of the list, or with `allow_native_client` a program
/// without an `Origin` that has the token. Gives whether the token was right; a page with a wrong
/// one is still let through the handshake, to be told so.
fn admit(app: &App, headers: &HeaderMap, uri: &Uri, path: &str) -> Result<bool, Response> {
    let origin = headers
        .get(header::ORIGIN)
        .map(|o| o.to_str().unwrap_or(""));
    match origin {
        Some(origin) if app.origins.iter().any(|o| o == origin) => {
            if !loopback(headers) {
                return Err(refuse(StatusCode::FORBIDDEN, "Host not allowed"));
            }
        }
        None if app.allow_native_client => {}
        _ => {
            // Debug form: the header is whatever the caller sent, and this goes to a terminal.
            tracing::warn!(
                origin = ?origin.unwrap_or("no origin"),
                path,
                "refused a page; if that is your lobby, add its address to node.origins"
            );
            return Err(refuse(StatusCode::FORBIDDEN, "Origin not allowed"));
        }
    }
    let header = |name| headers.get(name).and_then(|h| h.to_str().ok());
    let in_header = header(header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(subprotocol_token)
        .or_else(|| header(header::AUTHORIZATION).and_then(api_token));
    let in_query = query(uri, "token");
    let authorised = token_matches(in_header.or(in_query.as_deref()), &app.token);
    // A native client may come from another computer: it is told nothing without the token.
    if origin.is_none() && !authorised {
        return Err(refuse(StatusCode::UNAUTHORIZED, "Unauthorized"));
    }
    Ok(authorised)
}

fn query(uri: &Uri, name: &str) -> Option<String> {
    url::form_urlencoded::parse(uri.query()?.as_bytes())
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.into_owned())
}

async fn upgrade(request: Request) -> Result<WebSocketUpgrade, Response> {
    let (mut parts, _) = request.into_parts();
    WebSocketUpgrade::from_request_parts(&mut parts, &())
        .await
        .map_err(IntoResponse::into_response)
}

async fn refuse_token(socket: WebSocket) {
    // Finished only to say why: a page is told nothing about a refused handshake.
    tracing::warn!("refused a page with a wrong pairing token");
    close(socket, CLOSE_BAD_TOKEN, "wrong pairing token").await;
}

async fn page(State(app): State<Arc<App>>, request: Request) -> Response {
    let authorised = match admit(&app, request.headers(), request.uri(), PAGE_PATH) {
        Ok(authorised) => authorised,
        Err(refusal) => return refusal,
    };
    let upgrade = match upgrade(request).await {
        Ok(upgrade) => upgrade,
        Err(rejection) => return rejection,
    };
    upgrade
        .max_message_size(MAX_PAGE_FRAME_BYTES)
        .max_frame_size(MAX_PAGE_FRAME_BYTES)
        .protocols(["token"])
        .on_upgrade(move |socket| async move {
            if authorised {
                serve_page(app, socket).await;
            } else {
                refuse_token(socket).await;
            }
        })
}

/// Deepgram's streaming protocol. The sound has to be what the bridge takes.
async fn listen(State(app): State<Arc<App>>, request: Request) -> Response {
    let uri = request.uri();
    let authorised = match admit(&app, request.headers(), uri, LISTEN_PATH) {
        Ok(authorised) => authorised,
        Err(refusal) => return refusal,
    };
    let wanted = [
        ("encoding", "linear16"),
        ("sample_rate", "16000"),
        ("channels", "1"),
    ];
    for (name, value) in wanted {
        if query(uri, name).is_some_and(|given| given != value) {
            return refuse(StatusCode::BAD_REQUEST, "Send 16 kHz mono linear16");
        }
    }
    let language = query(uri, "language").filter(|l| !l.is_empty() && l.len() <= 16);
    let upgrade = match upgrade(request).await {
        Ok(upgrade) => upgrade,
        Err(rejection) => return rejection,
    };
    upgrade
        .max_message_size(MAX_AUDIO_FRAME_BYTES)
        .max_frame_size(MAX_AUDIO_FRAME_BYTES)
        .protocols(["token"])
        .on_upgrade(move |socket| async move {
            if authorised {
                let stop = app.stop.clone();
                tokio::select! {
                    () = stt::socket(app.stt.clone(), language, socket) => {}
                    () = stop.cancelled() => {}
                }
            } else {
                refuse_token(socket).await;
            }
        })
}

/// The pictures of one source, for a page that decodes them itself. Admitted as `/v1/listen` is.
async fn video_socket(State(app): State<Arc<App>>, request: Request) -> Response {
    let uri = request.uri();
    let authorised = match admit(&app, request.headers(), uri, VIDEO_SOCKET_PATH) {
        Ok(authorised) => authorised,
        Err(refusal) => return refusal,
    };
    let source = query(uri, "source").unwrap_or_default();
    let Some(video) = app.video.clone() else {
        return refuse(StatusCode::NOT_FOUND, "This bridge forwards no video");
    };
    let upgrade = match upgrade(request).await {
        Ok(upgrade) => upgrade,
        Err(rejection) => return rejection,
    };
    upgrade
        .max_message_size(1024)
        .protocols(["token"])
        .on_upgrade(move |socket| async move {
            if authorised {
                let stop = app.stop.clone();
                tokio::select! {
                    () = video::socket::serve(video, source, socket) => {}
                    () = stop.cancelled() => {}
                }
            } else {
                refuse_token(socket).await;
            }
        })
}

/// The video sources and their states, for `vr-lobby-bridge video`.
async fn video_list(State(app): State<Arc<App>>) -> Response {
    axum::Json(app.video.as_ref().map(|v| v.list()).unwrap_or_default()).into_response()
}

async fn video_action(
    State(app): State<Arc<App>>,
    Path((id, action)): Path<(String, String)>,
) -> Response {
    let Some(video) = &app.video else {
        return refuse(StatusCode::NOT_FOUND, "This bridge forwards no video");
    };
    let done = match action.as_str() {
        "start" => video.start(&id),
        "stop" => video.stop(&id),
        _ => return refuse(StatusCode::NOT_FOUND, "start or stop"),
    };
    match done {
        Ok(()) => axum::Json(video.list()).into_response(),
        Err(error) => refuse(StatusCode::BAD_REQUEST, &error.to_string()),
    }
}

async fn transcribe(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    form: Result<Multipart, MultipartRejection>,
) -> Response {
    // The same rule as for a WebSocket, with the token in a header.
    let origin = headers
        .get(header::ORIGIN)
        .map(|o| o.to_str().unwrap_or(""));
    let allowed = match origin {
        Some(origin) => app.origins.iter().any(|o| o == origin) && loopback(&headers),
        None => app.allow_native_client || loopback(&headers),
    };
    if !allowed {
        return refuse(StatusCode::FORBIDDEN, "Not allowed");
    }
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(api_token);
    if !token_matches(token, &app.token) {
        return refuse(StatusCode::UNAUTHORIZED, "Unauthorized");
    }
    let Ok(form) = form else {
        return refuse(
            StatusCode::BAD_REQUEST,
            "Send multipart/form-data with a file",
        );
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

async fn close(mut socket: WebSocket, code: u16, reason: &'static str) {
    let frame = CloseFrame {
        code,
        reason: reason.into(),
    };
    if socket.send(Message::Close(Some(frame))).await.is_ok() {
        // The closing handshake, so that the code arrives.
        let _ = tokio::time::timeout(CLOSE_GRACE, async {
            while let Some(Ok(_)) = socket.recv().await {}
        })
        .await;
    }
}

async fn send(socket: &mut WebSocket, message: &BridgeMessage) -> bool {
    match serde_json::to_string(message) {
        Ok(text) => socket.send(Message::Text(text.into())).await.is_ok(),
        Err(_) => false,
    }
}

/// The first frame: `sys.hello` with a protocol this bridge speaks.
/// Gives what the client can do.
async fn hello(socket: &mut WebSocket) -> Option<Vec<String>> {
    let first = tokio::time::timeout(HELLO_TIMEOUT, socket.recv()).await;
    let Ok(Some(Ok(Message::Text(text)))) = first else {
        return None;
    };
    match serde_json::from_str::<PageMessage>(&text) {
        Ok(PageMessage::Hello {
            protocol_version,
            capabilities,
            ..
        }) if protocol_version == PROTOCOL_VERSION => Some(capabilities),
        _ => None,
    }
}

async fn serve_page(app: Arc<App>, mut socket: WebSocket) {
    let Some(client) = hello(&mut socket).await else {
        close(socket, CLOSE_PROTOCOL, "expected sys.hello of protocol 2").await;
        return;
    };
    let hub = &app.hub;
    let video = app.video.as_ref().is_some_and(|v| !v.list().is_empty());
    let welcome = BridgeMessage::Welcome {
        protocol_version: PROTOCOL_VERSION,
        server_version: crate::VERSION.into(),
        capabilities: [
            Some(capability::MCP_UI_TOOLS),
            Some(capability::REQUEST_PICTURE),
            Some(capability::REQUEST_PICTURES),
            Some(capability::PERSONAS),
            Some(capability::SETTINGS),
            Some(capability::LINKS),
            Some(capability::CONVO_CONTROL),
            Some(capability::SCRIPT_APPROVAL),
            Some(capability::AGENT_TASKS),
            Some(capability::PUPPET_VOICES),
            app.stt.is_some().then_some(capability::STREAMING_STT),
            hub.control().is_some().then_some(capability::HOSTED_AGENT),
            video.then_some(capability::VIDEO_WEBRTC),
            video.then_some(capability::VIDEO_WEBCODECS),
        ]
        .into_iter()
        .flatten()
        .map(str::to_owned)
        .collect(),
    };
    if !send(&mut socket, &welcome).await {
        return;
    }
    let (serial, mut outbound) = hub.page.attach();
    tracing::info!("lobby page connected");
    if client.iter().any(|c| c == capability::PERSONAS) {
        hub.page.set_takes_personas(serial);
    }
    if client.iter().any(|c| c == capability::SCRIPT_APPROVAL) {
        hub.page.set_asks_scripts(serial);
    }
    if client.iter().any(|c| c == capability::PUPPET_VOICES) {
        hub.page.set_takes_voices(serial);
    }
    hub.announce(true);
    hub.page.notify(&BridgeMessage::ChatHistory {
        messages: hub.chat_history(),
    });
    // A hosted agent shows its panel itself, after saying what and who it is.
    match hub.control() {
        Some(control) => control.greet(),
        None => Panels::bring(hub, hub.panels.front()),
    }
    hub.personas.tell(hub);
    hub.script_asks.page_came(hub);
    crate::voice::tell(hub);
    // Only a word to the task that fetches: the page does not wait for the site.
    hub.pack.nudge();
    if let Some(video) = &app.video {
        video.page_gone();
        video.greet();
    }

    loop {
        tokio::select! {
            () = app.stop.cancelled() => break,
            next = outbound.recv() => match next {
                Some(Outbound::Frame(text)) => {
                    if socket.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                Some(Outbound::Close(code, reason)) => {
                    close(socket, code, reason).await;
                    hub.page.detach(serial);
                    hub.personas.page_gone();
                    hub.script_asks.page_gone(serial);
                    if let Some(control) = hub.control() {
                        control.page_gone();
                    }
                    return;
                }
                // Dropped by the page link: it fell too far behind.
                None => break,
            },
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    if hub.page.is_current(serial) {
                        dispatch(&app, serial, &text);
                    }
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
        }
    }
    if hub.page.detach(serial) {
        tracing::info!("lobby page disconnected");
        hub.personas.page_gone();
        if let Some(video) = &app.video {
            video.page_gone();
        }
    }
    hub.script_asks.page_gone(serial);
    if let Some(control) = hub.control() {
        control.page_gone();
    }
}

fn unusable(hub: &Hub, code: &str, message: impl Into<String>) {
    hub.page.notify(&BridgeMessage::Error {
        code: code.into(),
        message: message.into(),
    });
}

/// One frame of the page. What takes long runs beside the reading, which must go on for its
/// answers to arrive.
fn dispatch(app: &App, serial: u64, text: &str) {
    let hub = &app.hub;
    let message: PageMessage = match serde_json::from_str(text) {
        Ok(message) => message,
        Err(error) => return unusable(hub, "invalid", format!("unusable frame: {error}")),
    };
    match message {
        PageMessage::Hello { .. } => {}
        PageMessage::Result {
            id,
            ok,
            result,
            error,
        } => hub.page.resolve(id, ok, result, error),
        PageMessage::Request { request } => hub.player_request(request),
        frame @ (PageMessage::PersonaPeople { .. }
        | PageMessage::PersonaAsk { .. }
        | PageMessage::PersonaAnswer { .. }
        | PageMessage::PersonaRevoke { .. }
        | PageMessage::PersonaStart { .. }
        | PageMessage::PersonaStop { .. }
        | PageMessage::PersonaSay { .. }
        | PageMessage::PersonaLend { .. }
        | PageMessage::PersonaBorrowed { .. }) => Personas::frame(hub, frame),
        // The owner's word on a script, from the page this connection is: the one caller of
        // `Asks::answer`.
        PageMessage::ScriptAnswer { answer } => {
            hub.script_asks.answer(hub, serial, &answer);
        }
        PageMessage::Wake { wake } => hub.wake(wake),
        PageMessage::SettingsGet => hub.settings.show(&hub.page, None),
        PageMessage::SettingsSet { key, value } => hub.settings.set(&hub.page, &key, &value),
        PageMessage::Reload => hub.settings.reload(),
        PageMessage::VoiceGet => crate::voice::answer(hub, None),
        PageMessage::VoiceSet { puppet, voice } => {
            crate::voice::set(hub, &puppet, voice.as_deref());
        }
        PageMessage::VoiceSample { id, voice } => crate::voice::sample(hub, serial, id, voice),
        PageMessage::LinkFetch {
            id,
            url,
            allow_local,
        } => {
            let hub = hub.clone();
            tokio::spawn(async move {
                let result = crate::link::fetch(&hub, id, url, allow_local).await;
                hub.page.notify(&result);
            });
        }
        PageMessage::LinkOpen { url } => {
            if let Err(error) = crate::link::open_in_browser(&url) {
                unusable(hub, "invalid", error);
            }
        }
        PageMessage::WorldNotice { change } => hub.world_notice(change),
        PageMessage::UiInput {
            revision,
            widget,
            node,
            value,
        } => {
            if let Some(panel) = hub.panels.front() {
                tokio::spawn(async move {
                    if let Err(why) = panel.input(revision, &widget, &node, value).await {
                        tracing::debug!(%why, "a press on the panel was refused");
                    }
                });
            }
        }
        PageMessage::ChangeAction { action } => {
            if let Some(panel) = hub.panels.front()
                && let Err(why) = panel.change_action(action)
            {
                tracing::info!(%why, "the agent's change");
                for frame in panel.snapshot() {
                    hub.page.notify(&frame);
                }
            }
        }
        message @ (PageMessage::VideoStart { .. }
        | PageMessage::VideoStop { .. }
        | PageMessage::VideoAnswer { .. }
        | PageMessage::VideoKeyframe { .. }
        | PageMessage::VideoPointer { .. }
        | PageMessage::VideoKeyboard { .. }) => {
            let Some(video) = app.video.clone() else {
                return unusable(hub, "unavailable", "this bridge forwards no video");
            };
            let done = match message {
                PageMessage::VideoStart { source_id } => {
                    // Making the offer waits for a socket: beside the reading.
                    let hub = hub.clone();
                    tokio::spawn(async move {
                        if let Err(error) = video.page_start(&source_id).await {
                            unusable(&hub, "video", error.to_string());
                        }
                    });
                    Ok(())
                }
                PageMessage::VideoStop { source_id } => video.page_stop(&source_id),
                PageMessage::VideoAnswer { source_id, sdp } => video.page_answer(&source_id, sdp),
                PageMessage::VideoKeyframe { source_id } => video.keyframe(&source_id),
                PageMessage::VideoPointer {
                    source_id,
                    action,
                    u,
                    v,
                    button,
                    dy,
                } => video.page_pointer(&source_id, action, (u, v), button, dy),
                PageMessage::VideoKeyboard {
                    source_id,
                    action,
                    text,
                    count,
                } => video.page_keyboard(&source_id, action, text, count),
                _ => Ok(()),
            };
            if let Err(error) = done {
                unusable(hub, "video", error.to_string());
            }
        }
        frame => match hub.control() {
            Some(control) => control.frame(frame),
            None => unusable(hub, "unavailable", "this bridge hosts no agent for that"),
        },
    }
}
