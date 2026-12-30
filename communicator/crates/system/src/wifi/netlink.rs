//! Generic netlink messages for nl80211, built and read as bytes.

#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use super::{Interface, Interfaces};

const HEADER: usize = 16;
const GENL_HEADER: usize = 4;
pub const NLM_F_REQUEST: u16 = 1;
pub const NLM_F_DUMP: u16 = 0x300;
pub const NLMSG_ERROR: u16 = 2;
pub const NLMSG_DONE: u16 = 3;
pub const GENL_ID_CTRL: u16 = 16;
pub const CTRL_CMD_GETFAMILY: u8 = 3;
pub const CTRL_ATTR_FAMILY_ID: u16 = 1;
pub const CTRL_ATTR_FAMILY_NAME: u16 = 2;
pub const CMD_GET_INTERFACE: u8 = 5;
pub const CMD_GET_STATION: u8 = 17;
pub const ATTR_IFINDEX: u16 = 3;
const ATTR_IFNAME: u16 = 4;
const ATTR_IFTYPE: u16 = 5;
const ATTR_STA_INFO: u16 = 21;
const ATTR_WIPHY_FREQ: u16 = 38;
const ATTR_CHANNEL_WIDTH: u16 = 159;
const IFTYPE_STATION: u32 = 2;
const IFTYPE_AP: u32 = 3;
const INFO_SIGNAL: u16 = 7;
const INFO_TX_BITRATE: u16 = 8;
const INFO_SIGNAL_AVG: u16 = 13;
const INFO_RX_BITRATE: u16 = 14;
const INFO_BEACON_SIGNAL_AVG: u16 = 30;
const INFO_ACK_SIGNAL: u16 = 34;
const INFO_ACK_SIGNAL_AVG: u16 = 35;
const RATE_BITRATE: u16 = 1;
const RATE_BITRATE32: u16 = 5;

fn aligned(len: usize) -> usize {
    (len + 3) & !3
}

pub fn push_attribute(out: &mut Vec<u8>, kind: u16, payload: &[u8]) {
    out.extend_from_slice(&((4 + payload.len()) as u16).to_ne_bytes());
    out.extend_from_slice(&kind.to_ne_bytes());
    out.extend_from_slice(payload);
    out.resize(aligned(out.len()), 0);
}

/// One request: netlink header, generic netlink header, attributes.
pub fn request(family: u16, flags: u16, seq: u32, command: u8, attributes: &[u8]) -> Vec<u8> {
    let len = (HEADER + GENL_HEADER + attributes.len()) as u32;
    let mut out = Vec::with_capacity(len as usize);
    out.extend_from_slice(&len.to_ne_bytes());
    out.extend_from_slice(&family.to_ne_bytes());
    out.extend_from_slice(&flags.to_ne_bytes());
    out.extend_from_slice(&seq.to_ne_bytes());
    out.extend_from_slice(&0u32.to_ne_bytes());
    out.extend_from_slice(&[command, 1, 0, 0]);
    out.extend_from_slice(attributes);
    out
}

fn u16_at(bytes: &[u8], at: usize) -> Option<u16> {
    bytes.get(at..at + 2)?.try_into().ok().map(u16::from_ne_bytes)
}

fn u32_at(bytes: &[u8], at: usize) -> Option<u32> {
    bytes.get(at..at + 4)?.try_into().ok().map(u32::from_ne_bytes)
}

/// The messages of one datagram as (type, body after the netlink header).
pub fn messages(mut bytes: &[u8]) -> impl Iterator<Item = (u16, &[u8])> {
    std::iter::from_fn(move || {
        let len = u32_at(bytes, 0)? as usize;
        let kind = u16_at(bytes, 4)?;
        let body = bytes.get(HEADER..len)?;
        bytes = bytes.get(aligned(len)..).unwrap_or_default();
        Some((kind, body))
    })
}

/// The attributes as (type without its flag bits, payload).
pub fn attributes(mut bytes: &[u8]) -> impl Iterator<Item = (u16, &[u8])> {
    std::iter::from_fn(move || {
        let len = usize::from(u16_at(bytes, 0)?);
        let kind = u16_at(bytes, 2)? & 0x3fff;
        let payload = bytes.get(4..len)?;
        bytes = bytes.get(aligned(len)..).unwrap_or_default();
        Some((kind, payload))
    })
}

fn find(bytes: &[u8], wanted: u16) -> Option<&[u8]> {
    attributes(bytes).find(|&(kind, _)| kind == wanted).map(|(_, payload)| payload)
}

/// The attributes of a generic netlink message's body.
pub fn genl_attributes(body: &[u8]) -> &[u8] {
    body.get(GENL_HEADER..).unwrap_or_default()
}

fn text(payload: &[u8]) -> String {
    let end = payload.iter().position(|&b| b == 0).unwrap_or(payload.len());
    String::from_utf8_lossy(&payload[..end]).into_owned()
}

fn width_mhz(code: u32) -> u32 {
    // 20_NOHT, 20, 40, 80, 80P80, 160, 5, 10, 1, 2, 4, 8, 16, 320
    const WIDTHS: [u32; 14] = [20, 20, 40, 80, 160, 160, 5, 10, 1, 2, 4, 8, 16, 320];
    WIDTHS.get(code as usize).copied().unwrap_or(0)
}

/// Adds one interface of a `GET_INTERFACE` dump: the first access point and the first station count.
pub fn add_interface(found: &mut Interfaces, body: &[u8]) {
    let attrs = genl_attributes(body);
    let number = |kind| find(attrs, kind).and_then(|p| u32_at(p, 0));
    let (Some(kind), Some(index), Some(name)) = (number(ATTR_IFTYPE), number(ATTR_IFINDEX), find(attrs, ATTR_IFNAME))
    else {
        return;
    };
    let interface = Interface {
        index,
        name: text(name),
        freq_mhz: number(ATTR_WIPHY_FREQ).unwrap_or(0),
        width_mhz: number(ATTR_CHANNEL_WIDTH).map_or(0, width_mhz),
        ip: String::new(),
    };
    match kind {
        IFTYPE_AP => found.access_point.get_or_insert(interface),
        IFTYPE_STATION => found.station.get_or_insert(interface),
        _ => return,
    };
}

/// The peer's side of a link.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Station {
    pub signal_dbm: f64,
    pub tx_mbps: f64,
    pub rx_mbps: f64,
}

fn bitrate(info: &[u8], kind: u16) -> f64 {
    let Some(rate) = find(info, kind) else { return f64::NAN };
    let wide = find(rate, RATE_BITRATE32).and_then(|p| u32_at(p, 0));
    let narrow = find(rate, RATE_BITRATE).and_then(|p| u16_at(p, 0)).map(u32::from);
    wide.or(narrow).map_or(f64::NAN, |hundred_kbps| f64::from(hundred_kbps) / 10.0)
}

/// Which signal is meant depends on the side: the access point goes by the acknowledgements, a station by what it hears.
fn signal(info: &[u8], managed: bool) -> f64 {
    let order = if managed {
        [INFO_SIGNAL, INFO_BEACON_SIGNAL_AVG, INFO_SIGNAL_AVG, INFO_ACK_SIGNAL_AVG]
    } else {
        [INFO_ACK_SIGNAL_AVG, INFO_ACK_SIGNAL, INFO_SIGNAL_AVG, INFO_SIGNAL]
    };
    order
        .into_iter()
        .filter_map(|kind| find(info, kind).and_then(|p| p.first()).map(|&b| b as i8))
        .find(|&dbm| dbm != 0)
        .map_or(f64::NAN, f64::from)
}

/// One entry of a `GET_STATION` dump.
pub fn station(body: &[u8], managed: bool) -> Option<Station> {
    let info = find(genl_attributes(body), ATTR_STA_INFO)?;
    Some(Station {
        signal_dbm: signal(info, managed),
        tx_mbps: bitrate(info, INFO_TX_BITRATE),
        rx_mbps: bitrate(info, INFO_RX_BITRATE),
    })
}
