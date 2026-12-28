//! A listener that speaks TLS when it is configured to. Programs on this computer may still speak
//! plainly, on the loopback: that is how local agents reach `/mcp`.

use std::io;
use std::net::SocketAddr;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Semaphore, mpsc};
use tokio_rustls::TlsAcceptor;
use tokio_rustls::server::TlsStream;
use tokio_util::task::AbortOnDropHandle;

/// Connections that are still saying hello.
const MAX_GREETING: usize = 64;
const GREETING: Duration = Duration::from_secs(10);
/// The first byte of a TLS connection.
const HANDSHAKE: u8 = 0x16;

pub enum Io {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

/// The server's side of TLS, from a certificate chain and a key in PEM.
pub fn acceptor(cert: &Path, key: &Path) -> Result<TlsAcceptor, String> {
    crate::init_tls();
    let chain: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(cert)
        .and_then(Iterator::collect)
        .map_err(|e| format!("cannot read the certificate {}: {e}", cert.display()))?;
    let key = PrivateKeyDer::from_pem_file(key)
        .map_err(|e| format!("cannot read the key {}: {e}", key.display()))?;
    // The provider is the one `init_tls` installed.
    #[allow(deprecated)]
    let builder = rustls::ServerConfig::builder();
    let config = builder
        .with_no_client_auth()
        .with_single_cert(chain, key)
        .map_err(|e| format!("the certificate and the key do not make a server: {e}"))?;
    Ok(TlsAcceptor::from(Arc::new(config)))
}

enum Source {
    Plain(TcpListener),
    Tls(
        mpsc::Receiver<(Io, SocketAddr)>,
        #[allow(dead_code)] AbortOnDropHandle<()>,
    ),
}

pub struct Listener {
    addr: SocketAddr,
    source: Source,
}

async fn greet(tls: TlsAcceptor, socket: TcpStream, peer: SocketAddr) -> Option<Io> {
    let mut first = [0];
    if socket.peek(&mut first).await.ok()? == 0 {
        return None;
    }
    if first[0] == HANDSHAKE {
        return tls.accept(socket).await.ok().map(|s| Io::Tls(Box::new(s)));
    }
    peer.ip().is_loopback().then_some(Io::Plain(socket))
}

async fn accept_tcp(listener: &TcpListener) -> (TcpStream, SocketAddr) {
    loop {
        match listener.accept().await {
            Ok(accepted) => return accepted,
            // Out of descriptors, say: wait and go on.
            Err(error) => {
                tracing::warn!(%error, "a connection was not accepted");
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }
    }
}

impl Listener {
    pub fn new(listener: TcpListener, tls: Option<TlsAcceptor>) -> io::Result<Self> {
        let addr = listener.local_addr()?;
        let source = match tls {
            None => Source::Plain(listener),
            Some(tls) => {
                let (ready, accepted) = mpsc::channel(MAX_GREETING);
                let greeting = Arc::new(Semaphore::new(MAX_GREETING));
                let task = tokio::spawn(async move {
                    loop {
                        let (socket, peer) = accept_tcp(&listener).await;
                        let Ok(slot) = greeting.clone().try_acquire_owned() else {
                            continue;
                        };
                        let (tls, ready) = (tls.clone(), ready.clone());
                        tokio::spawn(async move {
                            let greeted =
                                tokio::time::timeout(GREETING, greet(tls, socket, peer)).await;
                            drop(slot);
                            if let Ok(Some(io)) = greeted {
                                let _ = ready.send((io, peer)).await;
                            }
                        });
                    }
                });
                Source::Tls(accepted, AbortOnDropHandle::new(task))
            }
        };
        Ok(Self { addr, source })
    }
}

impl axum::serve::Listener for Listener {
    type Io = Io;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Io, SocketAddr) {
        match &mut self.source {
            Source::Plain(listener) => {
                let (socket, peer) = accept_tcp(listener).await;
                (Io::Plain(socket), peer)
            }
            Source::Tls(accepted, _) => match accepted.recv().await {
                Some(next) => next,
                None => std::future::pending().await,
            },
        }
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        Ok(self.addr)
    }
}

macro_rules! through {
    ($self:ident, $inner:ident => $call:expr) => {
        match $self.get_mut() {
            Io::Plain($inner) => $call,
            Io::Tls($inner) => $call,
        }
    };
}

impl AsyncRead for Io {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        through!(self, s => Pin::new(s).poll_read(cx, buf))
    }
}

impl AsyncWrite for Io {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        through!(self, s => Pin::new(s).poll_write(cx, buf))
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        through!(self, s => Pin::new(s).poll_flush(cx))
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        through!(self, s => Pin::new(s).poll_shutdown(cx))
    }
}
