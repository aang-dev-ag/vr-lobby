//! Async `str0m` WebRTC peer driver supporting:
//! - Host (`peer_id=0`) offerer / Guest (`peer_id=1`) polite answerer
//! - `"avatar"` unreliable/unordered DataChannel + `"control"` reliable DataChannel
//! - In-band renegotiation over `"control"` (`ControlMessage::RtcSignal`)
//! - 48 kHz mono Opus send/receive
//! - H.264 video receive (Windows -> Frame) with Annex-B framing, SPS/PPS caching, and PLI

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use str0m::channel::{ChannelConfig, ChannelId, Reliability};
use str0m::change::{SdpAnswer, SdpOffer, SdpPendingOffer};
use str0m::format::{Codec, PayloadParams};
use str0m::media::{Direction, KeyframeRequestKind, MediaKind, MediaTime, Mid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;
use vr_lobby_proto::{
    decode_world_asset_chunk, parse_control_message, serialize_world_message, ControlMessage,
    IceServer, IceUrls, ParsedControl, Platform, RtcSignal, SdpType, SignalingMessage,
    WorldMessage, PROTOCOL_VERSION, WORLD_ASSETS_CHANNEL, WORLD_CHANNEL, WORLD_MAX_MESSAGE_BYTES,
    WORLD_STATE_CHANNEL,
};

use crate::signaling::{SignalingEvent, SignalingHandle};
use crate::store::Role;
use crate::stun::{build_binding_request, is_stun_packet, parse_xor_mapped_address};

pub const DEFAULT_STUN_HOSTS: &[&str] = &["stun.cloudflare.com:3478", "stun.l.google.com:19302"];
/// Low-water mark matching `ASSETS_LOW_WATER_BYTES` in `web/src/world/assets/assetTransfer.ts`.
pub const WORLD_ASSETS_LOW_WATER_BYTES: usize = 32 * 1024;
/// Headroom above the 128 KiB `world-assets` high-water mark so control/avatar traffic and one
/// in-flight chunk fit without `str0m` rejecting writes.
const SCTP_MAX_BUFFERED_AMOUNT_BYTES: usize = 256 * 1024;
/// Maximum queued lossy media/state commands before hot frames are dropped.
const MAX_LOSSY_PENDING_CMDS: usize = 128;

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
    KeyframeRequested,
    WorldOpen,
    WorldClose,
    WorldAssetsOpen,
    WorldAssetsClose,
    WorldAssetChunk(Vec<u8>),
    WorldAssetsDrained {
        buffered_bytes: usize,
    },
    WorldRawJson(String),
    WorldStateRaw {
        recv_ms: u64,
        bytes: Vec<u8>,
    },
    ProtocolNotice {
        key: String,
        active: bool,
        title: String,
        detail: String,
    },
}

#[derive(Debug)]
pub enum WebRtcCommand {
    SendControl(ControlMessage),
    SendAvatar(Vec<u8>),
    SendOpus(Vec<u8>),
    SendWorld(Box<WorldMessage>),
    SendWorldState(Vec<u8>),
    SendWorldAssetChunk(Vec<u8>),
    SetScreenLimits {
        max_pixels: u32,
        max_fps: u32,
    },
    StartVideoSendTrack,
    StopVideoSendTrack,
    SendVideoAu {
        pts_90k: u64,
        keyframe: bool,
        data: Vec<u8>,
    },
    RequestKeyframe,
    Close,
}

pub struct WebRtcHandle {
    pub cmd_tx: mpsc::UnboundedSender<WebRtcCommand>,
    lossy_pending: Arc<AtomicUsize>,
    world_assets_buffered: Arc<AtomicUsize>,
    world_assets_queued: Arc<AtomicUsize>,
}

impl WebRtcHandle {
    fn try_send_lossy(&self, cmd: WebRtcCommand) {
        if self
            .lossy_pending
            .try_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < MAX_LOSSY_PENDING_CMDS).then_some(n + 1)
            })
            .is_err()
        {
            return;
        }
        if self.cmd_tx.send(cmd).is_err() {
            self.lossy_pending.fetch_sub(1, Ordering::AcqRel);
        }
    }

    pub async fn send_control(&self, msg: ControlMessage) {
        let _ = self.cmd_tx.send(WebRtcCommand::SendControl(msg));
    }

    pub fn try_send_avatar(&self, bytes: Vec<u8>) {
        self.try_send_lossy(WebRtcCommand::SendAvatar(bytes));
    }

    pub fn try_send_opus(&self, bytes: Vec<u8>) {
        self.try_send_lossy(WebRtcCommand::SendOpus(bytes));
    }

    pub async fn send_world(&self, msg: WorldMessage) {
        let _ = self.cmd_tx.send(WebRtcCommand::SendWorld(Box::new(msg)));
    }

    pub fn try_send_world_state(&self, bytes: Vec<u8>) {
        self.try_send_lossy(WebRtcCommand::SendWorldState(bytes));
    }

    pub fn try_send_world_asset_chunk(&self, bytes: Vec<u8>) -> bool {
        let len = bytes.len();
        self.world_assets_queued.fetch_add(len, Ordering::AcqRel);
        if self
            .cmd_tx
            .send(WebRtcCommand::SendWorldAssetChunk(bytes))
            .is_ok()
        {
            true
        } else {
            self.world_assets_queued.fetch_sub(len, Ordering::AcqRel);
            false
        }
    }

    pub fn world_assets_buffered_bytes(&self) -> usize {
        self.world_assets_buffered
            .load(Ordering::Acquire)
            .saturating_add(self.world_assets_queued.load(Ordering::Acquire))
    }

    pub async fn set_screen_limits(&self, max_pixels: u32, max_fps: u32) {
        let _ = self.cmd_tx.send(WebRtcCommand::SetScreenLimits {
            max_pixels,
            max_fps,
        });
    }

    pub async fn start_video_send_track(&self) {
        let _ = self.cmd_tx.send(WebRtcCommand::StartVideoSendTrack);
    }

    pub async fn stop_video_send_track(&self) {
        let _ = self.cmd_tx.send(WebRtcCommand::StopVideoSendTrack);
    }

    pub fn try_send_video_au(&self, pts_90k: u64, keyframe: bool, data: Vec<u8>) {
        self.try_send_lossy(WebRtcCommand::SendVideoAu {
            pts_90k,
            keyframe,
            data,
        });
    }

    pub async fn request_keyframe(&self) {
        let _ = self.cmd_tx.send(WebRtcCommand::RequestKeyframe);
    }

    pub async fn close(&self) {
        let _ = self.cmd_tx.send(WebRtcCommand::Close);
    }
}

fn extract_nal_units(annex_b: &[u8], target_type: u8) -> Option<Vec<u8>> {
    let mut starts: Vec<(usize, usize)> = Vec::new();
    let mut i = 0;
    while i + 3 < annex_b.len() {
        if annex_b[i] == 0 && annex_b[i + 1] == 0 {
            if annex_b[i + 2] == 1 {
                starts.push((i, i + 3));
                i += 4;
                continue;
            }
            if i + 4 < annex_b.len() && annex_b[i + 2] == 0 && annex_b[i + 3] == 1 {
                starts.push((i, i + 4));
                i += 5;
                continue;
            }
        }
        i += 1;
    }
    let mut out = Vec::new();
    for (idx, &(sc_pos, nal_pos)) in starts.iter().enumerate() {
        if nal_pos < annex_b.len() && (annex_b[nal_pos] & 0x1f) == target_type {
            let end = starts.get(idx + 1).map_or(annex_b.len(), |s| s.0);
            out.extend_from_slice(&annex_b[sc_pos..end]);
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Extracts `(profile_idc, constraint_flags)` from the first H.264 SPS (NAL type 7).
fn extract_h264_sps_profile(annex_b: &[u8]) -> Option<(u8, u8)> {
    let mut i = 0;
    while i + 3 < annex_b.len() {
        let nal_pos = if annex_b[i] == 0 && annex_b[i + 1] == 0 && annex_b[i + 2] == 1 {
            Some(i + 3)
        } else if i + 4 < annex_b.len()
            && annex_b[i] == 0
            && annex_b[i + 1] == 0
            && annex_b[i + 2] == 0
            && annex_b[i + 3] == 1
        {
            Some(i + 4)
        } else {
            None
        };
        if let Some(pos) = nal_pos {
            if pos + 2 < annex_b.len() && (annex_b[pos] & 0x1f) == 7 {
                return Some((annex_b[pos + 1], annex_b[pos + 2]));
            }
            i = pos + 1;
            continue;
        }
        i += 1;
    }
    None
}

fn preferred_profile_prefix(sps_profile: Option<(u8, u8)>) -> u32 {
    match sps_profile {
        Some((0x64, _)) => 0x6400, // High Profile
        Some((0x4d, _)) => 0x4d00, // Main Profile
        Some((0x42, flags)) if (flags & 0x40) != 0 => 0x42e0, // Constrained Baseline
        Some((0x42, _)) => 0x4200, // Baseline
        None => 0x42e0,            // Default: Constrained Baseline (Steam UI encoder)
        _ => 0x6400,
    }
}

fn select_h264_tx_params<'a>(
    params: impl Iterator<Item = &'a PayloadParams>,
    sps_profile: Option<(u8, u8)>,
) -> Option<&'a PayloadParams> {
    let want_prefix = preferred_profile_prefix(sps_profile);
    let mut pkt1_any: Option<&'a PayloadParams> = None;
    let mut h264_any: Option<&'a PayloadParams> = None;
    let mut video_any: Option<&'a PayloadParams> = None;

    for p in params {
        let spec = p.spec();
        if !spec.codec.is_video() {
            continue;
        }
        if video_any.is_none() {
            video_any = Some(p);
        }
        if spec.codec == Codec::H264 {
            if h264_any.is_none() {
                h264_any = Some(p);
            }
            if spec.format.packetization_mode == Some(1) {
                if spec
                    .format
                    .profile_level_id
                    .is_some_and(|id| (id >> 8) == want_prefix)
                {
                    return Some(p);
                }
                if pkt1_any.is_none() {
                    pkt1_any = Some(p);
                }
            }
        }
    }

    pkt1_any.or(h264_any).or(video_any)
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
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel::<WebRtcCommand>();
    let lossy_pending = Arc::new(AtomicUsize::new(0));
    let world_assets_buffered = Arc::new(AtomicUsize::new(0));
    let world_assets_queued = Arc::new(AtomicUsize::new(0));

    let task_handle = WebRtcTask::new(
        cfg,
        signaling,
        socket,
        local_bound,
        ev_tx,
        Arc::clone(&lossy_pending),
        Arc::clone(&world_assets_buffered),
        Arc::clone(&world_assets_queued),
    );
    tokio::spawn(async move {
        if let Err(err) = task_handle.run(sig_rx, cmd_rx).await {
            log::error!("WebRTC task exited with error: {err:#}");
        }
    });
    Ok(WebRtcHandle {
        cmd_tx,
        lossy_pending,
        world_assets_buffered,
        world_assets_queued,
    })
}

struct WebRtcTask {
    cfg: WebRtcConfig,
    signaling: Arc<SignalingHandle>,
    socket: UdpSocket,
    local_port: u16,
    local_addrs: Vec<SocketAddr>,
    rtc: Rtc,
    ev_tx: mpsc::Sender<WebRtcEvent>,
    lossy_pending: Arc<AtomicUsize>,
    start_instant: Instant,
    audio_mid: Option<Mid>,
    video_rx_mid: Option<Mid>,
    video_tx_mid: Option<Mid>,
    desired_video_tx: bool,
    avatar_ch: Option<ChannelId>,
    control_ch: Option<ChannelId>,
    control_open: bool,
    world_ch: Option<ChannelId>,
    world_open: bool,
    world_state_ch: Option<ChannelId>,
    world_assets_ch: Option<ChannelId>,
    world_assets_open: bool,
    world_assets_buffered: Arc<AtomicUsize>,
    world_assets_queued: Arc<AtomicUsize>,
    last_world_assets_buffered: usize,
    screen_limits: (u32, u32),
    pending_offer: Option<SdpPendingOffer>,
    making_offer: bool,
    ignore_offer: bool,
    audio_rtp_seq: u64,
    cached_sps: Option<Vec<u8>>,
    cached_pps: Option<Vec<u8>>,
    last_tx_h264_profile: Option<(u8, u8)>,
    cached_tx_sps: Option<Vec<u8>>,
    cached_tx_pps: Option<Vec<u8>>,
    need_keyframe: bool,
    last_limits_tx: Instant,
    stun_tx_id: [u8; 12],
}

impl WebRtcTask {
    #[allow(clippy::too_many_arguments)]
    fn new(
        cfg: WebRtcConfig,
        signaling: Arc<SignalingHandle>,
        socket: UdpSocket,
        local_bound: SocketAddr,
        ev_tx: mpsc::Sender<WebRtcEvent>,
        lossy_pending: Arc<AtomicUsize>,
        world_assets_buffered: Arc<AtomicUsize>,
        world_assets_queued: Arc<AtomicUsize>,
    ) -> Self {
        let now = Instant::now();
        let mut rtc_cfg = Rtc::builder()
            .set_crypto_provider(Arc::new(str0m::crypto::from_feature_flags()))
            .set_sctp_max_buffered_amount(SCTP_MAX_BUFFERED_AMOUNT_BYTES);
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
            lossy_pending,
            start_instant: now,
            audio_mid: None,
            video_rx_mid: None,
            video_tx_mid: None,
            desired_video_tx: false,
            avatar_ch: None,
            control_ch: None,
            control_open: false,
            world_ch: None,
            world_open: false,
            world_state_ch: None,
            world_assets_ch: None,
            world_assets_open: false,
            world_assets_buffered,
            world_assets_queued,
            last_world_assets_buffered: 0,
            screen_limits: (1920 * 1080, 30),
            pending_offer: None,
            making_offer: false,
            ignore_offer: false,
            audio_rtp_seq: 0,
            cached_sps: None,
            cached_pps: None,
            last_tx_h264_profile: None,
            cached_tx_sps: None,
            cached_tx_pps: None,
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
            if self.world_ch.is_none() {
                self.world_ch = Some(sdp.add_channel_with_config(ChannelConfig {
                    label: WORLD_CHANNEL.into(),
                    ordered: true,
                    ..Default::default()
                }));
            }
            if self.world_state_ch.is_none() {
                self.world_state_ch = Some(sdp.add_channel_with_config(ChannelConfig {
                    label: WORLD_STATE_CHANNEL.into(),
                    ordered: false,
                    reliability: Reliability::MaxRetransmits { retransmits: 0 },
                    ..Default::default()
                }));
            }
            if self.world_assets_ch.is_none() {
                self.world_assets_ch = Some(sdp.add_channel_with_config(ChannelConfig {
                    label: WORLD_ASSETS_CHANNEL.into(),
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

    async fn sync_video_tx_track(&mut self) {
        if !self.control_open || self.pending_offer.is_some() {
            return;
        }
        if self.desired_video_tx && self.video_tx_mid.is_none() {
            let mut sdp = self.rtc.sdp_api();
            let mid = sdp.add_media(MediaKind::Video, Direction::SendOnly, None, None, None);
            if let Some((offer, pending)) = sdp.apply() {
                self.video_tx_mid = Some(mid);
                self.pending_offer = Some(pending);
                let msg = SignalingMessage::Sdp {
                    sdp_type: SdpType::Offer,
                    sdp: offer.to_sdp_string(),
                };
                if let Some(out) = self.send_signal_inband_or_tailcat(msg) {
                    let _ = self.signaling.send(&out).await;
                }
            }
        } else if !self.desired_video_tx {
            if let Some(mid) = self.video_tx_mid.take() {
                let mut sdp = self.rtc.sdp_api();
                sdp.stop_media(mid);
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
        }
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
                            self.sync_video_tx_track().await;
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
                    } else {
                        if self.desired_video_tx && self.video_tx_mid.is_some() {
                            let _ = self.ev_tx.try_send(WebRtcEvent::KeyframeRequested);
                        }
                        self.sync_video_tx_track().await;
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
        if self.world_assets_open {
            self.sync_world_assets_buffered(false);
        }
        timeout
    }

    fn sync_world_assets_buffered(&mut self, force_emit: bool) {
        let buffered_bytes = self
            .world_assets_ch
            .and_then(|cid| self.rtc.channel(cid))
            .map(|mut ch| ch.buffered_amount())
            .unwrap_or(0);
        let prev = self.last_world_assets_buffered;
        self.world_assets_buffered
            .store(buffered_bytes, Ordering::Release);
        self.last_world_assets_buffered = buffered_bytes;
        if force_emit || buffered_bytes < prev {
            let _ = self
                .ev_tx
                .try_send(WebRtcEvent::WorldAssetsDrained { buffered_bytes });
        }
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
                    if matches!(added.direction, Direction::RecvOnly | Direction::SendRecv)
                        && Some(added.mid) != self.video_tx_mid
                    {
                        self.video_rx_mid = Some(added.mid);
                        self.need_keyframe = true;
                    }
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
                    if let Some(sps) = extract_nal_units(&nal_buf, 7) {
                        self.cached_sps = Some(sps);
                    }
                    if let Some(pps) = extract_nal_units(&nal_buf, 8) {
                        self.cached_pps = Some(pps);
                    }
                    let is_idr = contains_nal_type(&nal_buf, 5);
                    if is_idr && !contains_nal_type(&nal_buf, 7) {
                        if let Some(ref sps) = self.cached_sps {
                            au.extend_from_slice(sps);
                        }
                        if let Some(ref pps) = self.cached_pps {
                            au.extend_from_slice(pps);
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
                    self.sync_video_tx_track().await;
                } else if label == WORLD_CHANNEL {
                    self.world_ch = Some(cid);
                    if !self.world_open {
                        self.world_open = true;
                        let _ = self.ev_tx.send(WebRtcEvent::WorldOpen).await;
                    }
                } else if label == WORLD_STATE_CHANNEL {
                    self.world_state_ch = Some(cid);
                } else if label == WORLD_ASSETS_CHANNEL {
                    self.world_assets_ch = Some(cid);
                    if let Some(mut ch) = self.rtc.channel(cid) {
                        ch.set_buffered_amount_low_threshold(WORLD_ASSETS_LOW_WATER_BYTES);
                    }
                    if !self.world_assets_open {
                        self.world_assets_open = true;
                        let _ = self.ev_tx.send(WebRtcEvent::WorldAssetsOpen).await;
                    }
                } else {
                    log::warn!("Unknown DataChannel opened: '{label}'");
                    let _ = self
                        .ev_tx
                        .send(WebRtcEvent::ProtocolNotice {
                            key: format!("dc:{label}"),
                            active: true,
                            title: format!("DATA CHANNEL '{label}'"),
                            detail: "UNSUPPORTED CHANNEL - IMPLEMENT IN FRAME".into(),
                        })
                        .await;
                }
            }
            Event::ChannelClose(cid) => {
                if self.control_ch == Some(cid) {
                    self.control_open = false;
                } else if self.world_ch == Some(cid) && self.world_open {
                    self.world_open = false;
                    let _ = self.ev_tx.send(WebRtcEvent::WorldClose).await;
                } else if self.world_assets_ch == Some(cid) && self.world_assets_open {
                    self.world_assets_open = false;
                    self.last_world_assets_buffered = 0;
                    self.world_assets_buffered.store(0, Ordering::Release);
                    let _ = self.ev_tx.send(WebRtcEvent::WorldAssetsClose).await;
                }
            }
            Event::ChannelBufferedAmountLow(cid) => {
                if self.world_assets_ch == Some(cid) && self.world_assets_open {
                    self.sync_world_assets_buffered(true);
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
                        match parse_control_message(text) {
                            Ok(ParsedControl::Message(ControlMessage::RtcSignal { signal })) => {
                                self.handle_signaling_msg(signal.into_signaling()).await;
                            }
                            Ok(ParsedControl::Message(msg)) => {
                                let _ = self.ev_tx.send(WebRtcEvent::Control(msg)).await;
                            }
                            Ok(ParsedControl::UnknownRoomTool { peer_id, tool, on }) => {
                                log::warn!(
                                    "Peer {peer_id} sent unknown room_tool '{tool}' (on={on})"
                                );
                                let _ = self
                                    .ev_tx
                                    .send(WebRtcEvent::ProtocolNotice {
                                        key: format!("room_tool:{tool}"),
                                        active: on,
                                        title: format!("ROOM TOOL '{tool}'"),
                                        detail: format!(
                                            "PEER {peer_id} TOGGLED - IMPLEMENT IN FRAME"
                                        ),
                                    })
                                    .await;
                            }
                            Ok(ParsedControl::UnknownType { msg_type }) => {
                                log::warn!("Received unknown control message type '{msg_type}'");
                                let _ = self
                                    .ev_tx
                                    .send(WebRtcEvent::ProtocolNotice {
                                        key: format!("control:{msg_type}"),
                                        active: true,
                                        title: format!("CONTROL MSG '{msg_type}'"),
                                        detail: "UNSUPPORTED MESSAGE - UPDATE FRAME CLIENT".into(),
                                    })
                                    .await;
                            }
                            Err(e) => {
                                log::warn!("Dropped malformed control message: {e}");
                            }
                        }
                    }
                } else if self.world_ch == Some(cd.id) {
                    if !cd.binary && cd.data.len() <= WORLD_MAX_MESSAGE_BYTES {
                        if let Ok(text) = std::str::from_utf8(&cd.data) {
                            let _ = self
                                .ev_tx
                                .send(WebRtcEvent::WorldRawJson(text.to_string()))
                                .await;
                        }
                    }
                } else if self.world_state_ch == Some(cd.id) && cd.binary {
                    let recv_ms = self.start_instant.elapsed().as_millis() as u64;
                    let _ = self.ev_tx.try_send(WebRtcEvent::WorldStateRaw {
                        recv_ms,
                        bytes: cd.data,
                    });
                } else if self.world_assets_ch == Some(cd.id) && cd.binary {
                    if decode_world_asset_chunk(&cd.data).is_some() {
                        let _ = self
                            .ev_tx
                            .send(WebRtcEvent::WorldAssetChunk(cd.data))
                            .await;
                    } else {
                        log::warn!("Dropped malformed world-assets chunk");
                    }
                }
            }
            Event::KeyframeRequest(req)
                if self.video_tx_mid == Some(req.mid) || self.video_tx_mid.is_some() =>
            {
                let _ = self.ev_tx.try_send(WebRtcEvent::KeyframeRequested);
            }
            _ => {}
        }
    }

    fn send_screen_limits(&mut self) {
        self.last_limits_tx = Instant::now();
        self.send_control(&ControlMessage::ScreenLimits {
            peer_id: self.cfg.role.peer_id(),
            max_pixels: self.screen_limits.0,
            max_fps: self.screen_limits.1,
        });
    }

    async fn run(
        mut self,
        mut sig_rx: mpsc::Receiver<SignalingEvent>,
        mut cmd_rx: mpsc::UnboundedReceiver<WebRtcCommand>,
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
                            self.video_tx_mid = None;
                            self.pending_offer = None;
                            let _ = self.ev_tx.send(WebRtcEvent::Status(r)).await;
                        }
                        SignalingEvent::Error(e) => {
                            let _ = self.ev_tx.send(WebRtcEvent::Status(e)).await;
                        }
                    }
                }
                maybe_cmd = cmd_rx.recv() => {
                    let Some(cmd) = maybe_cmd else { break; };
                    if matches!(
                        cmd,
                        WebRtcCommand::SendAvatar(_)
                            | WebRtcCommand::SendOpus(_)
                            | WebRtcCommand::SendVideoAu { .. }
                            | WebRtcCommand::SendWorldState(_)
                    ) {
                        self.lossy_pending.fetch_sub(1, Ordering::AcqRel);
                    }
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
                                if let Some(writer) = self.rtc.writer(mid) {
                                    let pt = writer
                                        .payload_params()
                                        .find(|p| p.spec().codec.is_audio())
                                        .map(|p| p.pt());
                                    if let Some(pt) = pt {
                                        let ts = self.audio_rtp_seq * 960;
                                        self.audio_rtp_seq += 1;
                                        let _ = writer.write(
                                            pt,
                                            Instant::now(),
                                            MediaTime::from_90khz(ts * 90_000 / 48_000),
                                            opus,
                                        );
                                    }
                                }
                            }
                        }
                        WebRtcCommand::SendWorld(msg) => {
                            if let Some(cid) = self.world_ch {
                                if let Some(mut ch) = self.rtc.channel(cid) {
                                    match serialize_world_message(&msg) {
                                        Ok(json) => {
                                            let _ = ch.write(false, json.as_bytes());
                                        }
                                        Err(e) => {
                                            log::warn!("Skipping oversized world message: {e}");
                                        }
                                    }
                                }
                            }
                        }
                        WebRtcCommand::SendWorldState(bytes) => {
                            if let Some(cid) = self.world_state_ch {
                                if let Some(mut ch) = self.rtc.channel(cid) {
                                    let _ = ch.write(true, &bytes);
                                }
                            }
                        }
                        WebRtcCommand::SendWorldAssetChunk(bytes) => {
                            let len = bytes.len();
                            if self.world_assets_open {
                                if let Some(cid) = self.world_assets_ch {
                                    if let Some(mut ch) = self.rtc.channel(cid) {
                                        match ch.write(true, &bytes) {
                                            Ok(true) => {}
                                            Ok(false) => {
                                                log::warn!(
                                                    "world-assets SCTP buffer full; dropped {len}-byte chunk"
                                                );
                                            }
                                            Err(e) => {
                                                log::warn!("world-assets write failed: {e}");
                                            }
                                        }
                                        let buffered = ch.buffered_amount();
                                        self.world_assets_buffered
                                            .store(buffered, Ordering::Release);
                                        self.last_world_assets_buffered = buffered;
                                    }
                                }
                            }
                            self.world_assets_queued.fetch_sub(len, Ordering::AcqRel);
                        }
                        WebRtcCommand::SetScreenLimits {
                            max_pixels,
                            max_fps,
                        } => {
                            let next = (max_pixels, max_fps);
                            if next != self.screen_limits {
                                self.screen_limits = next;
                                if self.control_open {
                                    self.send_screen_limits();
                                }
                            }
                        }
                        WebRtcCommand::StartVideoSendTrack => {
                            self.last_tx_h264_profile = None;
                            self.cached_tx_sps = None;
                            self.cached_tx_pps = None;
                            self.desired_video_tx = true;
                            self.sync_video_tx_track().await;
                        }
                        WebRtcCommand::StopVideoSendTrack => {
                            self.last_tx_h264_profile = None;
                            self.cached_tx_sps = None;
                            self.cached_tx_pps = None;
                            self.desired_video_tx = false;
                            self.sync_video_tx_track().await;
                        }
                        WebRtcCommand::SendVideoAu {
                            pts_90k,
                            keyframe,
                            data,
                        } => {
                            if let Some(mid) = self.video_tx_mid {
                                let mut normalized = Vec::with_capacity(data.len() + 4);
                                ensure_annex_b(&data, &mut normalized);
                                if let Some(prof) = extract_h264_sps_profile(&normalized) {
                                    self.last_tx_h264_profile = Some(prof);
                                }
                                if let Some(sps) = extract_nal_units(&normalized, 7) {
                                    self.cached_tx_sps = Some(sps);
                                }
                                if let Some(pps) = extract_nal_units(&normalized, 8) {
                                    self.cached_tx_pps = Some(pps);
                                }
                                let mut au = normalized;
                                let is_idr = keyframe || contains_nal_type(&au, 5);
                                if is_idr && !contains_nal_type(&au, 7) {
                                    let mut with_params = Vec::with_capacity(au.len() + 128);
                                    if let Some(ref sps) = self.cached_tx_sps {
                                        with_params.extend_from_slice(sps);
                                    }
                                    if let Some(ref pps) = self.cached_tx_pps {
                                        with_params.extend_from_slice(pps);
                                    }
                                    with_params.extend_from_slice(&au);
                                    au = with_params;
                                }
                                if let Some(writer) = self.rtc.writer(mid) {
                                    let pt = select_h264_tx_params(
                                        writer.payload_params(),
                                        self.last_tx_h264_profile,
                                    )
                                    .map(|p| p.pt());
                                    if let Some(pt) = pt {
                                        let _ = writer.write(
                                            pt,
                                            Instant::now(),
                                            MediaTime::from_90khz(pts_90k),
                                            au,
                                        );
                                    }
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
        h_peer.start_video_send_track().await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        let sample_idr = vec![
            0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80, 0, 0, 0, 1,
            0x65, 0x88, 0x84, 0x00, 0x10,
        ];
        h_peer.try_send_video_au(3000, true, sample_idr.clone());

        let mut got_avatar = false;
        let mut got_layout = false;
        let mut got_opus = false;
        let mut got_video = false;
        let deadline2 = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline2
            && !(got_avatar && got_layout && got_opus && got_video)
        {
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

        // Drain any post-answer KeyframeRequested before proving guest PLI triggers a fresh one.
        while h_ev_rx.try_recv().is_ok() {}
        g_peer.request_keyframe().await;
        let mut got_kf_req = false;
        let deadline_pli = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline_pli && !got_kf_req {
            tokio::select! {
                Some(ev) = h_ev_rx.recv() => {
                    if matches!(ev, WebRtcEvent::KeyframeRequested) {
                        got_kf_req = true;
                    }
                }
                Some(_) = g_ev_rx.recv() => {}
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        assert!(got_kf_req, "host should receive PLI KeyframeRequested");

        // Stop video send track -> guest observes VideoEnded.
        h_peer.stop_video_send_track().await;
        let mut got_ended = false;
        let deadline3 = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline3 && !got_ended {
            tokio::select! {
                Some(ev) = g_ev_rx.recv() => {
                    if matches!(ev, WebRtcEvent::VideoEnded) {
                        got_ended = true;
                    }
                }
                Some(_) = h_ev_rx.recv() => {}
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        assert!(got_ended, "guest should observe VideoEnded after stop_video_send_track");

        // Restart video send track -> guest receives a fresh AU on the new share.
        h_peer.start_video_send_track().await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        h_peer.try_send_video_au(6000, true, sample_idr);
        let mut got_restarted_video = false;
        let deadline4 = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline4 && !got_restarted_video {
            tokio::select! {
                Some(ev) = g_ev_rx.recv() => {
                    if let WebRtcEvent::VideoAccessUnit { data, .. } = ev {
                        if !data.is_empty() {
                            got_restarted_video = true;
                        }
                    }
                }
                Some(_) = h_ev_rx.recv() => {}
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        assert!(got_restarted_video, "guest should receive fresh H.264 AU after restarting share");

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
        assert_eq!(extract_h264_sps_profile(&out), Some((0x42, 0xe0)));
        assert_eq!(extract_nal_units(&out, 7), Some(out.clone()));
    }

    #[test]
    fn selects_h264_tx_payload_type_matching_sps_profile() {
        use str0m::format::CodecConfig;
        let mut cfg = CodecConfig::new_with_defaults();
        cfg.clear();
        cfg.enable_h264(true);

        let all_params: Vec<&PayloadParams> = cfg.params().iter().collect();
        let pick = |sps: &[u8]| {
            let prof = extract_h264_sps_profile(sps);
            select_h264_tx_params(all_params.iter().copied(), prof)
                .map(|p| (*p.pt(), p.spec().format.profile_level_id.unwrap_or(0) >> 8))
        };

        assert_eq!(pick(&[0, 0, 0, 1, 0x67, 0x64, 0x00, 0x29]), Some((114, 0x6400))); // High
        assert_eq!(pick(&[0, 0, 0, 1, 0x67, 0x4d, 0x00, 0x29]), Some((123, 0x4d00))); // Main
        assert_eq!(pick(&[0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x29]), Some((108, 0x42e0))); // Constrained Baseline
        assert_eq!(pick(&[0, 0, 0, 1, 0x67, 0x42, 0x00, 0x29]), Some((127, 0x4200))); // Baseline
        assert_eq!(
            select_h264_tx_params(all_params.iter().copied(), None)
                .map(|p| (*p.pt(), p.spec().format.profile_level_id.unwrap_or(0) >> 8)),
            Some((108, 0x42e0))
        );
    }

    #[tokio::test]
    async fn loopback_webrtc_forwards_high_profile_h264_and_pli() {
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

        let mut g_got_peer_info = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline && !g_got_peer_info {
            tokio::select! {
                Some(ev) = g_ev_rx.recv() => {
                    if matches!(ev, WebRtcEvent::Control(ControlMessage::PeerInfo { .. })) {
                        g_got_peer_info = true;
                    }
                }
                Some(_) = h_ev_rx.recv() => {}
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        assert!(g_got_peer_info, "guest should receive host PeerInfo");

        h_peer.start_video_send_track().await;
        tokio::time::sleep(Duration::from_millis(150)).await;

        // First IDR carries High Profile SPS (0x64 0x00 0x29), PPS, and IDR slice.
        let high_sps_pps_idr = vec![
            0, 0, 0, 1, 0x67, 0x64, 0x00, 0x29, 0xac, 0xd9, 0x40, 0x78,
            0, 0, 0, 1, 0x68, 0xee, 0x3c, 0x80,
            0, 0, 0, 1, 0x65, 0x88, 0x84, 0x00, 0x10,
        ];
        h_peer.try_send_video_au(3000, true, high_sps_pps_idr);

        let mut got_first_high_idr = false;
        let deadline1 = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline1 && !got_first_high_idr {
            tokio::select! {
                Some(ev) = g_ev_rx.recv() => {
                    if let WebRtcEvent::VideoAccessUnit { keyframe, data, .. } = ev {
                        if keyframe && contains_nal_type(&data, 7) && contains_nal_type(&data, 8) && contains_nal_type(&data, 5) {
                            assert_eq!(extract_h264_sps_profile(&data), Some((0x64, 0x00)));
                            got_first_high_idr = true;
                        }
                    }
                }
                Some(_) = h_ev_rx.recv() => {}
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        assert!(
            got_first_high_idr,
            "guest should receive High Profile SPS+PPS+IDR"
        );

        // Drain any post-answer KeyframeRequested before proving receiver PLI triggers a fresh one.
        while h_ev_rx.try_recv().is_ok() {}
        g_peer.request_keyframe().await;
        let mut got_kf_req = false;
        let deadline_pli = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline_pli && !got_kf_req {
            tokio::select! {
                Some(ev) = h_ev_rx.recv() => {
                    if matches!(ev, WebRtcEvent::KeyframeRequested) {
                        got_kf_req = true;
                    }
                }
                Some(_) = g_ev_rx.recv() => {}
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        assert!(got_kf_req, "host should receive PLI KeyframeRequested");

        // Second IDR omits SPS/PPS; sender must auto-prepend cached High Profile SPS+PPS.
        let idr_only = vec![0, 0, 0, 1, 0x65, 0x88, 0x84, 0x00, 0x20];
        h_peer.try_send_video_au(6000, true, idr_only);

        let mut got_prepended_sps = false;
        let mut got_prepended_pps = false;
        let mut got_second_idr = false;
        let deadline2 = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline2
            && !(got_prepended_sps && got_prepended_pps && got_second_idr)
        {
            tokio::select! {
                Some(ev) = g_ev_rx.recv() => {
                    if let WebRtcEvent::VideoAccessUnit { keyframe, data, .. } = ev {
                        if contains_nal_type(&data, 7) {
                            assert_eq!(extract_h264_sps_profile(&data), Some((0x64, 0x00)));
                            got_prepended_sps = true;
                        }
                        if contains_nal_type(&data, 8) {
                            got_prepended_pps = true;
                        }
                        if keyframe && contains_nal_type(&data, 5) {
                            got_second_idr = true;
                        }
                    }
                }
                Some(_) = h_ev_rx.recv() => {}
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        assert!(
            got_prepended_sps && got_prepended_pps && got_second_idr,
            "guest should receive cached High Profile SPS+PPS with IDR-only AU (sps={got_prepended_sps}, pps={got_prepended_pps}, idr={got_second_idr})"
        );

        h_peer.close().await;
        g_peer.close().await;
    }

    #[tokio::test]
    async fn loopback_webrtc_opens_world_channels_and_exchanges_messages() {
        use vr_lobby_proto::world::{
            encode_world_state_packet, parse_world_message, ParsedWorldMessage, WorldBodyState,
            WorldEntity, WorldStatePacket, WORLD_VERSION,
        };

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

        let mut g_world_open = false;
        let mut g_assets_open = false;
        let mut h_world_open = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline
            && !(g_world_open && g_assets_open && h_world_open)
        {
            tokio::select! {
                Some(ev) = g_ev_rx.recv() => match ev {
                    WebRtcEvent::WorldOpen => g_world_open = true,
                    WebRtcEvent::WorldAssetsOpen => g_assets_open = true,
                    _ => {}
                },
                Some(ev) = h_ev_rx.recv() => {
                    if matches!(ev, WebRtcEvent::WorldOpen) {
                        h_world_open = true;
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        assert!(g_world_open && g_assets_open && h_world_open, "all world DCs opened");

        h_peer
            .send_world(WorldMessage::WorldHello {
                v: WORLD_VERSION,
                peer_id: 0,
                engines: vec!["none".into()],
                entities: 1,
            })
            .await;
        h_peer
            .send_world(WorldMessage::WorldSpawn {
                rev: 1,
                entity: WorldEntity {
                    id: "cube".into(),
                    nid: 1,
                    creator: 0,
                    owner: 0,
                    pos: [0.0, 1.0, 0.0],
                    rot: [0.0, 0.0, 0.0, 1.0],
                    scale: None,
                    shape: None,
                    material: None,
                    body: None,
                    grabbable: None,
                    label: None,
                    tags: None,
                    model: None,
                    sound: None,
                },
            })
            .await;
        let ws_pkt = encode_world_state_packet(&WorldStatePacket {
            peer_id: 0,
            seq: 3,
            bodies: vec![WorldBodyState {
                nid: 1,
                pos: [0.5, 1.25, -1.0],
                rot: [0.0, 0.0, 0.0, 1.0],
                linvel: [0.0, 0.0, 0.0],
                sleeping: false,
            }],
        })
        .unwrap();
        h_peer.try_send_world_state(ws_pkt.clone());

        let mut got_hello = false;
        let mut got_spawn = false;
        let mut got_state = false;
        let deadline2 = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline2
            && !(got_hello && got_spawn && got_state)
        {
            tokio::select! {
                Some(ev) = g_ev_rx.recv() => match ev {
                    WebRtcEvent::WorldRawJson(raw) => {
                        if let ParsedWorldMessage::Message(msg) = parse_world_message(&raw).unwrap() {
                            match *msg {
                                WorldMessage::WorldHello { .. } => got_hello = true,
                                WorldMessage::WorldSpawn { entity, .. } => {
                                    assert_eq!(entity.id, "cube");
                                    got_spawn = true;
                                }
                                _ => {}
                            }
                        }
                    }
                    WebRtcEvent::WorldStateRaw { bytes, .. } => {
                        assert_eq!(bytes, ws_pkt);
                        got_state = true;
                    }
                    _ => {}
                },
                Some(_) = h_ev_rx.recv() => {}
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        assert!(got_hello && got_spawn && got_state, "world hello/spawn/state exchanged");

        h_peer.close().await;
        g_peer.close().await;
    }

    #[tokio::test]
    async fn loopback_webrtc_forwards_world_asset_chunks_and_updates_screen_limits() {
        use vr_lobby_proto::world::encode_world_asset_chunk;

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

        let mut h_assets_open = false;
        let mut g_assets_open = false;
        let mut g_got_peer_info = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline
            && !(h_assets_open && g_assets_open && g_got_peer_info)
        {
            tokio::select! {
                Some(ev) = g_ev_rx.recv() => match ev {
                    WebRtcEvent::WorldAssetsOpen => g_assets_open = true,
                    WebRtcEvent::Control(ControlMessage::PeerInfo { .. }) => {
                        g_got_peer_info = true;
                    }
                    _ => {}
                },
                Some(ev) = h_ev_rx.recv() => {
                    if matches!(ev, WebRtcEvent::WorldAssetsOpen) {
                        h_assets_open = true;
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        assert!(
            h_assets_open && g_assets_open && g_got_peer_info,
            "control and world-assets DCs opened"
        );

        let hash = [0xABu8; 32];
        let payload = vec![0x42u8; 256];
        let valid_chunk = encode_world_asset_chunk(&hash, &payload, 0).unwrap();
        let malformed_chunk = vec![0xFFu8; 64];

        // Malformed chunk first: the very first WorldAssetChunk received must be valid_chunk.
        assert!(h_peer.try_send_world_asset_chunk(malformed_chunk));
        assert!(h_peer.try_send_world_asset_chunk(valid_chunk.clone()));
        h_peer.set_screen_limits(1280 * 720, 15).await;

        let mut got_valid_chunk = false;
        let mut got_updated_limits = false;
        let deadline2 = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline2
            && !(got_valid_chunk && got_updated_limits)
        {
            tokio::select! {
                Some(ev) = g_ev_rx.recv() => match ev {
                    WebRtcEvent::WorldAssetChunk(bytes) => {
                        assert_eq!(bytes, valid_chunk, "malformed chunk must be dropped");
                        got_valid_chunk = true;
                    }
                    WebRtcEvent::Control(ControlMessage::ScreenLimits {
                        peer_id,
                        max_pixels,
                        max_fps,
                    }) if max_pixels == 1280 * 720 && max_fps == 15 => {
                        assert_eq!(peer_id, 0);
                        got_updated_limits = true;
                    }
                    _ => {}
                },
                Some(_) = h_ev_rx.recv() => {}
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        assert!(got_valid_chunk, "guest should receive valid 0xC1 world-assets chunk");
        assert!(
            got_updated_limits,
            "guest should receive updated ScreenLimits(1280x720, 15)"
        );

        h_peer.close().await;
        g_peer.close().await;
    }
}
