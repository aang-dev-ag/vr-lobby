//! What is done to sound and to what was made of it: PCM16 little-endian mono throughout.

use vr_lobby_bridge_proto::stt::SAMPLE_RATE;

/// Bytes of one second at [`SAMPLE_RATE`].
pub const BYTES_PER_SECOND: usize = SAMPLE_RATE as usize * 2;
const HEADER_BYTES: usize = 44;
/// RMS (of full scale 1.0, about -44 dB) under which a stretch counts as a pause.
const PAUSE_RMS: f64 = 0.006;
const PAUSE_BYTES: usize = BYTES_PER_SECOND * 3 / 10;

pub fn seconds(bytes: usize) -> f64 {
    bytes as f64 / BYTES_PER_SECOND as f64
}

fn samples(pcm: &[u8]) -> impl Iterator<Item = i16> + '_ {
    pcm.as_chunks::<2>()
        .0
        .iter()
        .map(|b| i16::from_le_bytes(*b))
}

fn rms(pcm: &[u8]) -> f64 {
    let (sum, n) = samples(pcm).fold((0.0, 0u32), |(sum, n), s| {
        let v = f64::from(s) / 32768.0;
        (sum + v * v, n + 1)
    });
    if n == 0 {
        0.0
    } else {
        (sum / f64::from(n)).sqrt()
    }
}

/// True when the last 300 ms of `pcm` hold no speech.
pub fn ends_in_pause(pcm: &[u8]) -> bool {
    pcm.len() >= PAUSE_BYTES && rms(&pcm[pcm.len() - PAUSE_BYTES..]) < PAUSE_RMS
}

/// Where to cut `pcm` between words, somewhere from `from` to `to`: the middle of the last pause
/// there. Without one, and with `forced`, the quietest spot in the later half. An even offset.
pub fn cut_point(pcm: &[u8], from: usize, to: usize, forced: bool) -> Option<usize> {
    let to = to.min(pcm.len());
    let window = BYTES_PER_SECOND / 5;
    let step = window / 4;
    let mut start = to.checked_sub(window)? & !1;
    let mut quietest = (f64::MAX, None);
    while start >= from {
        let loud = rms(&pcm[start..start + window]);
        let middle = (start + window / 2) & !1;
        if loud < PAUSE_RMS {
            return Some(middle);
        }
        if start >= from.midpoint(to) && loud < quietest.0 {
            quietest = (loud, Some(middle));
        }
        match start.checked_sub(step) {
            Some(before) => start = before & !1,
            None => break,
        }
    }
    quietest.1.filter(|_| forced)
}

/// A WAV file of `pcm`.
pub fn wav(pcm: &[u8]) -> Vec<u8> {
    let data = u32::try_from(pcm.len()).unwrap_or(u32::MAX - 36);
    let mut out = Vec::with_capacity(HEADER_BYTES + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(data + 36).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    out.extend_from_slice(&(SAMPLE_RATE * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data.to_le_bytes());
    out.extend_from_slice(pcm);
    out
}

/// The sound of a WAV file of 16-bit mono PCM, brought to [`SAMPLE_RATE`].
pub fn read_wav(file: &[u8]) -> Result<Vec<u8>, &'static str> {
    let shape = "the file is not a WAV of 16-bit mono PCM";
    if file.len() < 12 || &file[..4] != b"RIFF" || &file[8..12] != b"WAVE" {
        return Err(shape);
    }
    let u16_at = |b: &[u8], at: usize| u16::from_le_bytes([b[at], b[at + 1]]);
    let u32_at = |b: &[u8], at: usize| u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]]);
    let (mut at, mut rate) = (12, None);
    while at + 8 <= file.len() {
        let id = &file[at..at + 4];
        let size = u32_at(file, at + 4) as usize;
        let body = &file[at + 8..file.len().min((at + 8).saturating_add(size))];
        match id {
            b"fmt " if body.len() >= 16 => {
                let (format, channels, bits) = (u16_at(body, 0), u16_at(body, 2), u16_at(body, 14));
                // 0xfffe is the extensible format, which ffmpeg writes for plain PCM too.
                if ![1, 0xfffe].contains(&format) || channels != 1 || bits != 16 {
                    return Err(shape);
                }
                rate = Some(u32_at(body, 4));
            }
            b"data" => {
                let rate = rate.ok_or(shape)?;
                if !(8_000..=192_000).contains(&rate) {
                    return Err(shape);
                }
                let pcm = &body[..body.len() & !1];
                return Ok(Resampler::new(SAMPLE_RATE, rate).map_or_else(
                    || pcm.to_vec(),
                    |_| Resampler::between(rate, SAMPLE_RATE).push(pcm),
                ));
            }
            _ => {}
        }
        at = (at + 8).saturating_add(size + (size & 1));
    }
    Err(shape)
}

/// Changes the sample rate of a stream that arrives in pieces, by straight lines between samples.
/// Good enough for speech going up (16 to 24 kHz), which is what it is for.
pub struct Resampler {
    /// Input samples per output sample.
    step: f64,
    /// Where the next output sample is, counted from `previous`.
    at: f64,
    previous: Option<i16>,
}

impl Resampler {
    /// None when the rates are the same and nothing has to be done.
    pub fn new(from: u32, to: u32) -> Option<Self> {
        (from != to).then(|| Self::between(from, to))
    }

    fn between(from: u32, to: u32) -> Self {
        Self {
            step: f64::from(from) / f64::from(to),
            at: 0.0,
            previous: None,
        }
    }

    pub fn push(&mut self, pcm: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity((pcm.len() as f64 / self.step) as usize + 4);
        for sample in samples(pcm) {
            let Some(previous) = self.previous.replace(sample) else {
                continue;
            };
            while self.at < 1.0 {
                let v = f64::from(previous) + (f64::from(sample) - f64::from(previous)) * self.at;
                out.extend_from_slice(&(v.round() as i16).to_le_bytes());
                self.at += self.step;
            }
            self.at -= 1.0;
        }
        out
    }
}

/// What a transcriber wrote, as one line: without time stamps, line breaks and control characters.
/// Empty when all it heard was a sound (`[BLANK_AUDIO]`, `(music)`).
pub fn clean_transcript(raw: &str) -> String {
    let lines = raw.lines().map(|line| {
        let line = line.trim_start();
        match line.strip_prefix('[').and_then(|rest| rest.split_once(']')) {
            Some((stamp, rest)) if stamp.contains("-->") => rest,
            _ => line,
        }
    });
    let mut text = String::new();
    for word in lines
        .flat_map(|l| l.split(|c: char| c.is_whitespace() || c.is_control()))
        .filter(|w| !w.is_empty())
    {
        if !text.is_empty() {
            text.push(' ');
        }
        text.push_str(word);
    }
    if only_sounds(&text) {
        String::new()
    } else {
        text
    }
}

fn only_sounds(text: &str) -> bool {
    let mut rest = text.trim_start();
    while !rest.is_empty() {
        let end = match rest.chars().next() {
            Some('[') => ']',
            Some('(') => ')',
            _ => return false,
        };
        match rest.split_once(end) {
            Some((_, after)) => rest = after.trim_start(),
            None => return false,
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(bytes: usize) -> Vec<u8> {
        (0..bytes / 2)
            .flat_map(|i| (if i % 40 < 20 { 8000i16 } else { -8000 }).to_le_bytes())
            .collect()
    }

    #[test]
    fn wav_there_and_back() {
        let pcm = tone(BYTES_PER_SECOND);
        assert_eq!(read_wav(&wav(&pcm)).unwrap(), pcm);
        assert!(read_wav(b"RIFF....WAVE").is_err());
        assert!(read_wav(b"nothing").is_err());
    }

    #[test]
    fn resampling_keeps_the_length_in_time() {
        let mut up = Resampler::new(16_000, 24_000).unwrap();
        let out: usize = tone(BYTES_PER_SECOND)
            .chunks(1234 * 2)
            .map(|c| up.push(c).len())
            .sum();
        assert!((out as i64 - 48_000).abs() <= 4, "{out}");
        assert!(Resampler::new(16_000, 16_000).is_none());
    }

    #[test]
    fn pauses_are_found() {
        let mut pcm = tone(BYTES_PER_SECOND * 2);
        assert!(!ends_in_pause(&pcm));
        assert_eq!(cut_point(&pcm, 0, pcm.len(), false), None);
        let forced = cut_point(&pcm, 0, pcm.len(), true).unwrap();
        assert!(forced >= pcm.len() / 2 - BYTES_PER_SECOND / 5);
        pcm.extend(vec![0; BYTES_PER_SECOND / 2]);
        assert!(ends_in_pause(&pcm));
        pcm.extend(tone(BYTES_PER_SECOND));
        let cut = cut_point(&pcm, BYTES_PER_SECOND, pcm.len(), false).unwrap();
        assert!(
            (BYTES_PER_SECOND * 2..BYTES_PER_SECOND * 5 / 2).contains(&cut),
            "{cut}"
        );
        assert_eq!(cut % 2, 0);
    }

    #[test]
    fn transcripts_are_cleaned() {
        assert_eq!(
            clean_transcript("[00:00.000 --> 00:02.000]  Hello\nthere\u{7} "),
            "Hello there"
        );
        assert_eq!(clean_transcript("[BLANK_AUDIO] (music)"), "");
        assert_eq!(clean_transcript("press [x] to go"), "press [x] to go");
    }
}
