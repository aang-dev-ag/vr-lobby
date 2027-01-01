//! Feeding the speakers from the jitter buffer, and saying in the log how the connection did.

use std::time::Instant;

use vr_lobby_voice::{OpusDecoder, SpatialPlayback};

use super::jitter::{Counts, Frame, Jitter};

/// The longest Opus frame at 48 kHz (120 ms).
const MAX_SAMPLES: usize = 5760;
const REPORT_EVERY_S: f64 = 30.0;

pub(super) struct Playout {
    jitter: Jitter,
    start: Instant,
    reported: (f64, Counts),
}

impl Default for Playout {
    fn default() -> Self {
        Self { jitter: Jitter::default(), start: Instant::now(), reported: (0.0, Counts::default()) }
    }
}

impl Playout {
    pub(super) fn push(&mut self, number: u64, packet: Vec<u8>) {
        self.jitter.push(number, packet, self.start.elapsed().as_secs_f64());
    }

    pub(super) fn idle(&self) -> bool {
        self.jitter.idle()
    }

    pub(super) fn clear(&mut self) {
        self.jitter.clear();
    }

    /// Hands the player what it is short of.
    pub(super) fn feed(&mut self, decoder: &mut OpusDecoder, playback: &mut SpatialPlayback) {
        let now = self.start.elapsed().as_secs_f64();
        let mut samples = [0i16; MAX_SAMPLES];
        while let Some(frame) = self.jitter.pull(playback.queued_frames(), now) {
            let decoded = match frame {
                Frame::Packet(packet) => decoder.decode_i16(&packet, &mut samples),
                Frame::Conceal => decoder.decode_plc(&mut samples),
            };
            match decoded {
                Ok(length) => playback.push_pcm_i16(&samples[..length]),
                Err(error) => log::debug!("voice: a packet was not decoded: {error:#}"),
            }
        }
        self.report(now);
    }

    fn report(&mut self, now: f64) {
        let (at, before) = self.reported;
        let counts = self.jitter.counts;
        if now - at < REPORT_EVERY_S {
            return;
        }
        self.reported = (now, counts);
        let (lost, gaps) = (counts.lost - before.lost, counts.gaps - before.gaps);
        let skipped = counts.skipped - before.skipped;
        let empty = counts.empty - before.empty;
        let longest = self.jitter.take_longest_wait_ms();
        if counts.received > before.received {
            log::info!(
                "voice: friend's audio, last {:.0} s: {} packets, {lost} lost, {gaps} gaps, {skipped} skipped, \
                 cushion {} ms, {empty} empty, longest wait {longest} ms",
                now - at,
                counts.received - before.received,
                self.jitter.cushion_ms()
            );
        }
    }
}
