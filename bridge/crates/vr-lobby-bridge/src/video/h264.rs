//! H.264 in Annex B form: what the forwarder needs to know of it. Nothing is decoded.

use std::sync::Arc;

const NAL_SLICE: u8 = 1;
const NAL_IDR: u8 = 5;
const NAL_SEI: u8 = 6;
const NAL_SPS: u8 = 7;
const NAL_PPS: u8 = 8;
const NAL_AUD: u8 = 9;

/// One picture, as a viewer is sent it.
#[derive(Debug, PartialEq, Eq)]
pub struct AccessUnit {
    pub pts_us: u64,
    pub keyframe: bool,
    /// Annex B. A keyframe begins with its parameter sets.
    pub data: Vec<u8>,
}

/// Where each NAL unit's start code begins, and where the unit after it does.
fn starts(data: &[u8]) -> impl Iterator<Item = (usize, usize)> {
    let mut at = 0;
    std::iter::from_fn(move || {
        while at + 3 <= data.len() {
            if data[at..at + 3] == [0, 0, 1] {
                // A zero before it belongs to the start code.
                let begin = if at > 0 && data[at - 1] == 0 {
                    at - 1
                } else {
                    at
                };
                let unit = at + 3;
                at = unit;
                return Some((begin, unit));
            }
            at += 1;
        }
        None
    })
}

/// Each NAL unit with its start code.
pub fn units(data: &[u8]) -> Vec<(&[u8], u8)> {
    let found: Vec<(usize, usize)> = starts(data).collect();
    found
        .iter()
        .enumerate()
        .filter_map(|(i, &(begin, unit))| {
            let end = found.get(i + 1).map_or(data.len(), |next| next.0);
            let kind = data.get(unit)? & 0x1f;
            Some((&data[begin..end], kind))
        })
        .collect()
}

/// The first byte of a unit after its start code and header.
fn payload_byte(unit: &[u8]) -> Option<u8> {
    let code = if unit.starts_with(&[0, 0, 1]) { 3 } else { 4 };
    unit.get(code + 1).copied()
}

/// Cuts a stream into pictures. An encoder may code one picture as several slices, so a slice
/// begins a new one only when its `first_mb_in_slice` is 0: Exp-Golomb 0 is the single bit `1`.
pub fn split_access_units(stream: &[u8]) -> Vec<Vec<u8>> {
    let mut pictures = Vec::new();
    let mut current = Vec::new();
    let mut has_slice = false;
    for (unit, kind) in units(stream) {
        let slice = matches!(kind, NAL_SLICE | NAL_IDR);
        let begins = match kind {
            NAL_AUD | NAL_SPS | NAL_PPS | NAL_SEI => has_slice,
            _ if slice => has_slice && payload_byte(unit).is_some_and(|b| b & 0x80 != 0),
            _ => false,
        };
        if begins {
            pictures.push(std::mem::take(&mut current));
            has_slice = false;
        }
        current.extend_from_slice(unit);
        has_slice |= slice;
    }
    if has_slice {
        pictures.push(current);
    }
    pictures
}

/// `profile_idc` and the constraint flags, of the first parameter set.
pub fn profile(data: &[u8]) -> Option<(u8, u8)> {
    let (unit, _) = units(data).into_iter().find(|(_, kind)| *kind == NAL_SPS)?;
    let header = if unit.starts_with(&[0, 0, 1]) { 3 } else { 4 };
    Some((*unit.get(header + 1)?, *unit.get(header + 2)?))
}

/// The WebCodecs name of the codec, `avc1.PPCCLL`.
pub fn codec_string(data: &[u8]) -> Option<String> {
    let (unit, _) = units(data).into_iter().find(|(_, kind)| *kind == NAL_SPS)?;
    let header = if unit.starts_with(&[0, 0, 1]) { 3 } else { 4 };
    let bytes = unit.get(header + 1..header + 4)?;
    Some(format!(
        "avc1.{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2]
    ))
}

/// Keeps the last parameter sets and puts them before a keyframe that comes without, so that a
/// viewer can start at any keyframe.
#[derive(Default)]
pub struct Parameters {
    sps: Vec<u8>,
    pps: Vec<u8>,
}

impl Parameters {
    pub fn take(&mut self, pts_us: u64, flagged: bool, data: Vec<u8>) -> Arc<AccessUnit> {
        let (mut sps, mut pps, mut idr) = (false, false, false);
        for (unit, kind) in units(&data) {
            match kind {
                NAL_SPS => {
                    self.sps = unit.to_vec();
                    sps = true;
                }
                NAL_PPS => {
                    self.pps = unit.to_vec();
                    pps = true;
                }
                NAL_IDR => idr = true,
                _ => {}
            }
        }
        let keyframe = flagged || idr;
        let data = if keyframe && !sps {
            let mut whole = self.sps.clone();
            if !pps {
                whole.extend_from_slice(&self.pps);
            }
            whole.extend_from_slice(&data);
            whole
        } else {
            data
        };
        Arc::new(AccessUnit {
            pts_us,
            keyframe,
            data,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SPS: &[u8] = &[0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0x8c];
    const PPS: &[u8] = &[0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80];
    /// `first_mb_in_slice` 0: the picture's first slice.
    const IDR_FIRST: &[u8] = &[0, 0, 0, 1, 0x65, 0x88, 0x84];
    /// A later slice of the same picture.
    const IDR_MORE: &[u8] = &[0, 0, 1, 0x65, 0x04, 0x22];
    const P_FIRST: &[u8] = &[0, 0, 0, 1, 0x41, 0x9a, 0x02];
    const P_MORE: &[u8] = &[0, 0, 1, 0x41, 0x02, 0x9a];

    #[test]
    fn several_slices_are_one_picture() {
        let stream = [
            SPS, PPS, IDR_FIRST, IDR_MORE, IDR_MORE, P_FIRST, P_MORE, P_FIRST,
        ]
        .concat();
        let pictures = split_access_units(&stream);
        assert_eq!(
            pictures,
            [
                [SPS, PPS, IDR_FIRST, IDR_MORE, IDR_MORE].concat(),
                [P_FIRST, P_MORE].concat(),
                P_FIRST.to_vec(),
            ]
        );
    }

    #[test]
    fn a_keyframe_gets_the_parameter_sets_it_lacks() {
        let mut parameters = Parameters::default();
        let first = parameters.take(0, true, [SPS, PPS, IDR_FIRST].concat());
        assert!(first.keyframe);
        let between = parameters.take(1, false, P_FIRST.to_vec());
        assert!(!between.keyframe);
        assert_eq!(between.data, P_FIRST);
        let bare = parameters.take(2, false, IDR_FIRST.to_vec());
        assert!(bare.keyframe, "seen by its NAL type");
        assert_eq!(bare.data, first.data);
        assert_eq!(profile(&bare.data), Some((0x42, 0xc0)));
        assert_eq!(codec_string(&bare.data).as_deref(), Some("avc1.42c01f"));
        assert_eq!(codec_string(P_FIRST), None);
    }
}
