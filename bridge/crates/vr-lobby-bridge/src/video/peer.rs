//! WebRTC to a browser on this computer: str0m as an ICE-lite answerer of the browser's checks,
//! sending one H.264 track and, to a browser that asked for it, the source's sound as one Opus
//! track. The bridge makes the offer.
//!
//! It listens on a UDP port of each of this computer's own addresses and hears this computer only.
//! Loopback alone is not enough: a browser whose page may use the microphone asks from its network
//! adapters' addresses, and Windows lets none of those reach 127.0.0.1.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Context, Result, anyhow};
use str0m::change::{SdpAnswer, SdpPendingOffer};
use str0m::format::{Codec, FormatParams, PayloadParams};
use str0m::media::{Direction, Frequency, MediaKind, MediaTime, Mid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use super::Sound;
use super::h264::{self, AccessUnit};

/// The payload type browsers use for Opus.
const OPUS_PAYLOAD_TYPE: u8 = 111;

/// A peer that is being talked to. Dropping it ends it.
pub struct Peer {
    answer: Option<oneshot::Sender<String>>,
    stop: CancellationToken,
}

impl Peer {
    /// The browser's answer to the offer. Only the first is taken.
    pub fn answer(&mut self, sdp: String) -> bool {
        self.answer
            .take()
            .is_some_and(|answer| answer.send(sdp).is_ok())
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

/// How far the profile of a payload type is from the stream's.
fn preferred(profile: Option<(u8, u8)>) -> u32 {
    match profile {
        Some((0x64, _)) => 0x6400,
        Some((0x4d, _)) => 0x4d00,
        Some((0x42, flags)) if flags & 0x40 == 0 => 0x4200,
        _ => 0x42e0,
    }
}

fn choose<'a>(
    params: impl Iterator<Item = &'a PayloadParams>,
    profile: Option<(u8, u8)>,
) -> Option<&'a PayloadParams> {
    let wanted = preferred(profile);
    params
        .filter(|p| p.spec().codec == Codec::H264 && p.spec().format.packetization_mode == Some(1))
        .max_by_key(|p| {
            p.spec()
                .format
                .profile_level_id
                .is_some_and(|id| id >> 8 == wanted)
        })
}

/// This computer's own IPv4 addresses, loopback first.
fn own_addresses() -> Vec<Ipv4Addr> {
    let mut found = vec![Ipv4Addr::LOCALHOST];
    for interface in if_addrs::get_if_addrs().unwrap_or_default() {
        if let IpAddr::V4(ip) = interface.ip()
            && !ip.is_loopback()
            && !found.contains(&ip)
        {
            found.push(ip);
        }
    }
    found
}

/// Whether a packet was sent by this computer, whose addresses are `own`.
fn from_here(source: IpAddr, own: &HashSet<IpAddr>) -> bool {
    source.is_loopback() || own.contains(&source)
}

/// What one of the sockets heard.
struct Heard {
    local: SocketAddr,
    source: SocketAddr,
    contents: Vec<u8>,
}

struct Task {
    rtc: Rtc,
    sockets: Vec<(SocketAddr, Arc<UdpSocket>)>,
    heard: mpsc::Receiver<Heard>,
    /// Reading the sockets; they end with the task.
    _readers: JoinSet<()>,
    mid: Mid,
    /// The sound's track, when the browser asked for one.
    sound_mid: Option<Mid>,
    profile: Option<(u8, u8)>,
    connected: bool,
    /// Nothing is sent before a keyframe, and after a gap.
    waiting: bool,
    keyframes: mpsc::Sender<()>,
}

impl Task {
    fn ask_keyframe(&mut self) {
        self.waiting = true;
        let _ = self.keyframes.try_send(());
    }

    /// Sends what str0m has to send and hears what it noticed. Returns when it wants to be woken.
    async fn drain(&mut self) -> Result<Instant> {
        loop {
            match self.rtc.poll_output()? {
                Output::Timeout(at) => return Ok(at),
                Output::Transmit(out) => {
                    let from = self.sockets.iter().find(|(local, _)| *local == out.source);
                    if let Some((_, socket)) = from {
                        let _ = socket.send_to(&out.contents, out.destination).await;
                    }
                }
                Output::Event(Event::Connected) => {
                    self.connected = true;
                    self.ask_keyframe();
                }
                Output::Event(Event::KeyframeRequest(_)) => self.ask_keyframe(),
                Output::Event(Event::IceConnectionStateChange(
                    IceConnectionState::Disconnected,
                )) => {
                    return Err(anyhow!("the browser is gone"));
                }
                Output::Event(_) => {}
            }
        }
    }

    fn send(&mut self, unit: &AccessUnit) -> Result<()> {
        if !self.connected || (self.waiting && !unit.keyframe) {
            return Ok(());
        }
        if unit.keyframe {
            self.profile = h264::profile(&unit.data).or(self.profile);
        }
        let Some(writer) = self.rtc.writer(self.mid) else {
            return Ok(());
        };
        let payload = choose(writer.payload_params(), self.profile)
            .map(PayloadParams::pt)
            .context("the browser takes no H.264")?;
        let time = MediaTime::from_90khz(unit.pts_us.saturating_mul(9) / 100);
        writer.write(payload, Instant::now(), time, unit.data.clone())?;
        self.waiting = false;
        Ok(())
    }

    /// Passes one packet of sound on as it is. A browser that took no Opus hears nothing.
    fn send_sound(&mut self, sound: &Sound) -> Result<()> {
        let Some(mid) = self.sound_mid.filter(|_| self.connected) else {
            return Ok(());
        };
        let Some(writer) = self.rtc.writer(mid) else {
            return Ok(());
        };
        let Some(payload) = writer
            .payload_params()
            .find(|p| p.spec().codec == Codec::Opus)
            .map(PayloadParams::pt)
        else {
            return Ok(());
        };
        // Opus counts in 48 kHz whatever is inside the packet.
        let time = MediaTime::new(
            sound.pts_us.saturating_mul(48) / 1000,
            Frequency::FORTY_EIGHT_KHZ,
        );
        writer.write(payload, Instant::now(), time, sound.data.clone())?;
        Ok(())
    }

    async fn run(
        mut self,
        pending: SdpPendingOffer,
        mut answer: oneshot::Receiver<String>,
        mut units: broadcast::Receiver<Arc<AccessUnit>>,
        mut sound: Option<broadcast::Receiver<Arc<Sound>>>,
    ) -> Result<()> {
        let mut pending = Some(pending);
        loop {
            let wake = self.drain().await?;
            if !self.rtc.is_alive() {
                return Ok(());
            }
            tokio::select! {
                () = tokio::time::sleep_until(wake.into()) => {
                    self.rtc.handle_input(Input::Timeout(Instant::now()))?;
                }
                Some(heard) = self.heard.recv() => {
                    let Ok(contents) = heard.contents.as_slice().try_into() else { continue };
                    let input = Input::Receive(Instant::now(), Receive {
                        proto: Protocol::Udp,
                        source: heard.source,
                        destination: heard.local,
                        contents,
                    });
                    if self.rtc.accepts(&input) {
                        self.rtc.handle_input(input)?;
                    }
                }
                given = &mut answer, if pending.is_some() => {
                    let given = given.context("no answer came")?;
                    let answer = SdpAnswer::from_sdp_string(&given).context("the browser's answer")?;
                    if let Some(pending) = pending.take() {
                        self.rtc.sdp_api().accept_answer(pending, answer).context("the browser's answer")?;
                    }
                }
                unit = units.recv() => match unit {
                    Ok(unit) => self.send(&unit)?,
                    Err(broadcast::error::RecvError::Lagged(_)) => self.ask_keyframe(),
                    Err(broadcast::error::RecvError::Closed) => return Ok(()),
                },
                packet = async { sound.as_mut()?.recv().await.into() }, if sound.is_some() => match packet {
                    Some(Ok(packet)) => self.send_sound(&packet)?,
                    // What was missed stays missed: sound that is late is worse than a gap.
                    Some(Err(broadcast::error::RecvError::Lagged(_))) => {}
                    // The pictures end with it, and say so.
                    Some(Err(broadcast::error::RecvError::Closed)) | None => sound = None,
                },
            }
        }
    }
}

/// A new peer for the stream that `units` come from, and its `sound` for a browser that takes
/// it: the offer to send, and the peer. `ended` is told why when it ends other than by being
/// dropped.
pub async fn offer(
    units: broadcast::Receiver<Arc<AccessUnit>>,
    sound: Option<broadcast::Receiver<Arc<Sound>>>,
    keyframes: mpsc::Sender<()>,
    ended: impl FnOnce(String) + Send + 'static,
) -> Result<(String, Peer)> {
    let addresses = own_addresses();
    let own: Arc<HashSet<IpAddr>> = Arc::new(addresses.iter().copied().map(IpAddr::V4).collect());
    let mut sockets = Vec::new();
    for address in addresses {
        match UdpSocket::bind((address, 0)).await {
            Ok(socket) => sockets.push((socket.local_addr()?, Arc::new(socket))),
            // An adapter may have an address that cannot be listened on; the others serve.
            Err(error) => tracing::debug!("no video socket on {address}: {error}"),
        }
    }
    anyhow::ensure!(!sockets.is_empty(), "no address can be listened on");
    let mut config = Rtc::builder()
        .set_crypto_provider(Arc::new(str0m::crypto::from_feature_flags()))
        .set_ice_lite(true)
        .clear_codecs()
        .enable_h264(true);
    if sound.is_some() {
        // Stereo has to be said, or a browser plays one channel.
        config.codec_config().add_config(
            OPUS_PAYLOAD_TYPE.into(),
            None,
            Codec::Opus,
            Frequency::FORTY_EIGHT_KHZ,
            Some(2),
            FormatParams {
                min_p_time: Some(10),
                use_inband_fec: Some(true),
                stereo: Some(true),
                sprop_stereo: Some(true),
                ..Default::default()
            },
        );
    }
    let mut rtc = config.build(Instant::now());
    for (local, _) in &sockets {
        rtc.add_local_candidate(Candidate::host(*local, "udp")?);
    }
    let mut change = rtc.sdp_api();
    let mid = change.add_media(MediaKind::Video, Direction::SendOnly, None, None, None);
    let sound_mid = sound
        .is_some()
        .then(|| change.add_media(MediaKind::Audio, Direction::SendOnly, None, None, None));
    let (offer, pending) = change.apply().context("no offer can be made")?;
    let (answer, answered) = oneshot::channel();
    let stop = CancellationToken::new();
    let (hear, heard) = mpsc::channel(64);
    let mut readers = JoinSet::new();
    for (local, socket) in &sockets {
        let (local, socket, own, hear) = (*local, socket.clone(), own.clone(), hear.clone());
        readers.spawn(async move {
            let mut buffer = vec![0u8; 2048];
            loop {
                // Windows says here that an earlier packet found nobody; that is no end.
                let Ok((length, source)) = socket.recv_from(&mut buffer).await else {
                    continue;
                };
                if !from_here(source.ip(), &own) {
                    continue;
                }
                let contents = buffer[..length].to_vec();
                let packet = Heard {
                    local,
                    source,
                    contents,
                };
                if hear.send(packet).await.is_err() {
                    return;
                }
            }
        });
    }
    let task = Task {
        rtc,
        sockets,
        heard,
        _readers: readers,
        mid,
        sound_mid,
        profile: None,
        connected: false,
        waiting: true,
        keyframes,
    };
    let stopped = stop.clone();
    tokio::spawn(async move {
        tokio::select! {
            () = stopped.cancelled() => {}
            result = task.run(pending, answered, units, sound) => {
                if let Err(error) = result {
                    ended(format!("{error:#}"));
                }
            }
        }
    });
    Ok((
        offer.to_sdp_string(),
        Peer {
            answer: Some(answer),
            stop,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_this_computer_is_heard() {
        let own: HashSet<IpAddr> = ["192.0.2.7".parse().unwrap()].into();
        assert!(from_here("127.0.0.1".parse().unwrap(), &own));
        assert!(from_here("192.0.2.7".parse().unwrap(), &own));
        assert!(!from_here("192.0.2.8".parse().unwrap(), &own));
    }
}
