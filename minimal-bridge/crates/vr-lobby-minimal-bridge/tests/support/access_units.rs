//! What the sidecar does to a raw H.264 stream before the bridge sees it: the stand-in for it
//! in the tests.

use vr_lobby_minimal_bridge::video::h264::nal_starts;

const NAL_SLICE: u8 = 1;
const NAL_IDR: u8 = 5;
const NAL_SEI: u8 = 6;
const NAL_SPS: u8 = 7;
const NAL_PPS: u8 = 8;
const NAL_AUD: u8 = 9;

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

/// Cuts a stream into pictures. An encoder may code one picture as several slices, so a slice
/// begins a new one only when its `first_mb_in_slice` is 0: Exp-Golomb 0 is the single bit `1`.
pub fn split_access_units(stream: &[u8]) -> Vec<Vec<u8>> {
    let mut pictures = Vec::new();
    let mut current = Vec::new();
    let mut has_slice = false;
    for unit in units(stream) {
        let slice = matches!(unit.kind, NAL_SLICE | NAL_IDR);
        let begins = match unit.kind {
            NAL_AUD | NAL_SPS | NAL_PPS | NAL_SEI => has_slice,
            _ if slice => has_slice && unit.payload.first().is_some_and(|b| b & 0x80 != 0),
            _ => false,
        };
        if begins {
            pictures.push(std::mem::take(&mut current));
            has_slice = false;
        }
        current.extend_from_slice(unit.whole);
        has_slice |= slice;
    }
    if has_slice {
        pictures.push(current);
    }
    pictures
}
