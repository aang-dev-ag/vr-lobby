//! Async `str0m` WebRTC peer driver supporting:
//! - Host (`peer_id=0`) offerer / Guest (`peer_id=1`) polite answerer
//! - `"avatar"` unreliable/unordered DataChannel + `"control"` reliable DataChannel
//! - In-band renegotiation over `"control"` (`ControlMessage::RtcSignal`)
//! - 48 kHz mono Opus send/receive
//! - H.264 video receive (Windows -> Frame) with Annex-B framing, SPS/PPS caching, and PLI

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use str0m::channel::{ChannelConfig, ChannelId, Reliability};
use str0m::change::{SdpAnswer, SdpOffer, SdpPendingOffer};
use str0m::media::{Direction, KeyframeRequestKind, MediaKind, MediaTime, Mid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;
use vr_lobby_proto::{
    ControlMessage, IceServer, IceUrls, Platform, RtcSignal, SdpType, SignalingMessage,
    PROTOCOL_VERSION,
};

use crate::signaling::{SignalingEvent, SignalingHandle};
use crate::store::Role;
use crate::stun::{build_binding_request, is_stun_packet, parse_xor_mapped_address};

pub const DEFAULT_STUN_HOSTS: &[&str] = &["stun.cloudflare.com:3478", "stun.l.google.com:19302"];

#[derive(Clone, Debug)]
pub struct WebRtcConfig {
    pub role: Role,
    pub display_name: String,
    pub platform: Platform,
    pub ice_servers: Vec<IceServer>,
    /// Bind address for the WebRTC UDP socket (defaults to `0.0.0.0:0`).
    pub bind_addr: SocketAddr,
    /// When true, skip external STUN probes (used for offline loopback tests).
    pub loopback_only: bool,
}

impl WebRtcConfig {
    pub fn new(role: Role, display_name: String) -> Self {
        Self {
            role,
            display_name,
            platform: Platform::SteamFrame,
            ice_servers: vec![IceServer {
                urls: IceUrls::Multiple(vec![
                    "stun:stun.cloudflare.com:3478".into(),
                    "stun:stun.l.google.com:19302".into(),
                ]),
                username: None,
                credential: None,
            }],
            bind_addr: SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0),
            loopback_only: false,
        }
    }
}

#[derive(Debug)]
pub enum WebRtcEvent {
    Status(String),
    ConnectionState(String),
    Control(ControlMessage),
    AvatarPacket { recv_ms: u64, bytes: Vec<u8> },
    RemoteOpus(Vec<u8>),
    VideoAccessUnit {
        pts_us: u64,
        keyframe: bool,
        data: Vec<u8>,
    },
    VideoEnded,
}

#[derive(Debug)]
pub enum WebRtcCommand {
    SendControl(ControlMessage),
    SendAvatar(Vec<u8>),
    SendOpus(Vec<u8>),
    /// Test/M3 hook: add a local H.264 sendonly track or push an Annex-B AU.
    AddVideoSendTrack,
    SendVideoAu {
        pts_90k: u64,
        data: Vec<u8>,
    },
    RequestKeyframe,
    Close,
}

pub struct WebRtcHandle {
    pub cmd_tx: mpsc::Sender<WebRtcCommand>,
}

impl WebRtcHandle {
    pub async fn send_control(&self, msg: ControlMessage) {
        let _ = self.cmd_tx.send(WebRtcCommand::SendControl(msg)).await;
    }

    pub fn try_send_avatar(&self, bytes: Vec<u8>) {
        let _ = self.cmd_tx.try_send(WebRtcCommand::SendAvatar(bytes));
    }

    pub fn try_send_opus(&self, bytes: Vec<u8>) {
        let _ = self.cmd_tx.try_send(WebRtcCommand::SendOpus(bytes));
    }

    pub async fn request_keyframe(&self) {
        let _ = self.cmd_tx.send(WebRtcCommand::RequestKeyframe).await;
    }

    pub async fn close(&self) {
        let _ = self.cmd_tx.send(WebRtcCommand::Close).await;
    }
}

/// Ensures H.264 payload carries a 4-byte Annex-B start code.
fn ensure_annex_b(data: &[u8], out: &mut Vec<u8>) {
    if data.starts_with(&[0, 0, 0, 1]) || data.starts_with(&[0, 0, 1]) {
        out.extend_from_slice(data);
    } else {
        out.extend_from_slice(&[0, 0, 0, 1]);
        out.extend_from_slice(data);
    }
}

fn contains_nal_type(data: &[u8], target: u8) -> bool {
    let mut i = 0;
    while i + 4 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 {
            if data[i + 2] == 1 {
                if (data[i + 3] & 0x1f) == target {
                    return true;
                }
                i += 4;
                continue;
            }
            if data[i + 2] == 0 && data[i + 3] == 1 {
                if (data[i + 4] & 0x1f) == target {
                    return true;
                }
                i += 5;
                continue;
            }
        }
        i += 1;
    }
    false
}

fn gather_local_addrs(bound_port: u16, loopback_only: bool) -> Vec<SocketAddr> {
    if loopback_only {
        return vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), bound_port)];
    }
    let mut addrs = Vec::new();
    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for iface in ifaces {
            let ip = iface.ip();
            if ip.is_loopback() || ip.is_unspecified() {
                continue;
            }
            if let IpAddr::V4(v4) = ip {
                if v4.is_link_local() {
                    continue;
                }
                addrs.push(SocketAddr::new(IpAddr::V4(v4), bound_port));
            }
        }
    }
    if addrs.is_empty() {
        addrs.push(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), bound_port));
    }
    addrs
}

pub async fn spawn_webrtc_peer(
    cfg: WebRtcConfig,
    signaling: Arc<SignalingHandle>,
    sig_rx: mpsc::Receiver<SignalingEvent>,
    ev_tx: mpsc::Sender<WebRtcEvent>,
) -> Result<WebRtcHandle> {
    let socket = UdpSocket::bind(cfg.bind_addr)
        .await
        .with_context(|| format!("binding WebRTC UDP socket on {}", cfg.bind_addr))?;
    let local_bound = socket.local_addr()?;
    let (cmd_tx, cmd_rx) = mpsc::channel::<WebRtcCommand>(256);

    let task_handle = WebRtcTask::new(cfg, signaling, socket, local_bound, ev_tx);
    tokio::spawn(async move {
        if let Err(err) = task_handle.run(sig_rx, cmd_rx).await {
            log::error!("WebRTC task exited with error: {err:#}");
        }
    });
    Ok(WebRtcHandle { cmd_tx })
}

struct WebRtcTask {
    cfg: WebRtcConfig,
    signaling: Arc<SignalingHandle>,
    socket: UdpSocket,
    local_port: u16,
    local_addrs: Vec<SocketAddr>,
    rtc: Rtc,
    ev_tx: mpsc::Sender<WebRtcEvent>,
    start_instant: Instant,
    audio_mid: Option<Mid>,
    video_rx_mid: Option<Mid>,
    video_tx_mid: Option<Mid>,
    avatar_ch: Option<ChannelId>,
    control_ch: Option<ChannelId>,
    control_open: bool,
    pending_offer: Option<SdpPendingOffer>,
    making_offer: bool,
    ignore_offer: bool,
    audio_rtp_seq: u64,
    cached_sps: Option<Vec<u8>>,
    cached_pps: Option<Vec<u8>>,
    need_keyframe: bool,
    last_limits_tx: Instant,
    stun_tx_id: [u8; 12],
}

impl WebRtcTask {
    fn new(
        cfg: WebRtcConfig,
        signaling: Arc<SignalingHandle>,
        socket: UdpSocket,
        local_bound: SocketAddr,
        ev_tx: mpsc::Sender<WebRtcEvent>,
    ) -> Self {
        let now = Instant::now();
        let mut rtc_cfg = Rtc::builder().set_crypto_provider(Arc::new(
            str0m::crypto::from_feature_flags(),
        ));
        let codecs = rtc_cfg.codec_config();
        codecs.clear();
        codecs.enable_opus(true, false);
        codecs.enable_h264(true);
        let mut rtc = rtc_cfg.build(now);

        let local_addrs = gather_local_addrs(local_bound.port(), cfg.loopback_only);
        for addr in &local_addrs {
            if let Ok(c) = Candidate::host(*addr, "udp") {
                rtc.add_local_candidate(c);
            }
        }

        let stun_tx_id = rand::random::<[u8; 12]>();
        Self {
            cfg,
            signaling,
            socket,
            local_port: local_bound.port(),
            local_addrs,
            rtc,
            ev_tx,
            start_instant: now,
            audio_mid: None,
            video_rx_mid: None,
            video_tx_mid: None,
            avatar_ch: None,
            control_ch: None,
            control_open: false,
            pending_offer: None,
            making_offer: false,
            ignore_offer: false,
            audio_rtp_seq: 0,
            cached_sps: None,
            cached_pps: None,
            need_keyframe: false,
            last_limits_tx: now - Duration::from_secs(10),
            stun_tx_id,
        }
    }

    async fn send_stun_probes(&self) {
        if self.cfg.loopback_only {
            return;
        }
        let req = build_binding_request(self.stun_tx_id);
        for host in DEFAULT_STUN_HOSTS {
            if let Ok(mut addrs) = tokio::net::lookup_host(*host).await {
                if let Some(addr) = addrs.find(|a| a.is_ipv4()) {
                    let _ = self.socket.send_to(&req, addr).await;
                }
            }
        }
    }

    fn send_control(&mut self, msg: &ControlMessage) {
        let Some(cid) = self.control_ch else { return };
        if let Some(mut ch) = self.rtc.channel(cid) {
            if let Ok(json) = serde_json::to_string(msg) {
                let _ = ch.write(false, json.as_bytes());
            }
        }
    }

    fn send_signal_inband_or_tailcat(&mut self, msg: SignalingMessage) -> Option<SignalingMessage> {
        if self.control_open {
            if let Some(sig) = RtcSignal::from_signaling(msg.clone()) {
                self.send_control(&ControlMessage::RtcSignal { signal: sig });
                return None;
            }
        }
        Some(msg)
    }

    async fn setup_host_session(&mut self) -> Result<()> {
        let hello = SignalingMessage::Hello {
            version: PROTOCOL_VERSION,
            peer_id: self.cfg.role.peer_id(),
            display_name: self.cfg.display_name.clone(),
            platform: self.cfg.platform,
        };
        let _ = self.signaling.send(&hello).await;

        if self.cfg.role == Role::Host {
            let ice_msg = SignalingMessage::IceServers {
                ice_servers: self.cfg.ice_servers.clone(),
            };
            let _ = self.signaling.send(&ice_msg).await;

            let mut sdp = self.rtc.sdp_api();
            if self.audio_mid.is_none() {
                self.audio_mid = Some(sdp.add_media(MediaKind::Audio, Direction::SendRecv, None, None, None));
            }
            if self.avatar_ch.is_none() {
                self.avatar_ch = Some(sdp.add_channel_with_config(ChannelConfig {
                    label: "avatar".into(),
                    ordered: false,
                    reliability: Reliability::MaxRetransmits { retransmits: 0 },
                    ..Default::default()
                }));
            }
            if self.control_ch.is_none() {
                self.control_ch = Some(sdp.add_channel_with_config(ChannelConfig {
                    label: "control".into(),
                    ordered: true,
                    ..Default::default()
                }));
            }
            if let Some((offer, pending)) = sdp.apply() {
                self.pending_offer = Some(pending);
                self.making_offer = true;
                let msg = SignalingMessage::Sdp {
                    sdp_type: SdpType::Offer,
                    sdp: offer.to_sdp_string(),
                };
                self.making_offer = false;
                if let Some(out) = self.send_signal_inband_or_tailcat(msg) {
                    let _ = self.signaling.send(&out).await;
                }
            }
        }
        Ok(())
    }

    async fn handle_signaling_msg(&mut self, msg: SignalingMessage) {
        match msg {
            SignalingMessage::Hello { display_name, .. } => {
                let _ = self
                    .ev_tx
                    .send(WebRtcEvent::Status(format!("Signaling peer: {display_name}")))
                    .await;
            }
            SignalingMessage::IceServers { .. } => {}
            SignalingMessage::Sdp { sdp_type, sdp } => match sdp_type {
                SdpType::Offer => {
                    let offer_collision = self.making_offer || self.pending_offer.is_some();
                    let polite = self.cfg.role == Role::Guest;
                    self.ignore_offer = !polite && offer_collision;
                    if self.ignore_offer {
                        return;
                    }
                    if polite && offer_collision {
                        self.pending_offer = None;
                    }
                    let Ok(parsed) = SdpOffer::from_sdp_string(&sdp) else {
                        log::warn!("failed parsing remote SDP offer");
                        return;
                    };
                    match self.rtc.sdp_api().accept_offer(parsed) {
                        Ok(answer) => {
                            let reply = SignalingMessage::Sdp {
                                sdp_type: SdpType::Answer,
                                sdp: answer.to_sdp_string(),
                            };
                            if let Some(out) = self.send_signal_inband_or_tailcat(reply) {
                                let _ = self.signaling.send(&out).await;
                            }
                        }
                        Err(e) => {
                            log::warn!("accept_offer failed: {e}");
                        }
                    }
                }
                SdpType::Answer => {
                    let Some(pending) = self.pending_offer.take() else {
                        return;
                    };
                    let Ok(parsed) = SdpAnswer::from_sdp_string(&sdp) else {
                        log::warn!("failed parsing remote SDP answer");
                        return;
                    };
                    if let Err(e) = self.rtc.sdp_api().accept_answer(pending, parsed) {
                        log::warn!("accept_answer failed: {e}");
                    }
                }
            },
            SignalingMessage::Ice { candidate, .. } => {
                if self.ignore_offer || candidate.is_empty() {
                    return;
                }
                if let Ok(c) = Candidate::from_sdp_string(&candidate) {
                    self.rtc.add_remote_candidate(c);
                }
            }
            SignalingMessage::Bye { reason } => {
                let _ = self
                    .ev_tx
                    .send(WebRtcEvent::Status(
                        reason
                            .map(|r| format!("Peer left ({r})"))
                            .unwrap_or_else(|| "Peer left".into()),
                    ))
                    .await;
            }
        }
    }

    async fn drain_outputs(&mut self) -> Instant {
        let mut deferred_signals = Vec::new();
        let timeout = loop {
            match self.rtc.poll_output() {
                Ok(Output::Timeout(t)) => break t,
                Ok(Output::Transmit(tx)) => {
                    let _ = self.socket.send_to(&tx.contents, tx.destination).await;
                }
                Ok(Output::Event(ev)) => {
                    self.handle_rtc_event(ev, &mut deferred_signals).await;
                }
                Err(e) => {
                    log::warn!("str0m poll_output error: {e}");
                    break Instant::now() + Duration::from_millis(50);
                }
            }
        };
        for sig in deferred_signals {
            if let Some(out) = self.send_signal_inband_or_tailcat(sig) {
                let _ = self.signaling.send(&out).await;
            }
        }
        if self.need_keyframe {
            if let Some(mid) = self.video_rx_mid {
                if let Some(mut writer) = self.rtc.writer(mid) {
                    if writer.is_request_keyframe_possible(KeyframeRequestKind::Pli) {
                        let _ = writer.request_keyframe(None, KeyframeRequestKind::Pli);
                        self.need_keyframe = false;
                    }
                }
            }
        }
        timeout
    }

    async fn handle_rtc_event(&mut self, ev: Event, _deferred: &mut Vec<SignalingMessage>) {
        match ev {
            Event::Connected => {
                let _ = self
                    .ev_tx
                    .send(WebRtcEvent::ConnectionState("connected".into()))
                    .await;
                let _ = self
                    .ev_tx
                    .send(WebRtcEvent::Status("WebRTC: connected".into()))
                    .await;
            }
            Event::IceConnectionStateChange(state) => {
                let label = match state {
                    IceConnectionState::New => "new",
                    IceConnectionState::Checking => "connecting",
                    IceConnectionState::Connected => "connected",
                    IceConnectionState::Completed => "connected",
                    IceConnectionState::Disconnected => "disconnected",
                };
                let _ = self
                    .ev_tx
                    .send(WebRtcEvent::ConnectionState(label.into()))
                    .await;
            }
            Event::MediaAdded(added) => match added.kind {
                MediaKind::Audio => {
                    if self.audio_mid.is_none() {
                        self.audio_mid = Some(added.mid);
                    }
                }
                MediaKind::Video => {
                    self.video_rx_mid = Some(added.mid);
                    self.need_keyframe = true;
                }
            },
            Event::MediaChanged(ch) => {
                if self.video_rx_mid == Some(ch.mid)
                    && matches!(ch.direction, Direction::Inactive | Direction::SendOnly)
                {
                    self.video_rx_mid = None;
                    let _ = self.ev_tx.send(WebRtcEvent::VideoEnded).await;
                }
            }
            Event::MediaData(data) => {
                if Some(data.mid) == self.audio_mid || data.params.spec().codec.is_audio() {
                    let _ = self.ev_tx.try_send(WebRtcEvent::RemoteOpus(data.data.to_vec()));
                } else if data.params.spec().codec.is_video() {
                    let mut au = Vec::with_capacity(data.data.len() + 64);
                    let mut nal_buf = Vec::with_capacity(data.data.len() + 4);
                    ensure_annex_b(&data.data, &mut nal_buf);
                    if contains_nal_type(&nal_buf, 7) {
                        self.cached_sps = Some(nal_buf.clone());
                    }
                    if contains_nal_type(&nal_buf, 8) {
                        self.cached_pps = Some(nal_buf.clone());
                    }
                    let is_idr = contains_nal_type(&nal_buf, 5);
                    if is_idr && !contains_nal_type(&nal_buf, 7) {
                        if let Some(ref sps) = self.cached_sps {
                            au.extend_from_slice(sps);
                        }
                        if let Some(ref pps) = self.cached_pps {
                            if self.cached_sps.as_ref() != Some(pps) {
                                au.extend_from_slice(pps);
                            }
                        }
                    }
                    au.extend_from_slice(&nal_buf);
                    let pts_us = (data.time.numer() as u128 * 1_000_000u128
                        / data.time.denom().max(1) as u128) as u64;
                    let _ = self.ev_tx.try_send(WebRtcEvent::VideoAccessUnit {
                        pts_us,
                        keyframe: is_idr,
                        data: au,
                    });
                }
            }
            Event::ChannelOpen(cid, label) => {
                if label == "avatar" {
                    self.avatar_ch = Some(cid);
                } else if label == "control" {
                    self.control_ch = Some(cid);
                    self.control_open = true;
                    self.send_control(&ControlMessage::PeerInfo {
                        peer_id: self.cfg.role.peer_id(),
                        display_name: self.cfg.display_name.clone(),
                        platform: self.cfg.platform,
                        seat_index: Some(self.cfg.role.peer_id()),
                    });
                    self.send_screen_limits();
                }
            }
            Event::ChannelClose(cid) => {
                if self.control_ch == Some(cid) {
                    self.control_open = false;
                }
            }
            Event::ChannelData(cd) => {
                if self.avatar_ch == Some(cd.id) && cd.binary {
                    let recv_ms = self.start_instant.elapsed().as_millis() as u64;
                    let _ = self.ev_tx.try_send(WebRtcEvent::AvatarPacket {
                        recv_ms,
                        bytes: cd.data,
                    });
                } else if self.control_ch == Some(cd.id) {
                    if let Ok(text) = std::str::from_utf8(&cd.data) {
                        if let Ok(msg) = serde_json::from_str::<ControlMessage>(text) {
                            if let ControlMessage::RtcSignal { signal } = msg {
                                self.handle_signaling_msg(signal.into_signaling()).await;
                                return;
                            }
                            let _ = self.ev_tx.send(WebRtcEvent::Control(msg)).await;
                        }
                    }
                }
            }
            Event::KeyframeRequest(_) => {}
            _ => {}
        }
    }

    fn send_screen_limits(&mut self) {
        self.last_limits_tx = Instant::now();
        self.send_control(&ControlMessage::ScreenLimits {
            peer_id: self.cfg.role.peer_id(),
            max_pixels: 1920 * 1080,
            max_fps: 30,
        });
    }

    async fn run(
        mut self,
        mut sig_rx: mpsc::Receiver<SignalingEvent>,
        mut cmd_rx: mpsc::Receiver<WebRtcCommand>,
    ) -> Result<()> {
        self.send_stun_probes().await;
        let mut udp_buf = vec![0u8; 65536];
        let mut connected_once = false;

        loop {
            if self.control_open
                && self.video_rx_mid.is_some()
                && self.last_limits_tx.elapsed() >= Duration::from_secs(5)
            {
                self.send_screen_limits();
            }

            let timeout = self.drain_outputs().await;
            if !self.rtc.is_alive() {
                break;
            }
            let sleep_dur = timeout.saturating_duration_since(Instant::now());

            tokio::select! {
                _ = tokio::time::sleep(sleep_dur) => {
                    let _ = self.rtc.handle_input(Input::Timeout(Instant::now()));
                }
                res = self.socket.recv_from(&mut udp_buf) => {
                    if let Ok((n, src)) = res {
                        let pkt = &udp_buf[..n];
                        if !self.cfg.loopback_only && is_stun_packet(pkt) {
                            if let Some(srflx) = parse_xor_mapped_address(pkt, Some(self.stun_tx_id)) {
                                if let Some(base) = self.local_addrs.first().copied() {
                                    if let Ok(c) = Candidate::server_reflexive(srflx, base, "udp") {
                                        self.rtc.add_local_candidate(c);
                                    }
                                }
                            }
                        }
                        let dst = self.local_addrs.first().copied()
                            .unwrap_or_else(|| SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), self.local_port));
                        if let Ok(contents) = pkt.try_into() {
                            let recv = Receive {
                                proto: Protocol::Udp,
                                source: src,
                                destination: dst,
                                contents,
                            };
                            let input = Input::Receive(Instant::now(), recv);
                            if self.rtc.accepts(&input) {
                                let _ = self.rtc.handle_input(input);
                            }
                        }
                    }
                }
                maybe_sig = sig_rx.recv() => {
                    let Some(ev) = maybe_sig else { break; };
                    match ev {
                        SignalingEvent::Status(s) => {
                            let _ = self.ev_tx.send(WebRtcEvent::Status(s)).await;
                        }
                        SignalingEvent::PeerConnected => {
                            if !connected_once || self.cfg.role == Role::Host {
                                connected_once = true;
                                let _ = self.setup_host_session().await;
                            }
                        }
                        SignalingEvent::Message(msg) => {
                            self.handle_signaling_msg(msg).await;
                        }
                        SignalingEvent::PeerDisconnected(r) => {
                            let _ = self.ev_tx.send(WebRtcEvent::Status(r)).await;
                        }
                        SignalingEvent::Error(e) => {
                            let _ = self.ev_tx.send(WebRtcEvent::Status(e)).await;
                        }
                    }
                }
                maybe_cmd = cmd_rx.recv() => {
                    let Some(cmd) = maybe_cmd else { break; };
                    match cmd {
                        WebRtcCommand::SendControl(msg) => {
                            self.send_control(&msg);
                        }
                        WebRtcCommand::SendAvatar(bytes) => {
                            if let Some(cid) = self.avatar_ch {
                                if let Some(mut ch) = self.rtc.channel(cid) {
                                    let _ = ch.write(true, &bytes);
                                }
                            }
                        }
                        WebRtcCommand::SendOpus(opus) => {
                            if let Some(mid) = self.audio_mid {
                                let pt = self.rtc.codec_config().find(|p| p.spec().codec.is_audio()).map(|p| p.pt());
                                if let (Some(pt), Some(writer)) = (pt, self.rtc.writer(mid)) {
                                    let ts = self.audio_rtp_seq * 960;
                                    self.audio_rtp_seq += 1;
                                    let _ = writer.write(pt, Instant::now(), MediaTime::from_90khz(ts * 90_000 / 48_000), opus);
                                }
                            }
                        }
                        WebRtcCommand::AddVideoSendTrack => {
                            let mut sdp = self.rtc.sdp_api();
                            self.video_tx_mid = Some(sdp.add_media(MediaKind::Video, Direction::SendOnly, None, None, None));
                            if let Some((offer, pending)) = sdp.apply() {
                                self.pending_offer = Some(pending);
                                let msg = SignalingMessage::Sdp {
                                    sdp_type: SdpType::Offer,
                                    sdp: offer.to_sdp_string(),
                                };
                                if let Some(out) = self.send_signal_inband_or_tailcat(msg) {
                                    let _ = self.signaling.send(&out).await;
                                }
                            }
                        }
                        WebRtcCommand::SendVideoAu { pts_90k, data } => {
                            if let Some(mid) = self.video_tx_mid {
                                let pt = self.rtc.codec_config().find(|p| p.spec().codec.is_video()).map(|p| p.pt());
                                if let (Some(pt), Some(writer)) = (pt, self.rtc.writer(mid)) {
                                    let _ = writer.write(pt, Instant::now(), MediaTime::from_90khz(pts_90k), data);
                                }
                            }
                        }
                        WebRtcCommand::RequestKeyframe => {
                            self.need_keyframe = true;
                        }
                        WebRtcCommand::Close => {
                            let _ = self.rtc.close();
                            break;
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signaling::ChannelSignalingHandle;
    use vr_lobby_proto::{
        encode_avatar_packet, pack_blink_flags, AvatarPacket, LobbyLayout, AVATAR_FLAG_HAS_EYE_GAZE,
    };

    #[tokio::test]
    async fn loopback_webrtc_exchanges_control_avatar_opus_and_renegotiates_video() {
        let (h_sig_tx, h_sig_rx) = mpsc::channel(64);
        let (g_sig_tx, g_sig_rx) = mpsc::channel(64);
        let h_sig = Arc::new(SignalingHandle::Channel(ChannelSignalingHandle::from_tx(
            g_sig_tx.clone(),
        )));
        let g_sig = Arc::new(SignalingHandle::Channel(ChannelSignalingHandle::from_tx(
            h_sig_tx.clone(),
        )));

        let (h_ev_tx, mut h_ev_rx) = mpsc::channel(128);
        let (g_ev_tx, mut g_ev_rx) = mpsc::channel(128);

        let mut h_cfg = WebRtcConfig::new(Role::Host, "Host".into());
        h_cfg.loopback_only = true;
        let mut g_cfg = WebRtcConfig::new(Role::Guest, "Guest".into());
        g_cfg.loopback_only = true;

        let h_peer = spawn_webrtc_peer(h_cfg, h_sig, h_sig_rx, h_ev_tx)
            .await
            .unwrap();
        let g_peer = spawn_webrtc_peer(g_cfg, g_sig, g_sig_rx, g_ev_tx)
            .await
            .unwrap();

        g_sig_tx.send(SignalingEvent::PeerConnected).await.unwrap();
        h_sig_tx.send(SignalingEvent::PeerConnected).await.unwrap();

        // Wait for both peers to connect and open control channel.
        let mut g_got_peer_info = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline && !g_got_peer_info {
            tokio::select! {
                Some(ev) = g_ev_rx.recv() => {
                    if let WebRtcEvent::Control(ControlMessage::PeerInfo { display_name, .. }) = ev {
                        assert_eq!(display_name, "Host");
                        g_got_peer_info = true;
                    }
                }
                Some(_) = h_ev_rx.recv() => {}
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        assert!(g_got_peer_info, "guest should receive host PeerInfo over control DC");

        // Exchange avatar packet + control message + renegotiate video sendonly track over rtc_signal.
        let pkt = encode_avatar_packet(&AvatarPacket {
            peer_id: 0,
            flags: AVATAR_FLAG_HAS_EYE_GAZE,
            seq: 7,
            media_ts_ms: 233,
            delta_pos_mm: [10, 20, 30],
            delta_rot_quat: [0.0, 0.0, 0.0, 1.0],
            eye_gaze: [0, 0],
            blink_flags: pack_blink_flags(false, false, 1.0),
            arkit52: None,
            hands: None,
        })
        .unwrap();
        h_peer.try_send_avatar(pkt.clone());
        h_peer
            .send_control(ControlMessage::LayoutChange {
                layout: LobbyLayout::Conversational,
            })
            .await;
        h_peer.try_send_opus(vec![0xF8, 0xFF, 0xFE]); // valid Opus silence TOC packet
        let _ = h_peer.cmd_tx.send(WebRtcCommand::AddVideoSendTrack).await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        let _ = h_peer
            .cmd_tx
            .send(WebRtcCommand::SendVideoAu {
                pts_90k: 3000,
                data: vec![0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80, 0, 0, 0, 1, 0x65, 0x88, 0x84, 0x00, 0x10],
            })
            .await;

        let mut got_avatar = false;
        let mut got_layout = false;
        let mut got_opus = false;
        let mut got_video = false;
        let deadline2 = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline2 && !(got_avatar && got_layout && got_opus && got_video) {
            tokio::select! {
                Some(ev) = g_ev_rx.recv() => match ev {
                    WebRtcEvent::AvatarPacket { bytes, .. } => {
                        assert_eq!(bytes, pkt);
                        got_avatar = true;
                    }
                    WebRtcEvent::Control(ControlMessage::LayoutChange { layout }) => {
                        assert_eq!(layout, LobbyLayout::Conversational);
                        got_layout = true;
                    }
                    WebRtcEvent::RemoteOpus(d) if !d.is_empty() => {
                        got_opus = true;
                    }
                    WebRtcEvent::VideoAccessUnit { data, .. } if !data.is_empty() => {
                        got_video = true;
                    }
                    _ => {}
                },
                Some(_) = h_ev_rx.recv() => {}
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        assert!(got_avatar, "avatar packet received");
        assert!(got_layout, "layout control message received");
        assert!(got_opus, "opus audio packet received");
        assert!(got_video, "renegotiated H.264 video AU received");

        h_peer.close().await;
        g_peer.close().await;
    }

    #[test]
    fn annex_b_and_nal_detection() {
        let mut out = Vec::new();
        ensure_annex_b(&[0x67, 0x42, 0xe0, 0x28], &mut out);
        assert_eq!(out, vec![0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x28]);
        assert!(contains_nal_type(&out, 7));
        assert!(!contains_nal_type(&out, 5));
    }
}
