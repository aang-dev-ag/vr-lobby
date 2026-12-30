//! Whether the microphone carries speech, for the "talking" light.

/// Speech starts above this level and lasts above the lower one.
const OPEN: f32 = 0.025;
const HOLD: f32 = 0.012;
/// Frames of 20 ms it stays on through a pause between words.
const HANG: u32 = 12;

#[derive(Default)]
pub struct Gate {
    left: u32,
}

impl Gate {
    /// Takes one frame and says whether the player is talking.
    pub fn feed(&mut self, samples: &[f32]) -> bool {
        let power = samples.iter().map(|s| s * s).sum::<f32>() / samples.len().max(1) as f32;
        let level = power.sqrt();
        if level >= OPEN || (self.left > 0 && level >= HOLD) {
            self.left = HANG;
        } else {
            self.left = self.left.saturating_sub(1);
        }
        self.left > 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_on_speech_and_holds_over_a_pause() {
        let mut gate = Gate::default();
        assert!(!gate.feed(&[0.02; 960]));
        assert!(gate.feed(&[0.1; 960]));
        for _ in 0..HANG - 1 {
            assert!(gate.feed(&[0.0; 960]));
        }
        assert!(!gate.feed(&[0.0; 960]));
    }
}
