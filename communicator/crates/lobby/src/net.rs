//! The UDP sockets of one peer connection: one per local address, so the address a datagram arrived on is known.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;

use anyhow::{bail, Context, Result};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;
use vr_lobby_net::stun::{build_binding_request, is_stun_packet, parse_xor_mapped_address};

const STUN_HOSTS: &[&str] = &["stun.cloudflare.com:3478", "stun.l.google.com:19302"];

pub(crate) struct Datagram {
    pub local: SocketAddr,
    pub remote: SocketAddr,
    pub bytes: Vec<u8>,
}

pub(crate) struct Sockets {
    sockets: Vec<(SocketAddr, Arc<UdpSocket>)>,
    pub incoming: mpsc::Receiver<Datagram>,
    readers: Vec<tokio::task::JoinHandle<()>>,
    stun_id: [u8; 12],
}

impl Drop for Sockets {
    fn drop(&mut self) {
        for reader in &self.readers {
            reader.abort();
        }
    }
}

fn local_ips(loopback_only: bool) -> Vec<IpAddr> {
    let mut ips = Vec::new();
    if !loopback_only {
        for interface in if_addrs::get_if_addrs().unwrap_or_default() {
            if let IpAddr::V4(ip) = interface.ip() {
                if !ip.is_loopback() && !ip.is_unspecified() && !ip.is_link_local() {
                    ips.push(IpAddr::V4(ip));
                }
            }
        }
    }
    if ips.is_empty() {
        ips.push(IpAddr::V4(Ipv4Addr::LOCALHOST));
    }
    ips
}

impl Sockets {
    pub async fn open(loopback_only: bool) -> Result<Self> {
        let (tx, incoming) = mpsc::channel(256);
        let mut sockets = Vec::new();
        let mut readers = Vec::new();
        for ip in local_ips(loopback_only) {
            let socket = match UdpSocket::bind(SocketAddr::new(ip, 0)).await {
                Ok(socket) => Arc::new(socket),
                Err(e) => {
                    log::debug!("no socket on {ip}: {e}");
                    continue;
                }
            };
            let local = socket.local_addr().context("reading a socket's address")?;
            let reader = Arc::clone(&socket);
            let tx = tx.clone();
            readers.push(tokio::spawn(async move {
                let mut buf = vec![0u8; 2048];
                loop {
                    // An unreachable peer comes back as an error on some systems; the socket goes on working.
                    let Ok((n, remote)) = reader.recv_from(&mut buf).await else {
                        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                        continue;
                    };
                    if tx.send(Datagram { local, remote, bytes: buf[..n].to_vec() }).await.is_err() {
                        break;
                    }
                }
            }));
            sockets.push((local, socket));
        }
        if sockets.is_empty() {
            bail!("no local network address to send from");
        }
        let stun_id = rand::random();
        let this = Self { sockets, incoming, readers, stun_id };
        if !loopback_only {
            this.probe_stun().await;
        }
        Ok(this)
    }

    pub fn locals(&self) -> impl Iterator<Item = SocketAddr> + '_ {
        self.sockets.iter().map(|(local, _)| *local)
    }

    pub async fn send(&self, from: SocketAddr, to: SocketAddr, bytes: &[u8]) {
        if let Some((_, socket)) = self.sockets.iter().find(|(local, _)| *local == from) {
            let _ = socket.send_to(bytes, to).await;
        }
    }

    /// Asks each STUN server from each address what that address looks like from outside.
    async fn probe_stun(&self) {
        let request = build_binding_request(self.stun_id);
        for host in STUN_HOSTS {
            let Ok(mut addrs) = tokio::net::lookup_host(*host).await else {
                continue;
            };
            let Some(server) = addrs.find(SocketAddr::is_ipv4) else {
                continue;
            };
            for (_, socket) in &self.sockets {
                let _ = socket.send_to(&request, server).await;
            }
        }
    }

    /// The outside address in an answer to our own STUN request.
    pub fn reflexive(&self, datagram: &Datagram) -> Option<SocketAddr> {
        is_stun_packet(&datagram.bytes)
            .then(|| parse_xor_mapped_address(&datagram.bytes, Some(self.stun_id)))
            .flatten()
    }
}
