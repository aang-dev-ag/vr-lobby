//! WebRTC to a browser on this computer: str0m as an ICE-lite answerer of the browser's checks,
//! on a loopback UDP port, sending one H.264 track. The bridge makes the offer.

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Context, Result, anyhow};
use str0m::change::{SdpAnswer, SdpPendingOffer};
use str0m::format::{Codec, PayloadParams};
use str0m::media::{Direction, MediaKind, MediaTime, Mid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio_util::sync::CancellationToken;

use super::h264::{self, AccessUnit};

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

struct Task {
    rtc: Rtc,
    socket: UdpSocket,
    local: SocketAddr,
    mid: Mid,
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
                    let _ = self.socket.send_to(&out.contents, out.destination).await;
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

    async fn run(
        mut self,
        pending: SdpPendingOffer,
        mut answer: oneshot::Receiver<String>,
        mut units: broadcast::Receiver<Arc<AccessUnit>>,
    ) -> Result<()> {
        let mut pending = Some(pending);
        let mut buffer = vec![0u8; 2048];
        loop {
            let wake = self.drain().await?;
            if !self.rtc.is_alive() {
                return Ok(());
            }
            tokio::select! {
                () = tokio::time::sleep_until(wake.into()) => {
                    self.rtc.handle_input(Input::Timeout(Instant::now()))?;
                }
                received = self.socket.recv_from(&mut buffer) => {
                    // Windows says here that an earlier packet found nobody; that is no end.
                    let Ok((length, source)) = received else { continue };
                    let Ok(contents) = buffer[..length].try_into() else { continue };
                    let input = Input::Receive(Instant::now(), Receive {
                        proto: Protocol::Udp,
                        source,
                        destination: self.local,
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
            }
        }
    }
}

/// A new peer for the stream that `units` come from: the offer to send, and the peer. `ended` is
/// told why when it ends other than by being dropped.
pub async fn offer(
    units: broadcast::Receiver<Arc<AccessUnit>>,
    keyframes: mpsc::Sender<()>,
    ended: impl FnOnce(String) + Send + 'static,
) -> Result<(String, Peer)> {
    let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let local = socket.local_addr()?;
    let mut rtc = Rtc::builder()
        .set_crypto_provider(Arc::new(str0m::crypto::from_feature_flags()))
        .set_ice_lite(true)
        .clear_codecs()
        .enable_h264(true)
        .build(Instant::now());
    rtc.add_local_candidate(Candidate::host(local, "udp")?);
    let mut change = rtc.sdp_api();
    let mid = change.add_media(MediaKind::Video, Direction::SendOnly, None, None, None);
    let (offer, pending) = change.apply().context("no offer can be made")?;
    let (answer, answered) = oneshot::channel();
    let stop = CancellationToken::new();
    let task = Task {
        rtc,
        socket,
        local,
        mid,
        profile: None,
        connected: false,
        waiting: true,
        keyframes,
    };
    let stopped = stop.clone();
    tokio::spawn(async move {
        tokio::select! {
            () = stopped.cancelled() => {}
            result = task.run(pending, answered, units) => {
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
