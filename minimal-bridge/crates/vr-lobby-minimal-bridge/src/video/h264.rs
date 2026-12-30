//! The pictures as they pass, and of H.264 in Annex B form what the forwarder needs to know.
//! Nothing is decoded.

use std::sync::Arc;

const NAL_IDR: u8 = 5;
const NAL_SPS: u8 = 7;
const NAL_PPS: u8 = 8;

/// One picture, as a viewer is sent it.
#[derive(Debug, PartialEq, Eq)]
pub struct AccessUnit {
    pub pts_us: u64,
    pub keyframe: bool,
    /// Annex B. A keyframe begins with its parameter sets.
    pub data: Vec<u8>,
}

/// Where each NAL unit's start code begins, and where its header is.
pub fn nal_starts(data: &[u8]) -> Vec<(usize, usize)> {
    let mut found = Vec::new();
    let mut at = 0;
    while at + 3 <= data.len() {
        if data[at..at + 3] == [0, 0, 1] {
            // A zero before it belongs to the start code.
            let begin = if at > 0 && data[at - 1] == 0 {
                at - 1
            } else {
                at
            };
            at += 3;
            found.push((begin, at));
        } else {
            at += 1;
        }
    }
    found
}

struct Unit<'a> {
    /// With its start code.
    whole: &'a [u8],
    kind: u8,
    /// What follows the header byte.
    payload: &'a [u8],
}

fn units(data: &[u8]) -> Vec<Unit<'_>> {
    let found = nal_starts(data);
    found
        .iter()
        .enumerate()
        .filter_map(|(i, &(begin, header))| {
            let end = found.get(i + 1).map_or(data.len(), |next| next.0);
            let kind = data.get(header)? & 0x1f;
            Some(Unit {
                whole: &data[begin..end],
                kind,
                payload: data.get(header + 1..end).unwrap_or_default(),
            })
        })
        .collect()
}

/// `profile_idc`, the constraint flags and `level_idc`, of the first parameter set.
fn profile_level(data: &[u8]) -> Option<[u8; 3]> {
    let sps = units(data).into_iter().find(|u| u.kind == NAL_SPS)?;
    sps.payload.get(..3)?.try_into().ok()
}

/// `profile_idc` and the constraint flags.
pub fn profile(data: &[u8]) -> Option<(u8, u8)> {
    profile_level(data).map(|[profile, flags, _]| (profile, flags))
}

/// The WebCodecs name of the codec, `avc1.PPCCLL`.
pub fn codec_string(data: &[u8]) -> Option<String> {
    profile_level(data).map(|[p, c, l]| format!("avc1.{p:02x}{c:02x}{l:02x}"))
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
        for unit in units(&data) {
            match unit.kind {
                NAL_SPS => {
                    self.sps = unit.whole.to_vec();
                    sps = true;
                }
                NAL_PPS => {
                    self.pps = unit.whole.to_vec();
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

/// Holds a viewer's pictures back until a keyframe: at the start, and after a gap.
#[derive(Debug, Default)]
pub struct KeyframeGate {
    open: bool,
}

impl KeyframeGate {
    /// Whether this picture is to be sent.
    pub fn admit(&mut self, unit: &AccessUnit) -> bool {
        self.open |= unit.keyframe;
        self.open
    }

    /// Something was lost: wait for the next keyframe.
    pub fn close(&mut self) {
        self.open = false;
    }
}
