//! Safe FFI wrapper over system `libopus.so.0` (48 kHz mono VOIP, 20 ms frames,
//! in-band FEC, DTX, PLC). Software NEON Opus uses <1-2% of 1 core on SD 8 Gen 3.

use std::ffi::{c_int, c_void};
use std::ptr::NonNull;

use anyhow::{bail, Result};

pub const OPUS_SAMPLE_RATE: u32 = 48_000;
pub const OPUS_CHANNELS: u32 = 1;
pub const OPUS_FRAME_SAMPLES: usize = 960; // 20 ms @ 48 kHz
pub const OPUS_MAX_PACKET_BYTES: usize = 4000;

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
}

unsafe impl Send for OpusDecoder {}

impl OpusDecoder {
    pub fn new() -> Result<Self> {
        let mut err: c_int = 0;
        let raw = unsafe {
            opus_decoder_create(OPUS_SAMPLE_RATE as i32, OPUS_CHANNELS as c_int, &mut err)
        };
        let ptr = NonNull::new(raw).ok_or_else(|| anyhow::anyhow!("opus_decoder_create failed: {err}"))?;
        if err != 0 {
            unsafe { opus_decoder_destroy(ptr.as_ptr()) };
            bail!("opus_decoder_create error {err}");
        }
        Ok(Self { ptr })
    }

    pub fn decode_i16(&mut self, packet: &[u8], out: &mut [i16]) -> Result<usize> {
        let n = unsafe {
            opus_decode(
                self.ptr.as_ptr(),
                packet.as_ptr(),
                packet.len().min(i32::MAX as usize) as i32,
                out.as_mut_ptr(),
                out.len() as c_int,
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
        let n = unsafe {
            opus_decode(
                self.ptr.as_ptr(),
                std::ptr::null(),
                0,
                out.as_mut_ptr(),
                out.len().min(OPUS_FRAME_SAMPLES) as c_int,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opus_roundtrip_and_plc() {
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
}
