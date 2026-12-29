//! The host's sound: Opus packets passed on as they are, with a time of our own.

use std::time::Duration;

/// Turns the host's packet times (milliseconds, from wherever it began to count) into times from
/// the first packet. A packet that was lost leaves its gap.
#[derive(Default)]
pub struct AudioClock {
    first_ms: Option<u32>,
}

impl AudioClock {
    pub fn pts_us(&mut self, timestamp: Duration) -> u64 {
        // The host counts in 32 bits.
        let now_ms = timestamp.as_millis() as u32;
        let first_ms = *self.first_ms.get_or_insert(now_ms);
        u64::from(now_ms.wrapping_sub(first_ms)) * 1000
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_count_from_the_first_packet_and_keep_gaps() {
        let mut clock = AudioClock::default();
        let at = |clock: &mut AudioClock, ms: u64| clock.pts_us(Duration::from_millis(ms));
        assert_eq!(at(&mut clock, 70_000), 0);
        assert_eq!(at(&mut clock, 70_005), 5_000);
        // Two packets were lost.
        assert_eq!(at(&mut clock, 70_020), 20_000);
    }

    #[test]
    fn the_hosts_counter_may_wrap() {
        let mut clock = AudioClock::default();
        let near_end = u64::from(u32::MAX) - 4;
        assert_eq!(clock.pts_us(Duration::from_millis(near_end)), 0);
        assert_eq!(clock.pts_us(Duration::from_millis(near_end + 5)), 5_000);
    }
}
