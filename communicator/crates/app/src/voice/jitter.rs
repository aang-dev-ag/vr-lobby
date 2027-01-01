//! The friend's voice packets between the network and the speakers. They arrive late, out of order and sometimes not
//! at all; the player wants one every 20 ms. A short cushion is kept, which grows when packets come too late and
//! shrinks again while they do not, a missing packet is filled in, and a pile-up is cut down.
//!
//! A browser also sends packets with nothing in them, to probe how fast the connection is. They take a number of the
//! stream and carry no sound: they are stepped over, and count neither as sound held nor as lost.

use std::collections::BTreeMap;

/// One packet's length, seconds.
const FRAME_S: f64 = 0.02;
/// How many frames the player is given ahead.
const AHEAD: usize = 3;
/// The cushion in packets: where it starts (and never goes below), and how far it grows. 60 to 240 ms.
const LEAST: usize = 3;
const MOST: usize = 12;
/// Running dry and hearing more within this is lateness; after a longer silence it is the end of talking.
const LATE_WITHIN_S: f64 = 0.6;
/// The player is on its last frame for this long before a missing one is given up: it has a few milliseconds left.
const LAST_WAIT_S: f64 = 0.015;
/// This many packets without running dry, and the cushion shrinks by one.
const CALM: u32 = 500;
/// More than the cushion by this much is a pile-up.
const SLACK: usize = 6;
/// Longer holes are skipped, not filled in.
const MOST_FILLED: u64 = 5;
/// A jump this far in the numbers is another stream.
const NEW_STREAM: u64 = 500;
/// The most held at all, empty ones included.
const MOST_HELD: usize = 64;

#[derive(Debug, PartialEq)]
pub enum Frame {
    Packet(Vec<u8>),
    /// One that never came: the decoder guesses it.
    Conceal,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Counts {
    pub received: u32,
    /// Never came in time to be played.
    pub lost: u32,
    /// Ran out of sound while the friend was still talking.
    pub gaps: u32,
    /// Thrown away to catch up.
    pub skipped: u32,
    /// Packets with no sound in them.
    pub empty: u32,
}

pub struct Jitter {
    packets: BTreeMap<u64, Vec<u8>>,
    /// The number of the packet to be played next.
    next: Option<u64>,
    /// Filling the cushion before playing.
    filling: bool,
    cushion: usize,
    calm: u32,
    dry_at: Option<f64>,
    /// Since when the player has been on its last frame.
    last_frame_since: Option<f64>,
    heard_at: Option<f64>,
    /// The longest wait between two packets with sound since it was last asked for, seconds.
    longest_wait: f64,
    pub counts: Counts,
}

impl Default for Jitter {
    fn default() -> Self {
        Self {
            packets: BTreeMap::new(),
            next: None,
            filling: true,
            cushion: LEAST,
            calm: 0,
            dry_at: None,
            last_frame_since: None,
            heard_at: None,
            longest_wait: 0.0,
            counts: Counts::default(),
        }
    }
}

impl Jitter {
    pub fn push(&mut self, number: u64, packet: Vec<u8>, now: f64) {
        if let Some(next) = self.next {
            if number.abs_diff(next) > NEW_STREAM {
                self.clear();
            } else if number < next {
                // Its place was already filled in.
                return;
            }
        }
        if packet.is_empty() {
            self.counts.empty += 1;
            self.packets.insert(number, packet);
            self.cut_pile_up();
            return;
        }
        if let Some(before) = self.heard_at.replace(now) {
            self.longest_wait = self.longest_wait.max(now - before);
        }
        if self.dry_at.take().is_some_and(|dry| now - dry < LATE_WITHIN_S) {
            self.counts.gaps += 1;
            self.cushion = (self.cushion + 2).min(MOST);
            self.calm = 0;
        }
        self.counts.received += 1;
        self.calm += 1;
        if self.calm >= CALM {
            self.cushion = (self.cushion - 1).max(LEAST);
            self.calm = 0;
        }
        self.packets.insert(number, packet);
        self.cut_pile_up();
    }

    /// How many of the packets held have sound.
    fn sounds(&self) -> usize {
        self.packets.values().filter(|packet| !packet.is_empty()).count()
    }

    fn cut_pile_up(&mut self) {
        while self.sounds() > self.cushion + SLACK || self.packets.len() > MOST_HELD {
            let Some((_, dropped)) = self.packets.pop_first() else { return };
            self.counts.skipped += u32::from(!dropped.is_empty());
            // While filling, where to start is chosen when it is full.
            if self.next.is_some() {
                self.next = self.packets.keys().next().copied();
            }
        }
    }

    /// The longest wait between two packets with sound since the last call, milliseconds.
    pub fn take_longest_wait_ms(&mut self) -> u32 {
        (std::mem::take(&mut self.longest_wait) * 1000.0) as u32
    }

    /// The next frame for a player that still holds `queued` of them; `None` if it should wait.
    pub fn pull(&mut self, queued: usize, now: f64) -> Option<Frame> {
        if self.filling {
            if self.sounds() < self.cushion {
                return None;
            }
            self.filling = false;
            self.next = self.packets.keys().next().copied();
        }
        self.last_frame_since = match queued {
            1 => self.last_frame_since.or(Some(now)),
            _ => None,
        };
        if queued >= AHEAD {
            return None;
        }
        let mut next = self.next?;
        while self.packets.get(&next).is_some_and(Vec::is_empty) {
            self.packets.remove(&next);
            next += 1;
            self.next = Some(next);
        }
        if let Some(packet) = self.packets.remove(&next) {
            self.next = Some(next + 1);
            return Some(Frame::Packet(packet));
        }
        let Some(&first) = self.packets.keys().next().filter(|_| self.sounds() > 0) else {
            if queued == 0 {
                self.filling = true;
                self.dry_at = Some(now);
            }
            return None;
        };
        // Later ones are here. It may still come until the player is nearly out of sound.
        let nearly_out = queued == 0 || self.last_frame_since.is_some_and(|since| now - since >= LAST_WAIT_S);
        if !nearly_out {
            return None;
        }
        self.counts.lost += 1;
        self.last_frame_since = None;
        self.next = Some(if first - next > MOST_FILLED { first } else { next + 1 });
        Some(Frame::Conceal)
    }

    /// Nothing to do until a packet arrives.
    pub fn idle(&self) -> bool {
        self.filling && (self.sounds() < self.cushion)
    }

    pub fn cushion_ms(&self) -> u32 {
        (self.cushion as f64 * FRAME_S * 1000.0) as u32
    }

    /// Forgets the stream; the cushion it needed is kept.
    pub fn clear(&mut self) {
        self.packets.clear();
        self.next = None;
        self.filling = true;
        self.dry_at = None;
        self.last_frame_since = None;
        self.heard_at = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A player that eats one frame each 20 ms. `arrivals` are (when in ms, number); the result is what it was given.
    fn play(jitter: &mut Jitter, arrivals: &[(u32, u64)], until_ms: u32) -> Vec<Option<u64>> {
        play_with_empty(jitter, arrivals, &[], until_ms)
    }

    /// The same, where the numbers in `empty` are packets with nothing in them.
    fn play_with_empty(jitter: &mut Jitter, arrivals: &[(u32, u64)], empty: &[u64], until_ms: u32) -> Vec<Option<u64>> {
        let (mut queued, mut given) = (0usize, Vec::new());
        for ms in (0..until_ms).step_by(5) {
            let now = f64::from(ms) / 1000.0;
            for &(_, number) in arrivals.iter().filter(|a| a.0 == ms) {
                let packet = if empty.contains(&number) { Vec::new() } else { number.to_le_bytes().to_vec() };
                jitter.push(number, packet, now);
            }
            if ms % 20 == 0 && ms > 0 {
                queued = queued.saturating_sub(1);
            }
            while let Some(frame) = jitter.pull(queued, now) {
                queued += 1;
                given.push(match frame {
                    Frame::Packet(p) => Some(u64::from_le_bytes(p.try_into().unwrap())),
                    Frame::Conceal => None,
                });
            }
        }
        given
    }

    fn steady(numbers: impl IntoIterator<Item = u64>) -> Vec<(u32, u64)> {
        numbers.into_iter().map(|n| (n as u32 * 20, n)).collect()
    }

    #[test]
    fn one_lost_packet_costs_one_frame() {
        let mut jitter = Jitter::default();
        let given = play(&mut jitter, &steady((0..30).filter(|&n| n != 10)), 600);
        let wanted: Vec<_> = (0..30).map(|n| (n != 10).then_some(n)).collect();
        assert_eq!(given, wanted);
        assert_eq!((jitter.counts.lost, jitter.counts.gaps, jitter.counts.skipped), (1, 0, 0));
    }

    #[test]
    fn empty_packets_are_stepped_over() {
        // A packet with sound every 20 ms, and after every fourth an empty one that takes the next number.
        let (mut arrivals, mut empty, mut sound, mut number) = (Vec::new(), Vec::new(), Vec::new(), 0);
        for tick in 0..100 {
            arrivals.push((tick * 20, number));
            sound.push(Some(number));
            number += 1;
            if tick % 4 == 3 {
                arrivals.push((tick * 20, number));
                empty.push(number);
                number += 1;
            }
        }
        let mut jitter = Jitter::default();
        assert_eq!(play_with_empty(&mut jitter, &arrivals, &empty, 2000), sound);
        let counts = jitter.counts;
        assert_eq!((counts.received, counts.empty, counts.lost, counts.skipped), (100, 25, 0, 0));
        assert_eq!(jitter.take_longest_wait_ms(), 20);
    }

    #[test]
    fn swapped_and_late_packets_are_all_played() {
        let mut arrivals = steady(0..30);
        arrivals[10].0 += 25;
        arrivals[20].0 += 35;
        let mut jitter = Jitter::default();
        let given = play(&mut jitter, &arrivals, 640);
        assert_eq!(given, (0..30).map(Some).collect::<Vec<_>>());
    }

    #[test]
    fn a_stall_grows_the_cushion_and_loses_little() {
        // 200 ms of nothing, then the ten that were held up all at once.
        let arrivals: Vec<_> =
            steady(0..60).into_iter().map(|(ms, n)| (if (10..20).contains(&n) { 400 } else { ms }, n)).collect();
        let mut jitter = Jitter::default();
        let given = play(&mut jitter, &arrivals, 1400);
        assert_eq!(jitter.counts.gaps, 1);
        assert!(jitter.cushion_ms() > 60);
        assert!(given.iter().flatten().count() >= 55, "{given:?}");
    }

    #[test]
    fn silence_between_words_is_no_gap() {
        let arrivals: Vec<_> =
            steady(0..20).into_iter().map(|(ms, n)| (ms + if n >= 10 { 2000 } else { 0 }, n)).collect();
        let mut jitter = Jitter::default();
        assert_eq!(play(&mut jitter, &arrivals, 2600).len(), 20);
        assert_eq!((jitter.counts.gaps, jitter.cushion_ms()), (0, 60));
    }
}
