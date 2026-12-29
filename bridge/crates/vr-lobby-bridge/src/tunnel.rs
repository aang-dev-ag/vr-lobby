//! What `/bridge` carries, on both of its ends: one WebSocket as a byte stream, and the streams
//! yamux puts into it. The first stream, opened by the VR node, is ACP, one message a line. Every
//! stream the endpoint opens after it is one connection of the agent to the node's `/mcp`.
//!
//! An endpoint that ends the tunnel says why in the close frame.

use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::time::Duration;

use futures_util::{Sink, SinkExt, Stream, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio::sync::{mpsc, oneshot};
use tokio_util::compat::TokioAsyncReadCompatExt;
use tokio_util::sync::CancellationToken;
use tokio_util::task::AbortOnDropHandle;

use crate::text::clip;

/// The response header of the upgrade that carries [`PeerInfo`], base64url.
pub const PEER_HEADER: &str = "x-vr-lobby-agent";
/// The longest reason a close frame can carry.
const MAX_REASON: usize = 120;
const PING_EVERY: Duration = Duration::from_secs(15);
/// Without a frame for this long the other side is gone.
const SILENCE: Duration = Duration::from_secs(45);
/// Streams open at one time: the agent's MCP connections.
const MAX_STREAMS: usize = 64;
const CHUNK: usize = 16 * 1024;

/// What an endpoint tells the node about the agent it just started.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PeerInfo {
    /// The workspace on the endpoint: the session's working directory.
    pub cwd: String,
    /// Where the agent reaches the node's `/mcp`, without a query.
    pub mcp_url: String,
    /// The bridge program on the endpoint, for an agent that only takes MCP servers on stdin and
    /// stdout.
    pub shim: String,
    #[serde(default)]
    pub ask_mode: Option<String>,
    #[serde(default)]
    pub auto_modes: Vec<String>,
    /// MCP servers of the endpoint's own, which are added to the session's.
    #[serde(default)]
    pub extra_mcp: Vec<serde_json::Value>,
}

/// A WebSocket message of either library.
pub trait Frame: Sized + Send + 'static {
    fn data(bytes: Vec<u8>) -> Self;
    fn ping() -> Self;
    fn close(reason: &str) -> Self;
    fn read(self) -> Got;
}

pub enum Got {
    Data(Vec<u8>),
    Close(String),
    Other,
}

impl Frame for axum::extract::ws::Message {
    fn data(bytes: Vec<u8>) -> Self {
        Self::Binary(bytes.into())
    }
    fn ping() -> Self {
        Self::Ping(Vec::new().into())
    }
    fn close(reason: &str) -> Self {
        Self::Close(Some(axum::extract::ws::CloseFrame {
            code: 1000,
            reason: reason.into(),
        }))
    }
    fn read(self) -> Got {
        match self {
            Self::Binary(bytes) => Got::Data(bytes.into()),
            Self::Close(frame) => {
                Got::Close(frame.map(|f| f.reason.to_string()).unwrap_or_default())
            }
            _ => Got::Other,
        }
    }
}

impl Frame for tokio_tungstenite::tungstenite::Message {
    fn data(bytes: Vec<u8>) -> Self {
        Self::Binary(bytes.into())
    }
    fn ping() -> Self {
        Self::Ping(Vec::new().into())
    }
    fn close(reason: &str) -> Self {
        use tokio_tungstenite::tungstenite::protocol::CloseFrame;
        use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
        Self::Close(Some(CloseFrame {
            code: CloseCode::Normal,
            reason: reason.into(),
        }))
    }
    fn read(self) -> Got {
        match self {
            Self::Binary(bytes) => Got::Data(bytes.into()),
            Self::Close(frame) => {
                Got::Close(frame.map(|f| f.reason.to_string()).unwrap_or_default())
            }
            _ => Got::Other,
        }
    }
}

/// The end of a tunnel: why, and when.
#[derive(Clone, Default)]
pub struct Ended {
    reason: Arc<Mutex<String>>,
    pub gone: CancellationToken,
}

impl Ended {
    /// What the other side said when it closed; empty when it said nothing.
    pub fn reason(&self) -> String {
        self.reason
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

/// A WebSocket as bytes.
pub struct Pipe {
    pub io: DuplexStream,
    pub ended: Ended,
    close: mpsc::Sender<String>,
}

impl Pipe {
    /// A handle that closes the tunnel with a reason for the other side.
    pub fn closer(&self) -> Closer {
        Closer(self.close.clone())
    }
}

#[derive(Clone)]
pub struct Closer(mpsc::Sender<String>);

impl Closer {
    pub fn close(&self, reason: &str) {
        let _ = self.0.try_send(clip(reason, MAX_REASON));
    }
}

pub fn pipe<S, M, E>(socket: S) -> Pipe
where
    S: Sink<M> + Stream<Item = Result<M, E>> + Send + 'static,
    M: Frame,
    E: Send + 'static,
    <S as Sink<M>>::Error: Send,
{
    let (near, far) = tokio::io::duplex(4 * CHUNK);
    let (mut from_us, mut to_us) = tokio::io::split(far);
    let (mut sink, mut stream) = socket.split();
    let ended = Ended::default();
    let (close, mut closing) = mpsc::channel::<String>(1);

    // Two tasks, so that a side that is slow to read never stops the other direction.
    let reader = tokio::spawn({
        let ended = ended.clone();
        async move {
            while let Ok(Some(Ok(message))) = tokio::time::timeout(SILENCE, stream.next()).await {
                match message.read() {
                    Got::Data(bytes) => {
                        if to_us.write_all(&bytes).await.is_err() {
                            break;
                        }
                    }
                    Got::Close(reason) => {
                        *ended.reason.lock().unwrap_or_else(|e| e.into_inner()) =
                            crate::text::clean_line(&reason, MAX_REASON);
                        break;
                    }
                    Got::Other => {}
                }
            }
            let _ = to_us.shutdown().await;
            ended.gone.cancel();
        }
    });
    tokio::spawn({
        let ended = ended.clone();
        async move {
            let mut chunk = vec![0; CHUNK];
            let mut ping = tokio::time::interval(PING_EVERY);
            let reason = loop {
                tokio::select! {
                    biased;
                    reason = closing.recv() => break reason.unwrap_or_default(),
                    () = ended.gone.cancelled() => break String::new(),
                    read = from_us.read(&mut chunk) => match read {
                        Ok(read @ 1..) => {
                            if sink.send(M::data(chunk[..read].to_vec())).await.is_err() {
                                break String::new();
                            }
                        }
                        _ => break String::new(),
                    },
                    _ = ping.tick() => {
                        if sink.send(M::ping()).await.is_err() {
                            break String::new();
                        }
                    }
                }
            };
            let _ = sink.send(M::close(&reason)).await;
            let _ = sink.close().await;
            // The closing handshake, which the reader sees.
            if tokio::time::timeout(Duration::from_secs(3), ended.gone.cancelled())
                .await
                .is_err()
            {
                reader.abort();
                ended.gone.cancel();
            }
        }
    });
    Pipe {
        io: near,
        ended,
        close,
    }
}

type Opened = oneshot::Sender<Result<yamux::Stream, String>>;

/// The multiplexed connection. Dropping it ends it and every stream.
pub struct Mux {
    open: mpsc::Sender<Opened>,
    _driver: AbortOnDropHandle<()>,
}

impl Mux {
    pub async fn open(&self) -> Result<yamux::Stream, String> {
        let gone = || "the tunnel is closed".to_owned();
        let (answer, opened) = oneshot::channel();
        self.open.send(answer).await.map_err(|_| gone())?;
        opened.await.map_err(|_| gone())?
    }
}

/// Runs yamux over `io`. The receiver gives the streams the other side opens; it ends with the
/// connection.
pub fn mux(io: DuplexStream, mode: yamux::Mode) -> (Mux, mpsc::Receiver<yamux::Stream>) {
    let mut config = yamux::Config::default();
    config.set_max_num_streams(MAX_STREAMS);
    let mut connection = yamux::Connection::new(io.compat(), config, mode);
    let (open, mut wanted) = mpsc::channel::<Opened>(8);
    let (inbound, streams) = mpsc::channel(MAX_STREAMS);
    let driver = tokio::spawn(async move {
        let mut waiting: Option<Opened> = None;
        std::future::poll_fn(|cx| {
            if waiting.is_none()
                && let Poll::Ready(Some(next)) = wanted.poll_recv(cx)
            {
                waiting = Some(next);
            }
            if waiting.is_some()
                && let Poll::Ready(opened) = connection.poll_new_outbound(cx)
                && let Some(answer) = waiting.take()
            {
                let _ = answer.send(opened.map_err(|e| e.to_string()));
                cx.waker().wake_by_ref();
            }
            // Polling for streams is also what moves the data of all of them.
            loop {
                match connection.poll_next_inbound(cx) {
                    // More than there is room for is dropped, which resets it.
                    Poll::Ready(Some(Ok(stream))) => drop(inbound.try_send(stream)),
                    Poll::Ready(Some(Err(_)) | None) => return Poll::Ready(()),
                    Poll::Pending => return Poll::Pending,
                }
            }
        })
        .await;
    });
    (
        Mux {
            open,
            _driver: AbortOnDropHandle::new(driver),
        },
        streams,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_util::compat::FuturesAsyncReadCompatExt;

    #[tokio::test]
    async fn streams_cross_both_ways() {
        let (a, b) = tokio::io::duplex(1024);
        let (client, mut client_streams) = mux(a, yamux::Mode::Client);
        let (server, mut server_streams) = mux(b, yamux::Mode::Server);
        let mut first = client.open().await.unwrap().compat();
        first.write_all(b"hello").await.unwrap();
        first.flush().await.unwrap();
        let mut there = server_streams.recv().await.unwrap().compat();
        let mut got = [0; 5];
        there.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"hello");

        let mut back = server.open().await.unwrap().compat();
        // Much more than a window, so that flow control is at work.
        let sent = vec![7u8; 3 * 1024 * 1024];
        let writing = tokio::spawn({
            let sent = sent.clone();
            async move {
                back.write_all(&sent).await.unwrap();
                back.shutdown().await.unwrap();
            }
        });
        let mut reverse = client_streams.recv().await.unwrap().compat();
        let mut all = Vec::new();
        reverse.read_to_end(&mut all).await.unwrap();
        assert_eq!(all, sent);
        writing.await.unwrap();
    }
}
