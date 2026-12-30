//! The invite link's signaling: a `tailcat` stream carrying length-prefixed JSON (`protocol/README.md` §1).
//!
//! Unlike `frame/`, the newest caller of our own lobby replaces the one before: there is one friend, and a page that
//! was reloaded dials again while its old stream still looks open.

use std::path::Path;

use anyhow::{Context, Result};
use tailcat::protocol::{encode_addr, parse_hex_key, ConnInfo, PrivateKey};
use tailcat::{AcceptedConnection, Client, Server, ServerConfig};
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio::sync::mpsc;
use vr_lobby_net::{read_stored_lobby, write_stored_lobby, StoredLobby, DEFAULT_DERP_MAP_URL};
use vr_lobby_proto::{encode_framed_message, FrameDecoder, SignalingMessage, SIGNALING_PORT};

/// One stream to the friend's page. `incoming` closes when the stream ends.
pub(crate) struct Connection {
    pub incoming: mpsc::Receiver<SignalingMessage>,
    pub outgoing: mpsc::Sender<SignalingMessage>,
    /// The dialling side's client, which has to live as long as the stream.
    client: Option<Client>,
}

impl Connection {
    fn over(stream: DuplexStream, client: Option<Client>) -> Self {
        let (mut reader, mut writer) = tokio::io::split(stream);
        let (in_tx, incoming) = mpsc::channel(64);
        let (outgoing, mut out_rx) = mpsc::channel::<SignalingMessage>(64);
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            let mut decoder = FrameDecoder::new();
            'read: while let Ok(n @ 1..) = reader.read(&mut buf).await {
                let Ok(messages) = decoder.push(&buf[..n]) else {
                    log::warn!("dropping a signaling stream that sent a broken frame");
                    break;
                };
                for message in messages {
                    if in_tx.send(message).await.is_err() {
                        break 'read;
                    }
                }
            }
        });
        tokio::spawn(async move {
            while let Some(message) = out_rx.recv().await {
                let Ok(frame) = encode_framed_message(&message) else {
                    continue;
                };
                if writer.write_all(&frame).await.is_err() {
                    break;
                }
            }
        });
        Self { incoming, outgoing, client }
    }

    pub async fn close(mut self) {
        if let Some(client) = self.client.take() {
            client.close().await;
        }
    }
}

/// Our own lobby, open for as long as this lives.
pub(crate) struct Listener {
    pub invite: String,
    pub callers: mpsc::Receiver<Connection>,
    server: Server,
}

impl Listener {
    /// Opens the lobby whose key is kept at `store_path`, making one the first time.
    pub async fn open(store_path: &Path) -> Result<Self> {
        let (key, psk, region_id) = match read_stored_lobby(store_path) {
            Some(stored) => (
                PrivateKey(parse_hex_key(&stored.private_key, "privkey:")?),
                parse_hex_key(&stored.preshared_key, "psk:")?,
                stored.region_id,
            ),
            None => (PrivateKey::new(), rand::random::<[u8; 32]>(), 0),
        };
        let server = Server::start(ServerConfig {
            key: Some(key.clone()),
            preshared_key: Some(psk),
            region_id,
            derp_map_url: Some(DEFAULT_DERP_MAP_URL.to_string()),
            ..Default::default()
        })
        .await
        .context("starting the lobby's tailcat server")?;
        let region = server.region().clone();
        let invite = encode_addr(&ConnInfo {
            server_public: key.public(),
            server_disco_public: Some(key.disco_public()),
            preshared_key: Some(psk),
            hybrid: false,
            region_id: region.region_id,
            region: vec![region.clone()],
        })?;
        write_stored_lobby(
            store_path,
            &StoredLobby {
                addr: invite.clone(),
                private_key: key.to_string(),
                preshared_key: format!("psk:{}", hex::encode(psk)),
                region_id: region.region_id,
            },
        )?;
        let mut listener = server.listen("tcp", SIGNALING_PORT).await.context("listening for the friend")?;
        let (tx, callers) = mpsc::channel(4);
        tokio::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok(AcceptedConnection::Tcp(stream)) => {
                        if tx.send(Connection::over(stream, None)).await.is_err() {
                            break;
                        }
                    }
                    Ok(AcceptedConnection::Udp(_)) => {}
                    Err(e) => {
                        log::info!("the lobby's listener ended: {e}");
                        break;
                    }
                }
            }
        });
        Ok(Self { invite, callers, server })
    }

    pub async fn close(self) {
        self.server.close().await;
    }
}

/// Dials the friend's lobby once.
pub(crate) async fn dial(invite: &str) -> Result<Connection> {
    let client = Client::connect(invite, None, Some(DEFAULT_DERP_MAP_URL)).await?;
    match client.dial_tcp_port(SIGNALING_PORT).await {
        Ok(stream) => Ok(Connection::over(stream, Some(client))),
        Err(e) => {
            client.close().await;
            Err(e)
        }
    }
}
