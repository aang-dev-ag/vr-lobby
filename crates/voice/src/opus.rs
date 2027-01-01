//! Safe FFI wrapper over system `libopus.so.0` (48 kHz mono VOIP, 20 ms frames,
//! in-band FEC, DTX, PLC). Software NEON Opus uses <1-2% of 1 core on SD 8 Gen 3.

use std::ffi::{c_int, c_void};
use std::ptr::NonNull;

use anyhow::{bail, Result};

pub const OPUS_SAMPLE_RATE: u32 = 48_000;
pub const OPUS_CHANNELS: u32 = 1;
pub const OPUS_FRAME_SAMPLES: usize = 960; // 20 ms @ 48 kHz
pub const OPUS_MAX_PACKET_BYTES: usize = 4000;
const OPUS_MAX_FRAME_SAMPLES: usize = 5760; // 120 ms @ 48 kHz per channel
const MAX_OGG_OPUS_FRAMES: usize = 300 * OPUS_SAMPLE_RATE as usize; // 14_400_000 frames (5 min)
const MAX_OGG_PACKET_BYTES: usize = 4 * 1024 * 1024;
const OGG_FLAG_CONTINUATION: u8 = 0x01;
const OGG_FLAG_BOS: u8 = 0x02;
const OGG_FLAG_EOS: u8 = 0x04;

const OPUS_APPLICATION_VOIP: c_int = 2048;
const OPUS_SET_BITRATE_REQUEST: c_int = 4002;
const OPUS_SET_VBR_REQUEST: c_int = 4006;
const OPUS_SET_COMPLEXITY_REQUEST: c_int = 4010;
const OPUS_SET_INBAND_FEC_REQUEST: c_int = 4012;
const OPUS_SET_PACKET_LOSS_PERC_REQUEST: c_int = 4014;
const OPUS_SET_DTX_REQUEST: c_int = 4016;

extern "C" {
    fn opus_encoder_create(
        fs: i32,
        channels: c_int,
        application: c_int,
        error: *mut c_int,
    ) -> *mut c_void;
    fn opus_encoder_destroy(st: *mut c_void);
    fn opus_encoder_ctl(st: *mut c_void, request: c_int, ...) -> c_int;
    fn opus_encode_float(
        st: *mut c_void,
        pcm: *const f32,
        frame_size: c_int,
        data: *mut u8,
        max_data_bytes: i32,
    ) -> i32;

    fn opus_decoder_create(fs: i32, channels: c_int, error: *mut c_int) -> *mut c_void;
    fn opus_decoder_destroy(st: *mut c_void);
    fn opus_decode(
        st: *mut c_void,
        data: *const u8,
        len: i32,
        pcm: *mut i16,
        frame_size: c_int,
        decode_fec: c_int,
    ) -> c_int;
}

pub struct OpusEncoder {
    ptr: NonNull<c_void>,
}

unsafe impl Send for OpusEncoder {}

impl OpusEncoder {
    pub fn new_voip(bitrate_bps: i32) -> Result<Self> {
        let mut err: c_int = 0;
        let raw = unsafe {
            opus_encoder_create(
                OPUS_SAMPLE_RATE as i32,
                OPUS_CHANNELS as c_int,
                OPUS_APPLICATION_VOIP,
                &mut err,
            )
        };
        let ptr = NonNull::new(raw).ok_or_else(|| anyhow::anyhow!("opus_encoder_create failed: {err}"))?;
        if err != 0 {
            unsafe { opus_encoder_destroy(ptr.as_ptr()) };
            bail!("opus_encoder_create error {err}");
        }
        let enc = Self { ptr };
        unsafe {
            opus_encoder_ctl(enc.ptr.as_ptr(), OPUS_SET_BITRATE_REQUEST, bitrate_bps);
            opus_encoder_ctl(enc.ptr.as_ptr(), OPUS_SET_VBR_REQUEST, 1 as c_int);
            opus_encoder_ctl(enc.ptr.as_ptr(), OPUS_SET_COMPLEXITY_REQUEST, 5 as c_int);
            opus_encoder_ctl(enc.ptr.as_ptr(), OPUS_SET_INBAND_FEC_REQUEST, 1 as c_int);
            opus_encoder_ctl(enc.ptr.as_ptr(), OPUS_SET_PACKET_LOSS_PERC_REQUEST, 10 as c_int);
            opus_encoder_ctl(enc.ptr.as_ptr(), OPUS_SET_DTX_REQUEST, 1 as c_int);
        }
        Ok(enc)
    }

    pub fn encode_f32(&mut self, pcm: &[f32], out: &mut [u8]) -> Result<usize> {
        if pcm.len() != OPUS_FRAME_SAMPLES {
            bail!("expected {OPUS_FRAME_SAMPLES} samples, got {}", pcm.len());
        }
        let n = unsafe {
            opus_encode_float(
                self.ptr.as_ptr(),
                pcm.as_ptr(),
                OPUS_FRAME_SAMPLES as c_int,
                out.as_mut_ptr(),
                out.len().min(i32::MAX as usize) as i32,
            )
        };
        if n < 0 {
            bail!("opus_encode_float failed: {n}");
        }
        Ok(n as usize)
    }
}

impl Drop for OpusEncoder {
    fn drop(&mut self) {
        unsafe { opus_encoder_destroy(self.ptr.as_ptr()) };
    }
}

pub struct OpusDecoder {
    ptr: NonNull<c_void>,
    channels: u16,
}

unsafe impl Send for OpusDecoder {}

impl OpusDecoder {
    pub fn new() -> Result<Self> {
        Self::new_with_channels(OPUS_CHANNELS as u16)
    }

    pub fn new_with_channels(channels: u16) -> Result<Self> {
        if !matches!(channels, 1 | 2) {
            bail!("unsupported Opus channel count: {channels}");
        }
        let mut err: c_int = 0;
        let raw = unsafe {
            opus_decoder_create(OPUS_SAMPLE_RATE as i32, c_int::from(channels), &mut err)
        };
        let ptr = NonNull::new(raw).ok_or_else(|| anyhow::anyhow!("opus_decoder_create failed: {err}"))?;
        if err != 0 {
            unsafe { opus_decoder_destroy(ptr.as_ptr()) };
            bail!("opus_decoder_create error {err}");
        }
        Ok(Self { ptr, channels })
    }

    pub fn decode_i16(&mut self, packet: &[u8], out: &mut [i16]) -> Result<usize> {
        // libopus takes no bytes for a lost packet and invents sound for all the room there is in `out`.
        if packet.is_empty() {
            bail!("an Opus packet with nothing in it");
        }
        let frame_size = out.len() / usize::from(self.channels);
        let n = unsafe {
            opus_decode(
                self.ptr.as_ptr(),
                packet.as_ptr(),
                packet.len().min(i32::MAX as usize) as i32,
                out.as_mut_ptr(),
                frame_size.min(i32::MAX as usize) as c_int,
                0,
            )
        };
        if n < 0 {
            bail!("opus_decode failed: {n}");
        }
        Ok(n as usize)
    }

    /// Generates one 20 ms Packet Loss Concealment frame.
    pub fn decode_plc(&mut self, out: &mut [i16]) -> Result<usize> {
        let frame_size = (out.len() / usize::from(self.channels)).min(OPUS_FRAME_SAMPLES);
        let n = unsafe {
            opus_decode(
                self.ptr.as_ptr(),
                std::ptr::null(),
                0,
                out.as_mut_ptr(),
                frame_size as c_int,
                0,
            )
        };
        if n < 0 {
            bail!("opus_decode PLC failed: {n}");
        }
        Ok(n as usize)
    }
}

impl Drop for OpusDecoder {
    fn drop(&mut self) {
        unsafe { opus_decoder_destroy(self.ptr.as_ptr()) };
    }
}

struct OggPacket {
    data: Vec<u8>,
    granule_pos: Option<u64>,
}

struct OpusHead {
    channels: u16,
    pre_skip: u16,
    output_gain: i16,
}

fn parse_ogg_packets(bytes: &[u8]) -> Result<Vec<OggPacket>> {
    if bytes.is_empty() {
        bail!("empty Ogg stream");
    }
    let mut pos = 0usize;
    let mut first_page = true;
    let mut expected_serial = 0u32;
    let mut in_packet = false;
    let mut current_packet = Vec::new();
    let mut packets = Vec::new();

    while pos < bytes.len() {
        let header_end = pos
            .checked_add(27)
            .filter(|&end| end <= bytes.len())
            .ok_or_else(|| anyhow::anyhow!("truncated Ogg page header at offset {pos}"))?;
        let header = &bytes[pos..header_end];
        if &header[0..4] != b"OggS" {
            bail!("invalid Ogg page magic at offset {pos}");
        }
        if header[4] != 0 {
            bail!("unsupported Ogg version {} at offset {pos}", header[4]);
        }
        let header_type = header[5];
        let is_continuation = (header_type & OGG_FLAG_CONTINUATION) != 0;
        let is_bos = (header_type & OGG_FLAG_BOS) != 0;
        let is_eos = (header_type & OGG_FLAG_EOS) != 0;
        let granule_raw = u64::from_le_bytes(header[6..14].try_into().unwrap());
        let page_granule = if granule_raw == u64::MAX {
            None
        } else {
            Some(granule_raw)
        };
        let serial = u32::from_le_bytes(header[14..18].try_into().unwrap());
        let page_segments = usize::from(header[26]);

        if first_page {
            if !is_bos {
                bail!("first Ogg page missing BOS flag");
            }
            if is_continuation {
                bail!("first Ogg page must not set continuation flag");
            }
            expected_serial = serial;
            first_page = false;
        } else if serial != expected_serial {
            bail!("unexpected Ogg bitstream serial 0x{serial:08x} (expected 0x{expected_serial:08x})");
        }

        if is_continuation && !in_packet {
            bail!("Ogg continuation flag set without unfinished packet at offset {pos}");
        }
        if !is_continuation && in_packet {
            bail!("missing Ogg continuation flag for unfinished packet at offset {pos}");
        }

        let seg_table_end = header_end
            .checked_add(page_segments)
            .filter(|&end| end <= bytes.len())
            .ok_or_else(|| anyhow::anyhow!("truncated Ogg segment table at offset {pos}"))?;
        let seg_table = &bytes[header_end..seg_table_end];
        let body_len = seg_table.iter().try_fold(0usize, |acc, &len| {
            acc.checked_add(usize::from(len))
                .ok_or_else(|| anyhow::anyhow!("Ogg page body length overflow"))
        })?;
        let body_end = seg_table_end
            .checked_add(body_len)
            .filter(|&end| end <= bytes.len())
            .ok_or_else(|| anyhow::anyhow!("truncated Ogg page body at offset {pos}"))?;
        let body = &bytes[seg_table_end..body_end];

        let mut body_off = 0usize;
        let first_completed_idx = packets.len();
        for &seg_len_u8 in seg_table {
            let seg_len = usize::from(seg_len_u8);
            let seg_end = body_off + seg_len;
            if current_packet.len().saturating_add(seg_len) > MAX_OGG_PACKET_BYTES {
                bail!("Ogg packet exceeds maximum size of {MAX_OGG_PACKET_BYTES} bytes");
            }
            current_packet.extend_from_slice(&body[body_off..seg_end]);
            body_off = seg_end;
            if seg_len_u8 < 255 {
                packets.push(OggPacket {
                    data: std::mem::take(&mut current_packet),
                    granule_pos: None,
                });
                in_packet = false;
            } else {
                in_packet = true;
            }
        }
        // Per RFC 3533, a page's granule position applies to the last packet ending on it.
        if packets.len() > first_completed_idx {
            if let Some(last) = packets.last_mut() {
                last.granule_pos = page_granule;
            }
        }

        pos = body_end;
        if is_eos {
            if in_packet {
                bail!("Ogg EOS page ends mid-packet");
            }
            break;
        }
    }

    if in_packet {
        bail!("truncated Ogg stream ends mid-packet");
    }
    Ok(packets)
}

fn parse_opus_head(packet: &[u8]) -> Result<OpusHead> {
    if packet.len() < 19 || &packet[0..8] != b"OpusHead" {
        bail!("missing or invalid OpusHead packet");
    }
    let version = packet[8];
    if version != 1 {
        bail!("unsupported OpusHead version: {version}");
    }
    let channel_count = packet[9];
    if !matches!(channel_count, 1 | 2) {
        bail!("unsupported Opus channel count: {channel_count}");
    }
    let pre_skip = u16::from_le_bytes(packet[10..12].try_into().unwrap());
    let output_gain = i16::from_le_bytes(packet[16..18].try_into().unwrap());
    let mapping_family = packet[18];
    if mapping_family != 0 && packet.len() < 21 + usize::from(channel_count) {
        bail!("truncated OpusHead channel mapping table");
    }
    Ok(OpusHead {
        channels: u16::from(channel_count),
        pre_skip,
        output_gain,
    })
}

/// Decodes a single-stream Ogg Opus file into interleaved 48 kHz `i16` PCM.
/// Returns `(pcm_samples, channels)` where `channels` is `1` or `2`.
pub fn decode_ogg_opus_pcm48k(bytes: &[u8]) -> Result<(Vec<i16>, u16)> {
    let packets = parse_ogg_packets(bytes)?;
    let mut iter = packets.into_iter();
    let head_pkt = iter
        .next()
        .ok_or_else(|| anyhow::anyhow!("Ogg stream missing OpusHead packet"))?;
    let head = parse_opus_head(&head_pkt.data)?;

    let tags_pkt = iter
        .next()
        .ok_or_else(|| anyhow::anyhow!("Ogg stream missing OpusTags packet"))?;
    if tags_pkt.data.len() < 8 || &tags_pkt.data[0..8] != b"OpusTags" {
        bail!("missing or invalid OpusTags packet");
    }

    let mut decoder = OpusDecoder::new_with_channels(head.channels)?;
    let ch = usize::from(head.channels);
    let mut frame_buf = vec![0i16; OPUS_MAX_FRAME_SAMPLES * ch];
    let mut out = Vec::new();
    let mut remaining_pre_skip = usize::from(head.pre_skip);
    let mut total_frames = 0usize;
    let mut last_audio_granule: Option<u64> = None;
    let gain_linear = if head.output_gain != 0 {
        Some(10_f64.powf(f64::from(head.output_gain) / 5120.0))
    } else {
        None
    };

    for pkt in iter {
        if pkt.data.is_empty() {
            continue;
        }
        if let Some(g) = pkt.granule_pos {
            last_audio_granule = Some(g);
        }
        let decoded_frames = decoder.decode_i16(&pkt.data, &mut frame_buf)?;
        let drop_frames = remaining_pre_skip.min(decoded_frames);
        remaining_pre_skip -= drop_frames;
        let keep_frames = decoded_frames - drop_frames;
        if keep_frames == 0 {
            continue;
        }
        if total_frames.saturating_add(keep_frames) > MAX_OGG_OPUS_FRAMES {
            bail!("Ogg Opus audio exceeds maximum duration of 300 s");
        }
        let slice = &frame_buf[drop_frames * ch..decoded_frames * ch];
        if let Some(gain) = gain_linear {
            out.reserve(slice.len());
            for &sample in slice {
                let scaled = (f64::from(sample) * gain)
                    .round()
                    .clamp(f64::from(i16::MIN), f64::from(i16::MAX)) as i16;
                out.push(scaled);
            }
        } else {
            out.extend_from_slice(slice);
        }
        total_frames += keep_frames;
    }

    if let Some(granule) = last_audio_granule {
        if granule > 0 {
            let valid_frames = granule.saturating_sub(u64::from(head.pre_skip));
            if let Ok(target_frames) = usize::try_from(valid_frames) {
                if target_frames < total_frames {
                    out.truncate(target_frames * ch);
                }
            }
        }
    }

    Ok((out, head.channels))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_opus_head(channels: u8, pre_skip: u16, output_gain: i16) -> Vec<u8> {
        let mut head = Vec::with_capacity(19);
        head.extend_from_slice(b"OpusHead");
        head.push(1); // version
        head.push(channels);
        head.extend_from_slice(&pre_skip.to_le_bytes());
        head.extend_from_slice(&OPUS_SAMPLE_RATE.to_le_bytes());
        head.extend_from_slice(&output_gain.to_le_bytes());
        head.push(0); // channel mapping family
        head
    }

    fn build_ogg_page(
        serial: u32,
        seq: u32,
        header_type: u8,
        granule_pos: u64,
        packets: &[&[u8]],
    ) -> Vec<u8> {
        let mut segments = Vec::new();
        let mut body = Vec::new();
        for pkt in packets {
            let mut remaining = pkt.len();
            while remaining >= 255 {
                segments.push(255u8);
                remaining -= 255;
            }
            segments.push(remaining as u8);
            body.extend_from_slice(pkt);
        }
        let mut page = Vec::with_capacity(27 + segments.len() + body.len());
        page.extend_from_slice(b"OggS");
        page.push(0); // version
        page.push(header_type);
        page.extend_from_slice(&granule_pos.to_le_bytes());
        page.extend_from_slice(&serial.to_le_bytes());
        page.extend_from_slice(&seq.to_le_bytes());
        page.extend_from_slice(&0u32.to_le_bytes()); // CRC (not validated by extractor)
        page.push(segments.len() as u8);
        page.extend_from_slice(&segments);
        page.extend_from_slice(&body);
        page
    }

    fn build_raw_ogg_page(
        serial: u32,
        seq: u32,
        header_type: u8,
        granule_pos: u64,
        segments: &[u8],
        body: &[u8],
    ) -> Vec<u8> {
        let mut page = Vec::with_capacity(27 + segments.len() + body.len());
        page.extend_from_slice(b"OggS");
        page.push(0);
        page.push(header_type);
        page.extend_from_slice(&granule_pos.to_le_bytes());
        page.extend_from_slice(&serial.to_le_bytes());
        page.extend_from_slice(&seq.to_le_bytes());
        page.extend_from_slice(&0u32.to_le_bytes());
        page.push(segments.len() as u8);
        page.extend_from_slice(segments);
        page.extend_from_slice(body);
        page
    }

    fn encode_sine_packets(frames: usize) -> Vec<Vec<u8>> {
        let mut enc = OpusEncoder::new_voip(40_000).unwrap();
        let mut out = Vec::with_capacity(frames);
        let mut pkt = [0u8; OPUS_MAX_PACKET_BYTES];
        for frame in 0..frames {
            let pcm_in: Vec<f32> = (0..OPUS_FRAME_SAMPLES)
                .map(|i| {
                    let t = (frame * OPUS_FRAME_SAMPLES + i) as f32 / OPUS_SAMPLE_RATE as f32;
                    0.4 * (2.0 * std::f32::consts::PI * 440.0 * t).sin()
                })
                .collect();
            let len = enc.encode_f32(&pcm_in, &mut pkt).unwrap();
            out.push(pkt[..len].to_vec());
        }
        out
    }

    #[test]
    fn opus_roundtrip_and_plc() {
        // No bytes would be taken for a lost packet, and 120 ms made up for them.
        assert!(OpusDecoder::new().unwrap().decode_i16(&[], &mut [0; 5760]).is_err());
        let mut enc = OpusEncoder::new_voip(40_000).unwrap();
        let mut dec = OpusDecoder::new().unwrap();
        let mut pkt = [0u8; OPUS_MAX_PACKET_BYTES];
        let mut pcm_out = [0i16; OPUS_FRAME_SAMPLES * 2];

        let mut max_amp = 0i16;
        for frame in 0..10 {
            let pcm_in: Vec<f32> = (0..OPUS_FRAME_SAMPLES)
                .map(|i| {
                    let t = (frame * OPUS_FRAME_SAMPLES + i) as f32 / OPUS_SAMPLE_RATE as f32;
                    0.4 * (2.0 * std::f32::consts::PI * 440.0 * t).sin()
                })
                .collect();
            let len = enc.encode_f32(&pcm_in, &mut pkt).unwrap();
            assert!(len > 0);
            let n = dec.decode_i16(&pkt[..len], &mut pcm_out).unwrap();
            assert_eq!(n, OPUS_FRAME_SAMPLES);
            for &s in &pcm_out[..n] {
                max_amp = max_amp.max(s.saturating_abs());
            }
        }
        assert!(max_amp > 2000, "decoded sine should be audible (got {max_amp})");

        let plc_n = dec.decode_plc(&mut pcm_out).unwrap();
        assert_eq!(plc_n, OPUS_FRAME_SAMPLES);
    }

    #[test]
    fn decode_ogg_opus_sine_preskip_and_tail_trim() {
        let packets = encode_sine_packets(10);
        let pkt_refs: Vec<&[u8]> = packets.iter().map(Vec::as_slice).collect();
        let tags = b"OpusTags\x00\x00\x00\x00\x00\x00\x00\x00";
        let serial = 0x1234_5678;

        // Baseline without pre_skip or tail trimming.
        let mut ogg_no_skip = Vec::new();
        ogg_no_skip.extend(build_ogg_page(serial, 0, OGG_FLAG_BOS, 0, &[&build_opus_head(1, 0, 0)]));
        ogg_no_skip.extend(build_ogg_page(serial, 1, 0, 0, &[tags]));
        ogg_no_skip.extend(build_ogg_page(serial, 2, OGG_FLAG_EOS, u64::MAX, &pkt_refs));
        let (pcm_no_skip, ch) = decode_ogg_opus_pcm48k(&ogg_no_skip).unwrap();
        assert_eq!(ch, 1);
        assert_eq!(pcm_no_skip.len(), 10 * OPUS_FRAME_SAMPLES);

        // With pre_skip = 312 and no granule trim.
        let mut ogg_skip = Vec::new();
        ogg_skip.extend(build_ogg_page(serial, 0, OGG_FLAG_BOS, 0, &[&build_opus_head(1, 312, 0)]));
        ogg_skip.extend(build_ogg_page(serial, 1, 0, 0, &[tags]));
        ogg_skip.extend(build_ogg_page(serial, 2, OGG_FLAG_EOS, u64::MAX, &pkt_refs));
        let (pcm_skip, ch) = decode_ogg_opus_pcm48k(&ogg_skip).unwrap();
        assert_eq!(ch, 1);
        assert_eq!(pcm_skip.len(), 10 * OPUS_FRAME_SAMPLES - 312);
        assert_eq!(&pcm_skip[..], &pcm_no_skip[312..]);
        let max_amp = pcm_skip.iter().map(|s| s.saturating_abs()).max().unwrap();
        assert!(max_amp > 2000, "decoded Ogg Opus sine should be audible (got {max_amp})");

        // With pre_skip = 312 and EOS granule trimming to 8000 samples after pre_skip.
        let mut ogg_trim = Vec::new();
        ogg_trim.extend(build_ogg_page(serial, 0, OGG_FLAG_BOS, 0, &[&build_opus_head(1, 312, 0)]));
        ogg_trim.extend(build_ogg_page(serial, 1, 0, 0, &[tags]));
        ogg_trim.extend(build_ogg_page(serial, 2, OGG_FLAG_EOS, 312 + 8000, &pkt_refs));
        let (pcm_trim, ch) = decode_ogg_opus_pcm48k(&ogg_trim).unwrap();
        assert_eq!(ch, 1);
        assert_eq!(pcm_trim.len(), 8000);
        assert_eq!(&pcm_trim[..], &pcm_skip[..8000]);
    }

    #[test]
    fn decode_ogg_opus_stereo_gain_and_continuation_pages() {
        let packets = encode_sine_packets(4);
        let pkt_refs: Vec<&[u8]> = packets.iter().map(Vec::as_slice).collect();
        let serial = 0xCAFE_BABE;

        // Build OpusTags > 255 bytes split across two pages via continuation lacing.
        let mut tags = Vec::new();
        tags.extend_from_slice(b"OpusTags");
        tags.extend(std::iter::repeat_n(b'x', 300));

        let mut ogg = Vec::new();
        // -6 dB output gain (-6 * 256 = -1536) and stereo decoding.
        ogg.extend(build_ogg_page(serial, 0, OGG_FLAG_BOS, 0, &[&build_opus_head(2, 0, -1536)]));
        ogg.extend(build_raw_ogg_page(serial, 1, 0, 0, &[255], &tags[..255]));
        ogg.extend(build_raw_ogg_page(
            serial,
            2,
            OGG_FLAG_CONTINUATION,
            0,
            &[(tags.len() - 255) as u8],
            &tags[255..],
        ));
        ogg.extend(build_ogg_page(serial, 3, OGG_FLAG_EOS, u64::MAX, &pkt_refs));

        let (pcm_attenuated, ch) = decode_ogg_opus_pcm48k(&ogg).unwrap();
        assert_eq!(ch, 2);
        assert_eq!(pcm_attenuated.len(), 4 * OPUS_FRAME_SAMPLES * 2);

        let mut ogg_unity = Vec::new();
        ogg_unity.extend(build_ogg_page(serial, 0, OGG_FLAG_BOS, 0, &[&build_opus_head(2, 0, 0)]));
        ogg_unity.extend(build_ogg_page(serial, 1, 0, 0, &[&tags]));
        ogg_unity.extend(build_ogg_page(serial, 2, OGG_FLAG_EOS, u64::MAX, &pkt_refs));
        let (pcm_unity, _) = decode_ogg_opus_pcm48k(&ogg_unity).unwrap();

        let peak_unity = pcm_unity.iter().map(|s| s.saturating_abs()).max().unwrap() as f64;
        let peak_atten = pcm_attenuated.iter().map(|s| s.saturating_abs()).max().unwrap() as f64;
        let ratio = peak_atten / peak_unity;
        assert!(
            (ratio - 0.501).abs() < 0.05,
            "expected ~-6 dB ratio (~0.501), got {ratio}"
        );
    }

    #[test]
    fn decode_ogg_opus_rejects_invalid_and_truncated_inputs() {
        let serial = 7;
        let tags = b"OpusTags\x00\x00";

        // Empty input.
        assert!(decode_ogg_opus_pcm48k(&[]).is_err());

        // Bad magic.
        assert!(decode_ogg_opus_pcm48k(b"NotOggS\x00").is_err());

        // Wrong Ogg version.
        let mut bad_ver = build_ogg_page(serial, 0, OGG_FLAG_BOS, 0, &[&build_opus_head(1, 0, 0)]);
        bad_ver[4] = 1;
        assert!(decode_ogg_opus_pcm48k(&bad_ver).is_err());

        // Missing BOS flag.
        let no_bos = build_ogg_page(serial, 0, 0, 0, &[&build_opus_head(1, 0, 0)]);
        assert!(decode_ogg_opus_pcm48k(&no_bos).is_err());

        // Truncated page body.
        let mut valid = Vec::new();
        valid.extend(build_ogg_page(serial, 0, OGG_FLAG_BOS, 0, &[&build_opus_head(1, 0, 0)]));
        valid.extend(build_ogg_page(serial, 1, OGG_FLAG_EOS, 0, &[tags]));
        assert!(decode_ogg_opus_pcm48k(&valid[..valid.len() - 3]).is_err());

        // Truncated mid-packet (unfinished 255-byte segment).
        let mut mid_pkt = Vec::new();
        mid_pkt.extend(build_ogg_page(serial, 0, OGG_FLAG_BOS, 0, &[&build_opus_head(1, 0, 0)]));
        mid_pkt.extend(build_raw_ogg_page(serial, 1, 0, 0, &[255], &[0u8; 255]));
        assert!(decode_ogg_opus_pcm48k(&mid_pkt).is_err());

        // Continuation flag without prior unfinished packet.
        let mut bad_cont = Vec::new();
        bad_cont.extend(build_ogg_page(serial, 0, OGG_FLAG_BOS, 0, &[&build_opus_head(1, 0, 0)]));
        bad_cont.extend(build_ogg_page(serial, 1, OGG_FLAG_CONTINUATION | OGG_FLAG_EOS, 0, &[tags]));
        assert!(decode_ogg_opus_pcm48k(&bad_cont).is_err());

        // Non-Opus header.
        let mut vorbis = Vec::new();
        vorbis.extend(build_ogg_page(serial, 0, OGG_FLAG_BOS, 0, &[b"\x01vorbis\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"]));
        vorbis.extend(build_ogg_page(serial, 1, OGG_FLAG_EOS, 0, &[tags]));
        assert!(decode_ogg_opus_pcm48k(&vorbis).is_err());

        // Unsupported channel count (3).
        let mut ch3 = Vec::new();
        ch3.extend(build_ogg_page(serial, 0, OGG_FLAG_BOS, 0, &[&build_opus_head(3, 0, 0)]));
        ch3.extend(build_ogg_page(serial, 1, OGG_FLAG_EOS, 0, &[tags]));
        assert!(decode_ogg_opus_pcm48k(&ch3).is_err());

        // Missing OpusTags.
        let no_tags = build_ogg_page(serial, 0, OGG_FLAG_BOS | OGG_FLAG_EOS, 0, &[&build_opus_head(1, 0, 0)]);
        assert!(decode_ogg_opus_pcm48k(&no_tags).is_err());
    }
}
