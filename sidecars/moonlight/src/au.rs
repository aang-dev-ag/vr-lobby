//! Access unit assembly for Moonlight frames: Annex-B with its parameter sets cached for H.264 and
//! H.265, the bytes as they are for AV1.

use moonlight_common::types::video::{BufferType, FrameType, frame::VideoFrame};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, clap::ValueEnum)]
pub enum Codec {
    #[default]
    H264,
    H265,
    Av1,
}

/// What a NAL unit is to a decoder that starts in the middle.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Nal {
    /// A parameter set, in the order they are sent: video (H.265), sequence, picture.
    Parameters(usize),
    /// A picture that needs no other.
    Whole,
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssembledAu {
    pub pts_us: u64,
    pub keyframe: bool,
    pub data: Vec<u8>,
}

#[derive(Default)]
pub struct AuAssembler {
    codec: Codec,
    /// The latest parameter sets, by their place in [`Nal::Parameters`].
    cached: [Option<Vec<u8>>; 3],
    last_pts_us: Option<u64>,
    fallback_step_us: u64,
}

impl AuAssembler {
    pub fn new(codec: Codec, fps: u32) -> Self {
        let step = if fps > 0 {
            1_000_000u64 / u64::from(fps)
        } else {
            33_333
        };
        Self {
            codec,
            fallback_step_us: step,
            ..Self::default()
        }
    }

    pub fn assemble<Buf: AsRef<[u8]>>(&mut self, frame: &VideoFrame<Buf>) -> Option<AssembledAu> {
        let bufs: Vec<(BufferType, &[u8])> = frame
            .buffers
            .iter()
            .map(|b| (b.buffer_type, b.data.as_ref()))
            .collect();
        let raw_pts_us = frame.metadata.timestamp.as_micros() as u64;
        self.assemble_parts(raw_pts_us, frame.parsed_frame_type == FrameType::Idr, &bufs)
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
        let mut has = [false; 3];
        let mut whole = false;

        for &(buf_type, slice) in buffers {
            if slice.is_empty() {
                continue;
            }
            // AV1 has no start codes and keeps its configuration in the frame itself.
            if self.codec == Codec::Av1 {
                normalized.extend_from_slice(slice);
                continue;
            }
            let start = normalized.len();
            append_annex_b(slice, &mut normalized);
            let piece = &normalized[start..];
            let named = match buf_type {
                BufferType::Vps => Some(0),
                BufferType::Sps => Some(1),
                BufferType::Pps => Some(2),
                BufferType::PicData => None,
            };
            for header in nal_headers(piece) {
                match classify(self.codec, header) {
                    Nal::Parameters(at) => {
                        has[at] = true;
                        self.cached[at] = Some(piece.to_vec());
                    }
                    Nal::Whole => whole = true,
                    Nal::Other => {}
                }
            }
            if let Some(at) = named {
                has[at] = true;
                self.cached[at] = Some(piece.to_vec());
            }
        }

        if normalized.is_empty() {
            return None;
        }

        let keyframe = parsed_idr || whole;
        let data = if keyframe && !has[1] {
            let mut with_params: Vec<u8> = self
                .cached
                .iter()
                .enumerate()
                .filter(|(at, _)| !has[*at])
                .filter_map(|(_, set)| set.as_deref())
                .flatten()
                .copied()
                .collect();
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

/// The first byte of each NAL unit of an Annex-B piece.
fn nal_headers(data: &[u8]) -> impl Iterator<Item = u8> {
    data.windows(3)
        .enumerate()
        .filter(|(_, code)| *code == [0, 0, 1])
        .filter_map(|(at, _)| data.get(at + 3).copied())
}

fn classify(codec: Codec, header: u8) -> Nal {
    match codec {
        Codec::H264 => match header & 0x1f {
            7 => Nal::Parameters(1),
            8 => Nal::Parameters(2),
            5 => Nal::Whole,
            _ => Nal::Other,
        },
        Codec::H265 => match (header >> 1) & 0x3f {
            32 => Nal::Parameters(0),
            33 => Nal::Parameters(1),
            34 => Nal::Parameters(2),
            16..=21 => Nal::Whole,
            _ => Nal::Other,
        },
        Codec::Av1 => Nal::Other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assembles_sps_pps_idr_and_caches_for_bare_idr() {
        let mut asm = AuAssembler::new(Codec::H264, 30);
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
        let mut asm = AuAssembler::new(Codec::H264, 30);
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
        let mut asm = AuAssembler::new(Codec::H264, 60);
        let out = asm
            .assemble_parts(50_000, false, &[(BufferType::PicData, &[0x41, 0x01])])
            .unwrap();
        assert_eq!(out.data, vec![0, 0, 0, 1, 0x41, 0x01]);
    }

    #[test]
    fn h265_and_av1_keyframes() {
        let mut asm = AuAssembler::new(Codec::H265, 30);
        let vps = [0x40, 0x01, 0xaa];
        let sps = [0x42, 0x01, 0xbb];
        let pps = [0x44, 0x01, 0xcc];
        let idr = [0x26, 0x01, 0xdd];
        let first = asm
            .assemble_parts(
                1,
                false,
                &[
                    (BufferType::Vps, &vps),
                    (BufferType::Sps, &sps),
                    (BufferType::Pps, &pps),
                    (BufferType::PicData, &idr),
                ],
            )
            .unwrap();
        assert!(first.keyframe);
        let bare = asm
            .assemble_parts(2, true, &[(BufferType::PicData, &idr)])
            .unwrap();
        assert_eq!(bare.data, first.data);

        let mut asm = AuAssembler::new(Codec::Av1, 30);
        let obu = [0x0a, 0x0b, 0x00, 0x00, 0x01];
        let unit = asm
            .assemble_parts(1, true, &[(BufferType::PicData, &obu)])
            .unwrap();
        assert_eq!((unit.keyframe, unit.data.as_slice()), (true, &obu[..]));
    }
}
