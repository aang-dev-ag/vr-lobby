//! H.264 Annex-B access unit assembly and SPS/PPS caching for Moonlight frames.

use moonlight_common::types::video::{BufferType, FrameType, frame::VideoFrame};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssembledAu {
    pub pts_us: u64,
    pub keyframe: bool,
    pub data: Vec<u8>,
}

#[derive(Default)]
pub struct H264AuAssembler {
    cached_sps: Option<Vec<u8>>,
    cached_pps: Option<Vec<u8>>,
    last_pts_us: Option<u64>,
    fallback_step_us: u64,
}

impl H264AuAssembler {
    pub fn new(fps: u32) -> Self {
        let step = if fps > 0 {
            1_000_000u64 / u64::from(fps)
        } else {
            33_333
        };
        Self {
            cached_sps: None,
            cached_pps: None,
            last_pts_us: None,
            fallback_step_us: step,
        }
    }

    pub fn assemble<Buf: AsRef<[u8]>>(&mut self, frame: &VideoFrame<Buf>) -> Option<AssembledAu> {
        let bufs: Vec<(BufferType, &[u8])> = frame
            .buffers
            .iter()
            .map(|b| (b.buffer_type, b.data.as_ref()))
            .collect();
        let raw_pts_us = frame.metadata.timestamp.as_micros() as u64;
        self.assemble_parts(
            raw_pts_us,
            frame.parsed_frame_type == FrameType::Idr,
            &bufs,
        )
    }

    pub fn assemble_parts(
        &mut self,
        raw_pts_us: u64,
        parsed_idr: bool,
        buffers: &[(BufferType, &[u8])],
    ) -> Option<AssembledAu> {
        if buffers.is_empty() {
            return None;
        }

        let mut normalized = Vec::new();
        let mut has_sps = false;
        let mut has_pps = false;
        let mut has_idr_nal = false;

        for &(buf_type, slice) in buffers {
            if slice.is_empty() {
                continue;
            }
            let start = normalized.len();
            append_annex_b(slice, &mut normalized);
            let piece = &normalized[start..];

            if buf_type == BufferType::Sps || contains_nal_type(piece, 7) {
                has_sps = true;
                self.cached_sps = Some(piece.to_vec());
            }
            if buf_type == BufferType::Pps || contains_nal_type(piece, 8) {
                has_pps = true;
                self.cached_pps = Some(piece.to_vec());
            }
            if contains_nal_type(piece, 5) {
                has_idr_nal = true;
            }
        }

        if normalized.is_empty() {
            return None;
        }

        let keyframe = parsed_idr || has_idr_nal;
        let data = if keyframe && !has_sps {
            let mut with_params = Vec::with_capacity(
                normalized.len()
                    + self.cached_sps.as_ref().map_or(0, Vec::len)
                    + self.cached_pps.as_ref().map_or(0, Vec::len),
            );
            if let Some(ref sps) = self.cached_sps {
                with_params.extend_from_slice(sps);
            }
            if !has_pps
                && let Some(ref pps) = self.cached_pps
            {
                with_params.extend_from_slice(pps);
            }
            with_params.extend_from_slice(&normalized);
            with_params
        } else {
            normalized
        };

        let pts_us = match self.last_pts_us {
            None => {
                if raw_pts_us == 0 {
                    0
                } else {
                    raw_pts_us
                }
            }
            Some(prev) => {
                if raw_pts_us > prev {
                    raw_pts_us
                } else {
                    prev.saturating_add(self.fallback_step_us)
                }
            }
        };
        self.last_pts_us = Some(pts_us);

        Some(AssembledAu {
            pts_us,
            keyframe,
            data,
        })
    }
}

fn append_annex_b(data: &[u8], out: &mut Vec<u8>) {
    if data.starts_with(&[0, 0, 0, 1]) || data.starts_with(&[0, 0, 1]) {
        out.extend_from_slice(data);
    } else {
        out.extend_from_slice(&[0, 0, 0, 1]);
        out.extend_from_slice(data);
    }
}

pub fn contains_nal_type(data: &[u8], target: u8) -> bool {
    let mut i = 0;
    while i + 3 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 {
            if data[i + 2] == 1 {
                if (data[i + 3] & 0x1f) == target {
                    return true;
                }
                i += 4;
                continue;
            }
            if i + 4 < data.len() && data[i + 2] == 0 && data[i + 3] == 1 {
                if (data[i + 4] & 0x1f) == target {
                    return true;
                }
                i += 5;
                continue;
            }
        }
        i += 1;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assembles_sps_pps_idr_and_caches_for_bare_idr() {
        let mut asm = H264AuAssembler::new(30);
        let sps = [0x67, 0x64, 0x00, 0x28];
        let pps = [0x68, 0xee, 0x3c, 0x80];
        let idr = [0, 0, 0, 1, 0x65, 0x88, 0x84];

        let first = asm
            .assemble_parts(
                100_000,
                true,
                &[
                    (BufferType::Sps, &sps),
                    (BufferType::Pps, &pps),
                    (BufferType::PicData, &idr),
                ],
            )
            .unwrap();
        assert!(first.keyframe);
        assert_eq!(first.pts_us, 100_000);
        assert_eq!(
            first.data,
            vec![
                0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 0, 0, 0, 1, 0x68, 0xee, 0x3c, 0x80, 0, 0, 0, 1,
                0x65, 0x88, 0x84,
            ]
        );

        let bare_idr = asm
            .assemble_parts(133_333, true, &[(BufferType::PicData, &idr)])
            .unwrap();
        assert!(bare_idr.keyframe);
        assert_eq!(bare_idr.pts_us, 133_333);
        assert_eq!(bare_idr.data, first.data);
    }

    #[test]
    fn p_frame_passthrough_and_monotonic_pts_fallback() {
        let mut asm = H264AuAssembler::new(30);
        let p1 = [0, 0, 1, 0x41, 0x9a, 0x22];
        let first = asm
            .assemble_parts(0, false, &[(BufferType::PicData, &p1)])
            .unwrap();
        assert!(!first.keyframe);
        assert_eq!(first.pts_us, 0);
        assert_eq!(first.data, p1);

        let second = asm
            .assemble_parts(0, false, &[(BufferType::PicData, &p1)])
            .unwrap();
        assert!(!second.keyframe);
        assert_eq!(second.pts_us, 33_333);

        let third = asm
            .assemble_parts(10_000, false, &[(BufferType::PicData, &p1)])
            .unwrap();
        assert_eq!(third.pts_us, 66_666);
    }

    #[test]
    fn normalizes_missing_start_code_for_single_nal() {
        let mut asm = H264AuAssembler::new(60);
        let out = asm
            .assemble_parts(50_000, false, &[(BufferType::PicData, &[0x41, 0x01])])
            .unwrap();
        assert_eq!(out.data, vec![0, 0, 0, 1, 0x41, 0x01]);
    }
}
