//! Minimal RFC 5389 STUN Binding Request builder and XOR-MAPPED-ADDRESS parser
//! to gather `srflx` ICE candidates over the WebRTC UDP socket.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

const STUN_BINDING_REQUEST: u16 = 0x0001;
const STUN_BINDING_SUCCESS: u16 = 0x0101;
const STUN_MAGIC_COOKIE: u32 = 0x2112_A442;
const ATTR_MAPPED_ADDRESS: u16 = 0x0001;
const ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;

pub fn build_binding_request(tx_id: [u8; 12]) -> [u8; 20] {
    let mut pkt = [0u8; 20];
    pkt[0..2].copy_from_slice(&STUN_BINDING_REQUEST.to_be_bytes());
    pkt[2..4].copy_from_slice(&0u16.to_be_bytes());
    pkt[4..8].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    pkt[8..20].copy_from_slice(&tx_id);
    pkt
}

pub fn is_stun_packet(buf: &[u8]) -> bool {
    buf.len() >= 20
        && (buf[0] & 0xC0) == 0
        && u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]) == STUN_MAGIC_COOKIE
}

pub fn parse_xor_mapped_address(buf: &[u8], expected_tx: Option<[u8; 12]>) -> Option<SocketAddr> {
    if !is_stun_packet(buf) {
        return None;
    }
    let msg_type = u16::from_be_bytes([buf[0], buf[1]]);
    if msg_type != STUN_BINDING_SUCCESS {
        return None;
    }
    let msg_len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
    if buf.len() < 20 + msg_len {
        return None;
    }
    if let Some(tx) = expected_tx {
        if buf[8..20] != tx {
            return None;
        }
    }
    let mut off = 20;
    let end = 20 + msg_len;
    let cookie_bytes = STUN_MAGIC_COOKIE.to_be_bytes();
    while off + 4 <= end {
        let attr_type = u16::from_be_bytes([buf[off], buf[off + 1]]);
        let attr_len = u16::from_be_bytes([buf[off + 2], buf[off + 3]]) as usize;
        off += 4;
        if off + attr_len > end {
            return None;
        }
        let val = &buf[off..off + attr_len];
        if attr_type == ATTR_XOR_MAPPED_ADDRESS && val.len() >= 8 {
            let family = val[1];
            let port = u16::from_be_bytes([val[2], val[3]]) ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
            if family == 0x01 && val.len() >= 8 {
                let ip = Ipv4Addr::new(
                    val[4] ^ cookie_bytes[0],
                    val[5] ^ cookie_bytes[1],
                    val[6] ^ cookie_bytes[2],
                    val[7] ^ cookie_bytes[3],
                );
                return Some(SocketAddr::new(IpAddr::V4(ip), port));
            } else if family == 0x02 && val.len() >= 20 {
                let mut octets = [0u8; 16];
                for i in 0..4 {
                    octets[i] = val[4 + i] ^ cookie_bytes[i];
                }
                for i in 0..12 {
                    octets[4 + i] = val[8 + i] ^ buf[8 + i];
                }
                return Some(SocketAddr::new(IpAddr::V6(Ipv6Addr::from(octets)), port));
            }
        } else if attr_type == ATTR_MAPPED_ADDRESS && val.len() >= 8 && val[1] == 0x01 {
            let port = u16::from_be_bytes([val[2], val[3]]);
            let ip = Ipv4Addr::new(val[4], val[5], val[6], val[7]);
            return Some(SocketAddr::new(IpAddr::V4(ip), port));
        }
        let padded = (attr_len + 3) & !3;
        off += padded;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_xor_mapped_ipv4_and_ipv6() {
        let tx = [0x11u8; 12];
        let req = build_binding_request(tx);
        assert!(is_stun_packet(&req));

        // Craft STUN Binding Success with XOR-MAPPED-ADDRESS 198.51.100.7:51234
        let ip = Ipv4Addr::new(198, 51, 100, 7).octets();
        let port: u16 = 51234;
        let cookie = STUN_MAGIC_COOKIE.to_be_bytes();
        let mut resp = vec![0u8; 32];
        resp[0..2].copy_from_slice(&STUN_BINDING_SUCCESS.to_be_bytes());
        resp[2..4].copy_from_slice(&12u16.to_be_bytes());
        resp[4..8].copy_from_slice(&cookie);
        resp[8..20].copy_from_slice(&tx);
        resp[20..22].copy_from_slice(&ATTR_XOR_MAPPED_ADDRESS.to_be_bytes());
        resp[22..24].copy_from_slice(&8u16.to_be_bytes());
        resp[25] = 0x01;
        let xport = port ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
        resp[26..28].copy_from_slice(&xport.to_be_bytes());
        for i in 0..4 {
            resp[28 + i] = ip[i] ^ cookie[i];
        }
        let addr = parse_xor_mapped_address(&resp, Some(tx)).unwrap();
        assert_eq!(addr, "198.51.100.7:51234".parse::<SocketAddr>().unwrap());

        // IPv6: 2001:db8::1:54321
        let ip6 = Ipv6Addr::new(0x2001, 0x0db8, 0, 0, 0, 0, 0, 1).octets();
        let mut resp6 = vec![0u8; 44];
        resp6[0..2].copy_from_slice(&STUN_BINDING_SUCCESS.to_be_bytes());
        resp6[2..4].copy_from_slice(&24u16.to_be_bytes());
        resp6[4..8].copy_from_slice(&cookie);
        resp6[8..20].copy_from_slice(&tx);
        resp6[20..22].copy_from_slice(&ATTR_XOR_MAPPED_ADDRESS.to_be_bytes());
        resp6[22..24].copy_from_slice(&20u16.to_be_bytes());
        resp6[25] = 0x02;
        let xport6 = 54321u16 ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
        resp6[26..28].copy_from_slice(&xport6.to_be_bytes());
        for i in 0..4 {
            resp6[28 + i] = ip6[i] ^ cookie[i];
        }
        for i in 0..12 {
            resp6[32 + i] = ip6[4 + i] ^ tx[i];
        }
        let addr6 = parse_xor_mapped_address(&resp6, Some(tx)).unwrap();
        assert_eq!(addr6, "[2001:db8::1]:54321".parse::<SocketAddr>().unwrap());
    }
}
