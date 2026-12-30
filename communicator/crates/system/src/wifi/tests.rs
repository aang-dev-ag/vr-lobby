use super::netlink::{self, push_attribute};
use super::*;

/// A generic netlink body: header and attributes.
fn body(attributes: &[(u16, Vec<u8>)]) -> Vec<u8> {
    let mut out = vec![0u8; 4];
    for (kind, payload) in attributes {
        push_attribute(&mut out, *kind, payload);
    }
    out
}

fn number(v: u32) -> Vec<u8> {
    v.to_ne_bytes().to_vec()
}

#[test]
fn interfaces_and_stations() {
    let mut found = Interfaces::default();
    let access_point =
        body(&[(5, number(3)), (3, number(7)), (4, b"ap0\0".to_vec()), (38, number(6295)), (159, number(5))]);
    let station = body(&[(5, number(2)), (3, number(8)), (4, b"wlan0\0".to_vec())]);
    netlink::add_interface(&mut found, &access_point);
    netlink::add_interface(&mut found, &station);
    let ap = found.access_point.unwrap();
    assert_eq!((ap.index, ap.name.as_str(), ap.freq_mhz, ap.width_mhz), (7, "ap0", 6295, 160));
    assert_eq!(found.station.unwrap().width_mhz, 0);

    let mut rate = Vec::new();
    push_attribute(&mut rate, 1, &1000u16.to_ne_bytes());
    push_attribute(&mut rate, 5, &24019u32.to_ne_bytes());
    let mut info = Vec::new();
    push_attribute(&mut info, 7, &[(-40i8) as u8]);
    push_attribute(&mut info, 35, &[(-38i8) as u8]);
    push_attribute(&mut info, 8, &rate);
    let peer = body(&[(21, info)]);
    let as_ap = netlink::station(&peer, false).unwrap();
    assert_eq!((as_ap.signal_dbm, as_ap.tx_mbps), (-38.0, 2401.9));
    assert!(as_ap.rx_mbps.is_nan());
    assert_eq!(netlink::station(&peer, true).unwrap().signal_dbm, -40.0);
    assert!(netlink::station(&body(&[]), true).is_none());
}

#[test]
fn messages_split_and_survive_cut_input() {
    let mut datagram = netlink::request(20, netlink::NLM_F_REQUEST, 1, 5, &[]);
    datagram.extend(netlink::request(netlink::NLMSG_DONE, 0, 1, 0, &[]));
    let kinds: Vec<u16> = netlink::messages(&datagram).map(|(kind, _)| kind).collect();
    assert_eq!(kinds, [20, netlink::NLMSG_DONE]);
    assert_eq!(netlink::messages(&datagram[..10]).count(), 0);
    assert_eq!(netlink::attributes(&[200, 0, 1, 0, 9]).count(), 0);
}

#[test]
fn channels_bands_and_the_link_in_use() {
    assert_eq!((channel_from_freq(2437), band_from_freq(2437)), (6, 1));
    assert_eq!((channel_from_freq(5180), band_from_freq(5180)), (36, 2));
    assert_eq!((channel_from_freq(6295), band_from_freq(6295)), (69, 3));
    assert_eq!(channel_from_freq(100), 0);

    let mut adapters = Adapters::default();
    assert!(!combine(&adapters).interface_up);
    adapters.home = AdapterInfo { present: true, connected: true, signal_dbm: -60.0, ..AdapterInfo::default() };
    adapters.dongle.present = true;
    let link = combine(&adapters);
    assert!(link.connected && link.home_wifi && link.signal_dbm == -60.0);
    adapters.dongle.connected = true;
    assert!(!combine(&adapters).home_wifi);
}
