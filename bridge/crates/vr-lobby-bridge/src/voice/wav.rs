//! The two things the bridge does to a WAV: putting one around the raw sound a Wyoming server
//! sends, and correcting the lengths in one that was written while it was still being made.

/// `pcm` (little-endian, `width` bytes a sample) as a WAV.
pub fn wrap(rate: u32, width: u16, channels: u16, pcm: &[u8]) -> Vec<u8> {
    let data = u32::try_from(pcm.len()).unwrap_or(u32::MAX);
    let block = width.saturating_mul(channels);
    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&data.saturating_add(36).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&rate.saturating_mul(u32::from(block)).to_le_bytes());
    out.extend_from_slice(&block.to_le_bytes());
    out.extend_from_slice(&width.saturating_mul(8).to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data.to_le_bytes());
    out.extend_from_slice(pcm);
    out
}

fn length_at(bytes: &[u8], at: usize) -> Option<u32> {
    let four = bytes.get(at..at + 4)?;
    four.try_into().ok().map(u32::from_le_bytes)
}

/// A server that streams its answer cannot know how long it will be, and writes 0 or the largest
/// number (Kokoro-FastAPI does). Not every player of sounds takes that.
pub fn correct_lengths(audio: &mut [u8]) {
    if audio.get(..4) != Some(b"RIFF") || audio.get(8..12) != Some(b"WAVE") {
        return;
    }
    let Ok(total) = u32::try_from(audio.len()) else {
        return;
    };
    let mut at = 12;
    while let Some(length) = length_at(audio, at + 4) {
        let rest = total.saturating_sub(at as u32 + 8);
        if audio.get(at..at + 4) == Some(b"data") {
            if length > rest || (length == 0 && rest > 0) {
                audio[at + 4..at + 8].copy_from_slice(&rest.to_le_bytes());
                audio[4..8].copy_from_slice(&(total - 8).to_le_bytes());
            }
            return;
        }
        if length > rest {
            return;
        }
        // A chunk of odd length is followed by a byte of padding.
        at += 8 + length as usize + (length as usize & 1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wav_is_put_around_the_sound_and_streamed_lengths_are_corrected() {
        let wav = wrap(22_050, 2, 1, &[1, 2, 3, 4]);
        assert_eq!(crate::assets::sniff(&wav), Some("audio/wav"));
        assert_eq!(
            (length_at(&wav, 4), length_at(&wav, 40)),
            (Some(40), Some(4))
        );
        for placeholder in [0, u32::MAX] {
            let mut streamed = wav.clone();
            streamed[4..8].copy_from_slice(&placeholder.to_le_bytes());
            streamed[40..44].copy_from_slice(&placeholder.to_le_bytes());
            correct_lengths(&mut streamed);
            assert_eq!(streamed, wav, "{placeholder}");
        }
        // A right one, and what is no WAV, stay as they are.
        for bytes in [wav, b"RIFF\xff\xff\xff\xffWAVEda".to_vec(), b"ID3".to_vec()] {
            let mut same = bytes.clone();
            correct_lengths(&mut same);
            assert_eq!(same, bytes);
        }
    }
}
