//! Signaling transports: persisted `tailcat-rs` over DERP (TCP port 100, 4-byte BE
//! length-prefixed JSON) plus an in-memory `ChannelSignaling` pair for loopback tests.

use std::path::Path;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use tailcat::protocol::{parse_hex_key, PrivateKey};
use tailcat::{AcceptedConnection, Client, Server, ServerConfig};
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio::sync::{mpsc, Mutex};
use vr_lobby_proto::{encode_framed_message, FrameDecoder, SignalingMessage, SIGNALING_PORT};

use crate::store::{
    is_permanent_dial_error, next_dial_retry_delay_ms, read_stored_lobby, write_stored_lobby, Role,
    StoredLobby,
};

pub const DEFAULT_DERP_MAP_URL: &str = "https://tailcat.dev/derpmap.json";

#[derive(Debug)]
pub enum SignalingEvent {
    Status(String),
    PeerConnected,
    Message(SignalingMessage),
    PeerDisconnected(String),
    Error(String),
}

pub enum SignalingHandle {
    Tailcat(Box<TailcatSignalingHandle>),
    Channel(ChannelSignalingHandle),
}

impl SignalingHandle {
    pub fn invite_addr(&self) -> &str {
        match self {
            Self::Tailcat(t) => &t.invite_addr,
            Self::Channel(_) => "channel://loopback",
        }
    }

    pub async fn send(&self, msg: &SignalingMessage) -> Result<()> {
        match self {
            Self::Tailcat(t) => t.send(msg).await,
            Self::Channel(c) => c.send(msg).await,
        }
    }

    pub async fn close(&self) {
        match self {
            Self::Tailcat(t) => t.close().await,
            Self::Channel(_) => {}
        }
    }
}

pub struct TailcatSignalingHandle {
    pub role: Role,
    pub invite_addr: String,
    out_tx: mpsc::Sender<Vec<u8>>,
    server: Mutex<Option<Server>>,
    client: Mutex<Option<Client>>,
}

impl TailcatSignalingHandle {
    pub async fn send(&self, msg: &SignalingMessage) -> Result<()> {
        let framed = encode_framed_message(msg)?;
        self.out_tx
            .send(framed)
            .await
            .map_err(|_| anyhow::anyhow!("tailcat signaling stream closed"))
    }

    pub async fn close(&self) {
        if let Some(s) = self.server.lock().await.take() {
            s.close().await;
        }
        if let Some(c) = self.client.lock().await.take() {
            c.close().await;
        }
    }
}

async fn pump_stream(
    stream: DuplexStream,
    mut out_rx: mpsc::Receiver<Vec<u8>>,
    ev_tx: mpsc::Sender<SignalingEvent>,
) -> mpsc::Receiver<Vec<u8>> {
    let (mut reader, mut writer) = tokio::io::split(stream);
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();

    let ev_tx_read = ev_tx.clone();
    let read_task = tokio::spawn(async move {
        let mut buf = [0u8; 4096];
        let mut decoder = FrameDecoder::new();
        loop {
            match reader.read(&mut buf).await {
                Ok(0) => {
                    let _ = ev_tx_read
                        .send(SignalingEvent::PeerDisconnected("tailcat stream closed".into()))
                        .await;
                    break;
                }
                Ok(n) => match decoder.push(&buf[..n]) {
                    Ok(msgs) => {
                        for m in msgs {
                            let _ = ev_tx_read.send(SignalingEvent::Message(m)).await;
                        }
                    }
                    Err(e) => {
                        let _ = ev_tx_read
                            .send(SignalingEvent::Error(format!("signaling frame error: {e}")))
                            .await;
                        break;
                    }
                },
                Err(e) => {
                    let _ = ev_tx_read
                        .send(SignalingEvent::PeerDisconnected(format!("read error: {e}")))
                        .await;
                    break;
                }
            }
        }
        let _ = done_tx.send(());
    });

    let mut done_rx = done_rx;
    loop {
        tokio::select! {
            _ = &mut done_rx => break,
            maybe_pkt = out_rx.recv() => {
                let Some(pkt) = maybe_pkt else { break; };
                if let Err(e) = writer.write_all(&pkt).await {
                    let _ = ev_tx.send(SignalingEvent::Error(format!("signaling write error: {e}"))).await;
                    break;
                }
            }
        }
    }
    read_task.abort();
    out_rx
}

/// Ensures the host `StoredLobby` exists (loading from `store_path` or generating a new key)
/// and starts the `tailcat` listener on TCP port 100.
pub async fn start_tailcat_host(
    store_path: &Path,
    derp_map_url: Option<&str>,
    ev_tx: mpsc::Sender<SignalingEvent>,
) -> Result<TailcatSignalingHandle> {
    let url = derp_map_url.unwrap_or(DEFAULT_DERP_MAP_URL).to_string();
    let stored = read_stored_lobby(store_path);
    let (key, psk, region_id) = if let Some(ref s) = stored {
        let priv_raw = parse_hex_key(&s.private_key, "privkey:")?;
        let psk_raw = parse_hex_key(&s.preshared_key, "psk:")?;
        (PrivateKey(priv_raw), psk_raw, s.region_id)
    } else {
        (PrivateKey::new(), rand::random::<[u8; 32]>(), 0)
    };

    let _ = ev_tx
        .send(SignalingEvent::Status(
            "Connecting to tailcat DERP relay...".into(),
        ))
        .await;

    let server = Server::start(ServerConfig {
        key: Some(key.clone()),
        preshared_key: Some(psk),
        region_id,
        derp_map_url: Some(url),
        ..Default::default()
    })
    .await
    .context("starting tailcat host server")?;

    let resolved_region = server.region().region_id;
    let invite_addr = tailcat::protocol::encode_addr(&tailcat::protocol::ConnInfo {
        server_public: key.public(),
        server_disco_public: Some(key.disco_public()),
        preshared_key: Some(psk),
        hybrid: false,
        region: vec![server.region().clone()],
        region_id: resolved_region,
    })?;
    let saved = StoredLobby {
        addr: invite_addr.clone(),
        private_key: key.to_string(),
        preshared_key: format!("psk:{}", hex::encode(psk)),
        region_id: resolved_region,
    };
    write_stored_lobby(store_path, &saved)?;

    let mut listener = server
        .listen("tcp", SIGNALING_PORT)
        .await
        .context("listening on tailcat signaling port 100")?;

    let _ = ev_tx
        .send(SignalingEvent::Status(
            "Lobby open — waiting for friend".into(),
        ))
        .await;

    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(64);
    let ev_bg = ev_tx.clone();
    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok(AcceptedConnection::Tcp(stream)) => {
                    // Drain stale outbound messages queued for a previous connection.
                    while out_rx.try_recv().is_ok() {}
                    let _ = ev_bg
                        .send(SignalingEvent::Status("Friend connected via tailcat".into()))
                        .await;
                    let _ = ev_bg.send(SignalingEvent::PeerConnected).await;
                    out_rx = pump_stream(stream, out_rx, ev_bg.clone()).await;
                }
                Ok(AcceptedConnection::Udp(_)) => {}
                Err(e) => {
                    log::info!("tailcat host listener ended: {e}");
                    break;
                }
            }
        }
    });

    Ok(TailcatSignalingHandle {
        role: Role::Host,
        invite_addr,
        out_tx,
        server: Mutex::new(Some(server)),
        client: Mutex::new(None),
    })
}

/// Dials a host's `tc...` address on TCP port 100 with exponential backoff.
pub async fn start_tailcat_guest(
    invite_addr: &str,
    derp_map_url: Option<&str>,
    ev_tx: mpsc::Sender<SignalingEvent>,
) -> Result<TailcatSignalingHandle> {
    if !invite_addr.starts_with("tc") {
        bail!("tailcat guest requires a tc... invite address");
    }
    let url = derp_map_url.unwrap_or(DEFAULT_DERP_MAP_URL);
    let mut attempt = 0u32;
    let (client, stream) = loop {
        match Client::connect(invite_addr, None, Some(url)).await {
            Ok(client) => match client.dial_tcp_port(SIGNALING_PORT).await {
                Ok(stream) => break (client, stream),
                Err(e) => {
                    client.close().await;
                    if is_permanent_dial_error(&e) {
                        return Err(e);
                    }
                    let delay = next_dial_retry_delay_ms(attempt);
                    attempt = attempt.saturating_add(1).min(10);
                    let _ = ev_tx
                        .send(SignalingEvent::Status(
                            "Waiting for friend to open the lobby...".into(),
                        ))
                        .await;
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                }
            },
            Err(e) => {
                if is_permanent_dial_error(&e) {
                    return Err(e);
                }
                let delay = next_dial_retry_delay_ms(attempt);
                attempt = attempt.saturating_add(1).min(10);
                let _ = ev_tx
                    .send(SignalingEvent::Status(format!(
                        "Lobby not reachable yet ({e}); retrying in {}s",
                        delay / 1000
                    )))
                    .await;
                tokio::time::sleep(Duration::from_millis(delay)).await;
            }
        }
    };

    let (out_tx, out_rx) = mpsc::channel::<Vec<u8>>(64);
    let _ = ev_tx
        .send(SignalingEvent::Status("Connected to host signaling".into()))
        .await;
    let _ = ev_tx.send(SignalingEvent::PeerConnected).await;
    let ev_bg = ev_tx.clone();
    tokio::spawn(async move {
        let _ = pump_stream(stream, out_rx, ev_bg).await;
    });

    Ok(TailcatSignalingHandle {
        role: Role::Guest,
        invite_addr: invite_addr.to_string(),
        out_tx,
        server: Mutex::new(None),
        client: Mutex::new(Some(client)),
    })
}

pub struct ChannelSignalingHandle {
    tx: mpsc::Sender<SignalingEvent>,
}

impl ChannelSignalingHandle {
    pub fn from_tx(tx: mpsc::Sender<SignalingEvent>) -> Self {
        Self { tx }
    }

    pub async fn send(&self, msg: &SignalingMessage) -> Result<()> {
        self.tx
            .send(SignalingEvent::Message(msg.clone()))
            .await
            .map_err(|_| anyhow::anyhow!("channel signaling closed"))
    }
}

/// Creates a connected loopback pair of signaling handles + event receivers for tests.
pub fn channel_signaling_pair() -> (
    SignalingHandle,
    mpsc::Receiver<SignalingEvent>,
    SignalingHandle,
    mpsc::Receiver<SignalingEvent>,
) {
    let (a_tx, a_rx) = mpsc::channel(64);
    let (b_tx, b_rx) = mpsc::channel(64);
    (
        SignalingHandle::Channel(ChannelSignalingHandle { tx: b_tx }),
        a_rx,
        SignalingHandle::Channel(ChannelSignalingHandle { tx: a_tx }),
        b_rx,
    )
}
