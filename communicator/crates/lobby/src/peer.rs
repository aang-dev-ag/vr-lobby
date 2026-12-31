//! One connection to the friend's page, from `hello` to its end. The host offers; the friend's later offers (shared
//! screens) are answered in-band, with their video refused.

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use str0m::change::{SdpAnswer, SdpOffer, SdpPendingOffer};
use str0m::channel::{ChannelConfig, ChannelId, Reliability};
use str0m::media::{Direction, MediaKind, MediaTime, Mid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::sync::mpsc;
use vr_lobby_proto::{IceServer, Platform, SdpType, SignalingMessage};

use crate::agents::{self, PersonKey, Talk};
use crate::control::{self, Incoming};
use crate::net::{Datagram, Sockets};
use crate::signal::Connection;
use crate::{pose, LinkState, LobbyCommand, LobbyEvent};

/// How long a connection may take to come up before it is given up.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a lost link may take to heal itself.
const LOST_TIMEOUT: Duration = Duration::from_secs(12);
/// Samples of one 20 ms Opus frame at 48 kHz.
const FRAME_SAMPLES: u64 = 960;

pub(crate) struct Peer<'a> {
    pub hosting: bool,
    pub name: &'a str,
    pub ice_servers: &'a [IceServer],
    pub muted: &'a mut bool,
    pub key: Option<&'a PersonKey>,
    pub events: &'a mpsc::UnboundedSender<LobbyEvent>,
    pub loopback_only: bool,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Ended {
    /// The stream or the link is gone; try again.
    Lost,
    Shutdown,
}

struct State {
    rtc: Rtc,
    audio: Option<Mid>,
    video: Vec<Mid>,
    avatar: Option<ChannelId>,
    control: Option<ChannelId>,
    control_open: bool,
    pending: Option<SdpPendingOffer>,
    frames_sent: u64,
    pose_seq: u16,
    ice: IceConnectionState,
    /// Since when there is no link.
    down_since: Instant,
    ever_up: bool,
    agents: Talk,
    /// Both descriptions' certificate fingerprints, which a proof of who we are is bound to.
    prints: Vec<String>,
    /// The description we offered, kept for `prints` until it is answered.
    offered: String,
    /// Control messages waiting for room on the channel.
    outbox: VecDeque<String>,
}

impl Peer<'_> {
    fn id(&self) -> u8 {
        u8::from(!self.hosting)
    }

    pub async fn run(
        mut self,
        mut link: Connection,
        commands: &mut mpsc::UnboundedReceiver<LobbyCommand>,
    ) -> Result<Ended> {
        let mut sockets = Sockets::open(self.loopback_only).await?;
        let started = Instant::now();
        let mut state = new_state(&sockets, started)?;
        let ended = self.drive(&mut state, &mut sockets, &mut link, commands, started).await;
        if matches!(ended, Ok(Ended::Shutdown)) {
            let bye = SignalingMessage::Bye { reason: None };
            let _ = link.outgoing.send(bye).await;
            state.rtc.disconnect();
            flush(&mut state.rtc, &sockets).await;
            // The farewell has to leave before the stream is taken down.
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        link.close().await;
        ended
    }

    async fn drive(
        &mut self,
        state: &mut State,
        sockets: &mut Sockets,
        link: &mut Connection,
        commands: &mut mpsc::UnboundedReceiver<LobbyCommand>,
        started: Instant,
    ) -> Result<Ended> {
        let hello = SignalingMessage::Hello {
            version: crate::PEER_PROTOCOL_VERSION,
            peer_id: self.id(),
            display_name: self.name.to_string(),
            platform: Platform::SteamFrame,
        };
        link.outgoing.send(hello).await.context("saying hello")?;
        if self.hosting {
            let servers = SignalingMessage::IceServers { ice_servers: self.ice_servers.to_vec() };
            link.outgoing.send(servers).await.context("sending ICE servers")?;
            let offer = offer(state);
            link.outgoing.send(offer).await.context("sending the offer")?;
        }
        let mut stream_open = true;
        loop {
            pump(state);
            let timeout = self.drain(state, sockets, link).await?;
            if !state.rtc.is_alive() {
                return Ok(Ended::Lost);
            }
            if state.ice.is_connected() {
                state.ever_up = true;
            } else {
                let limit = if state.ever_up { LOST_TIMEOUT } else { CONNECT_TIMEOUT };
                // Without a stream nothing can be negotiated any more.
                if state.down_since.elapsed() > limit || (!stream_open && state.ever_up) {
                    return Ok(Ended::Lost);
                }
            }
            let wait = timeout.saturating_duration_since(Instant::now()).min(Duration::from_secs(1));
            tokio::select! {
                _ = tokio::time::sleep(wait) => {
                    state.rtc.handle_input(Input::Timeout(Instant::now()))?;
                }
                Some(datagram) = sockets.incoming.recv() => receive(state, sockets, datagram),
                message = link.incoming.recv(), if stream_open => match message {
                    Some(SignalingMessage::Bye { .. }) => return Ok(Ended::Lost),
                    Some(message) => {
                        if let Some(reply) = self.signaling(state, message) {
                            let _ = link.outgoing.send(reply).await;
                        }
                    }
                    None => {
                        stream_open = false;
                        if !state.ever_up {
                            return Ok(Ended::Lost);
                        }
                    }
                },
                command = commands.recv() => match command {
                    None | Some(LobbyCommand::Shutdown) => return Ok(Ended::Shutdown),
                    Some(command) => self.command(state, command, started),
                },
            }
        }
    }

    /// Takes a description or candidate and gives back what answers it.
    fn signaling(&mut self, state: &mut State, message: SignalingMessage) -> Option<SignalingMessage> {
        match message {
            SignalingMessage::Sdp { sdp_type: SdpType::Offer, sdp } => {
                let offer =
                    SdpOffer::from_sdp_string(&sdp).inspect_err(|e| log::warn!("unreadable offer: {e}")).ok()?;
                let answer = state
                    .rtc
                    .sdp_api()
                    .accept_offer(offer)
                    .inspect_err(|e| log::warn!("could not accept the offer: {e}"))
                    .ok()?;
                let answer = answer.to_sdp_string();
                log::info!("answered an offer: {}", media_lines(&answer));
                state.prints = agents::connection_prints(&answer, &sdp);
                Some(SignalingMessage::Sdp { sdp_type: SdpType::Answer, sdp: answer })
            }
            SignalingMessage::Sdp { sdp_type: SdpType::Answer, sdp } => {
                let pending = state.pending.take()?;
                state.prints = agents::connection_prints(&state.offered, &sdp);
                match SdpAnswer::from_sdp_string(&sdp) {
                    Ok(answer) => {
                        if let Err(e) = state.rtc.sdp_api().accept_answer(pending, answer) {
                            log::warn!("could not accept the answer: {e}");
                        }
                    }
                    Err(e) => log::warn!("unreadable answer: {e}"),
                }
                None
            }
            SignalingMessage::Ice { candidate, .. } => {
                if let Ok(candidate) = Candidate::from_sdp_string(&candidate) {
                    state.rtc.add_remote_candidate(candidate);
                }
                None
            }
            _ => None,
        }
    }

    fn command(&mut self, state: &mut State, command: LobbyCommand, started: Instant) {
        match command {
            LobbyCommand::Voice(opus) => {
                let time = MediaTime::from_90khz(state.frames_sent * FRAME_SAMPLES * 90_000 / 48_000);
                state.frames_sent += 1;
                let Some(writer) = state.audio.and_then(|mid| state.rtc.writer(mid)) else {
                    return;
                };
                let Some(pt) = writer.payload_params().find(|p| p.spec().codec.is_audio()).map(|p| p.pt()) else {
                    return;
                };
                if state.ice.is_connected() {
                    if let Err(e) = writer.write(pt, Instant::now(), time, opus) {
                        log::debug!("voice not sent: {e}");
                    }
                }
            }
            LobbyCommand::Pose(local) => {
                state.pose_seq = state.pose_seq.wrapping_add(1);
                let ms = started.elapsed().as_millis() as u32;
                let Some(packet) = pose::encode(&local, self.id(), state.pose_seq, ms) else {
                    return;
                };
                if let Some(mut channel) = state.avatar.and_then(|id| state.rtc.channel(id)) {
                    let _ = channel.write(true, &packet);
                }
            }
            LobbyCommand::Mute(muted) => {
                *self.muted = muted;
                if state.control_open {
                    send_control(state, &control::voice_state(self.id(), muted));
                }
            }
            LobbyCommand::Ask { id, body, pcm } => {
                let pieces = state.agents.voice(&id, &body, &pcm);
                state.outbox.extend(pieces);
            }
            LobbyCommand::Shutdown => {}
        }
    }

    /// Runs the connection until it has nothing more to say, and returns when it next has.
    async fn drain(&mut self, state: &mut State, sockets: &Sockets, link: &Connection) -> Result<Instant> {
        loop {
            match state.rtc.poll_output()? {
                Output::Timeout(at) => return Ok(at),
                Output::Transmit(t) => sockets.send(t.source, t.destination, &t.contents).await,
                Output::Event(event) => {
                    if let Some(reply) = self.event(state, event) {
                        // Once the channel is up, descriptions go over it (the stream may be asleep).
                        match control::rtc_signal(&reply) {
                            Some(text) if state.control_open => send_control(state, &text),
                            _ => {
                                let _ = link.outgoing.send(reply).await;
                            }
                        }
                    }
                }
            }
        }
    }

    fn event(&mut self, state: &mut State, event: Event) -> Option<SignalingMessage> {
        match event {
            Event::IceConnectionStateChange(ice) => {
                log::info!("ICE {ice:?}");
                if ice.is_connected() {
                    let _ = self.events.send(LobbyEvent::State(LinkState::Connected));
                } else if state.ice.is_connected() {
                    state.down_since = Instant::now();
                    let _ = self.events.send(LobbyEvent::State(LinkState::Connecting));
                }
                state.ice = ice;
            }
            Event::MediaAdded(added) => match added.kind {
                MediaKind::Audio => {
                    state.audio.get_or_insert(added.mid);
                }
                MediaKind::Video => state.video.push(added.mid),
            },
            Event::MediaData(data) if Some(data.mid) == state.audio => {
                let _ = self.events.send(LobbyEvent::Voice(**data.seq_range.start(), data.data.to_vec()));
            }
            Event::ChannelOpen(id, label) => match label.as_str() {
                "avatar" => state.avatar = Some(id),
                "control" => {
                    state.control = Some(id);
                    state.control_open = true;
                    send_control(state, &control::peer_info(self.id(), self.name));
                    send_control(state, &control::screen_limits(self.id()));
                    send_control(state, &control::voice_state(self.id(), *self.muted));
                    if let Some(key) = self.key {
                        let hello = state.agents.hello(key);
                        state.outbox.extend(hello);
                    }
                }
                // The world, its states and its assets: a voice client takes no part.
                _ => {}
            },
            Event::ChannelData(data) if Some(data.id) == state.avatar && data.binary => {
                if let Some(friend) = pose::decode(&data.data) {
                    let _ = self.events.send(LobbyEvent::FriendPose(friend));
                }
            }
            Event::ChannelData(data) if Some(data.id) == state.control => {
                let text = std::str::from_utf8(&data.data).ok()?;
                match control::parse(text) {
                    Incoming::PeerInfo { name } => {
                        let _ = self.events.send(LobbyEvent::FriendName(name));
                    }
                    Incoming::VoiceState { muted } => {
                        let _ = self.events.send(LobbyEvent::FriendMuted(muted));
                    }
                    Incoming::Layout(layout) => {
                        let _ = self.events.send(LobbyEvent::Layout(layout));
                    }
                    Incoming::Signal(signal) => return self.signaling(state, signal),
                    Incoming::Persona(piece) => {
                        if let Some(key) = self.key {
                            let outcome = state.agents.receive(&piece, key, &state.prints);
                            state.outbox.extend(outcome.send);
                            for event in outcome.events {
                                let _ = self.events.send(LobbyEvent::Agent(event));
                            }
                        }
                    }
                    Incoming::Other => {}
                }
            }
            Event::ChannelClose(id) if Some(id) == state.control => state.control_open = false,
            _ => {}
        }
        None
    }
}

/// Each media section of a description and its direction, for the log.
fn media_lines(sdp: &str) -> String {
    let mut out = Vec::new();
    for line in sdp.lines() {
        if let Some(media) = line.strip_prefix("m=") {
            let mut parts = media.split(' ');
            out.push(format!("{}:{}", parts.next().unwrap_or("?"), parts.next().unwrap_or("?")));
        } else if matches!(line, "a=sendrecv" | "a=sendonly" | "a=recvonly" | "a=inactive") {
            if let Some(last) = out.last_mut() {
                last.push('/');
                last.push_str(&line[2..]);
            }
        }
    }
    out.join(" ")
}

fn new_state(sockets: &Sockets, now: Instant) -> Result<State> {
    let mut config = Rtc::builder().set_crypto_provider(Arc::new(str0m::crypto::from_feature_flags()));
    // Voice is handed over as it arrives. Held back to be put in order, one lost packet held up the next 15, which
    // then came all at once and overran the player; the app's jitter buffer orders them instead.
    config = config.set_reordering_size_audio(0);
    let codecs = config.codec_config();
    codecs.clear();
    codecs.enable_opus(true, false);
    let mut rtc = config.build(now);
    for local in sockets.locals() {
        rtc.add_local_candidate(Candidate::host(local, "udp")?);
    }
    Ok(State {
        rtc,
        audio: None,
        video: Vec::new(),
        avatar: None,
        control: None,
        control_open: false,
        pending: None,
        frames_sent: 0,
        pose_seq: 0,
        ice: IceConnectionState::New,
        down_since: now,
        ever_up: false,
        agents: Talk::default(),
        prints: Vec::new(),
        offered: String::new(),
        outbox: VecDeque::new(),
    })
}

/// The host's offer: the voice and the two channels a voice client uses.
fn offer(state: &mut State) -> SignalingMessage {
    let mut changes = state.rtc.sdp_api();
    state.audio = Some(changes.add_media(MediaKind::Audio, Direction::SendRecv, None, None, None));
    state.avatar = Some(changes.add_channel_with_config(ChannelConfig {
        label: "avatar".into(),
        ordered: false,
        reliability: Reliability::MaxRetransmits { retransmits: 0 },
        ..Default::default()
    }));
    state.control = Some(changes.add_channel_with_config(ChannelConfig {
        label: "control".into(),
        ordered: true,
        ..Default::default()
    }));
    let (offer, pending) = changes.apply().expect("an offer with media is a change");
    state.pending = Some(pending);
    state.offered = offer.to_sdp_string();
    SignalingMessage::Sdp { sdp_type: SdpType::Offer, sdp: offer.to_sdp_string() }
}

fn send_control(state: &mut State, text: &str) {
    if let Some(mut channel) = state.control.and_then(|id| state.rtc.channel(id)) {
        let _ = channel.write(false, text.as_bytes());
    }
}

/// Sends what waits, as far as the channel takes it.
fn pump(state: &mut State) {
    while let Some(text) = state.outbox.front() {
        let Some(mut channel) = state.control.and_then(|id| state.rtc.channel(id)) else { return };
        if !matches!(channel.write(false, text.as_bytes()), Ok(true)) {
            return;
        }
        state.outbox.pop_front();
    }
}

fn receive(state: &mut State, sockets: &Sockets, datagram: Datagram) {
    if let Some(outside) = sockets.reflexive(&datagram) {
        if let Ok(candidate) = Candidate::server_reflexive(outside, datagram.local, "udp") {
            state.rtc.add_local_candidate(candidate);
        }
        return;
    }
    let Ok(contents) = datagram.bytes.as_slice().try_into() else {
        return;
    };
    let input = Input::Receive(
        Instant::now(),
        Receive { proto: Protocol::Udp, source: datagram.remote, destination: datagram.local, contents },
    );
    if state.rtc.accepts(&input) {
        if let Err(e) = state.rtc.handle_input(input) {
            log::debug!("bad datagram: {e}");
        }
    }
}

async fn flush(rtc: &mut Rtc, sockets: &Sockets) {
    while let Ok(Output::Transmit(t)) = rtc.poll_output() {
        sockets.send(t.source, t.destination, &t.contents).await;
    }
}
