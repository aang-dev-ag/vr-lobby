//! The netlink socket. Every call gives up after a moment rather than hold up the main loop.

use super::netlink::{self, Station};
use super::{Interfaces, WifiLink};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

const RECEIVE_TIMEOUT_US: libc::suseconds_t = 200_000;

pub(super) struct Socket {
    fd: OwnedFd,
    family: u16,
    seq: u32,
}

impl Socket {
    fn open() -> io::Result<Self> {
        // SAFETY: socket takes no pointers; the descriptor is owned from here on.
        let fd = unsafe {
            let raw = libc::socket(libc::AF_NETLINK, libc::SOCK_RAW | libc::SOCK_CLOEXEC, libc::NETLINK_GENERIC);
            if raw < 0 {
                return Err(io::Error::last_os_error());
            }
            OwnedFd::from_raw_fd(raw)
        };
        let timeout = libc::timeval { tv_sec: 0, tv_usec: RECEIVE_TIMEOUT_US };
        // SAFETY: the pointer and length describe `timeout`.
        let set = unsafe {
            libc::setsockopt(
                fd.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_RCVTIMEO,
                std::ptr::from_ref(&timeout).cast(),
                std::mem::size_of_val(&timeout) as libc::socklen_t,
            )
        };
        if set != 0 {
            return Err(io::Error::last_os_error());
        }
        let mut socket = Self { fd, family: 0, seq: 0 };
        let mut name = Vec::new();
        netlink::push_attribute(&mut name, netlink::CTRL_ATTR_FAMILY_NAME, b"nl80211\0");
        let mut family = None;
        socket.exchange(netlink::GENL_ID_CTRL, 0, netlink::CTRL_CMD_GETFAMILY, &name, |body| {
            let id = netlink::attributes(netlink::genl_attributes(body))
                .find(|&(kind, _)| kind == netlink::CTRL_ATTR_FAMILY_ID);
            family = id.and_then(|(_, p)| p.get(..2)?.try_into().ok().map(u16::from_ne_bytes));
        })?;
        socket.family = family.ok_or_else(|| io::Error::other("no nl80211"))?;
        Ok(socket)
    }

    /// Sends a request and hands each reply to `each`: all of a dump, else the one.
    fn exchange(
        &mut self,
        family: u16,
        flags: u16,
        command: u8,
        attributes: &[u8],
        mut each: impl FnMut(&[u8]),
    ) -> io::Result<()> {
        self.seq += 1;
        let request = netlink::request(family, netlink::NLM_F_REQUEST | flags, self.seq, command, attributes);
        // SAFETY: the pointer and length describe `request`; an unconnected netlink socket sends to the kernel.
        let sent = unsafe { libc::send(self.fd.as_raw_fd(), request.as_ptr().cast(), request.len(), 0) };
        if sent < 0 {
            return Err(io::Error::last_os_error());
        }
        let mut buffer = vec![0u8; 32 * 1024];
        loop {
            // SAFETY: the pointer and length describe `buffer`.
            let n = unsafe { libc::recv(self.fd.as_raw_fd(), buffer.as_mut_ptr().cast(), buffer.len(), 0) };
            if n <= 0 {
                return Err(io::Error::last_os_error());
            }
            for (kind, body) in netlink::messages(&buffer[..n as usize]) {
                match kind {
                    netlink::NLMSG_DONE => return Ok(()),
                    netlink::NLMSG_ERROR => return Err(io::Error::other("netlink refused the request")),
                    _ => each(body),
                }
            }
            if flags & netlink::NLM_F_DUMP == 0 {
                return Ok(());
            }
        }
    }
}

/// The first IPv4 address of each named interface.
fn addresses(interfaces: &mut Interfaces) {
    let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills `list`, which is walked while valid and freed once.
    unsafe {
        if libc::getifaddrs(&mut list) != 0 {
            return;
        }
        let mut at = list;
        while let Some(entry) = at.as_ref() {
            at = entry.ifa_next;
            let Some(address) = entry.ifa_addr.as_ref() else { continue };
            if i32::from(address.sa_family) != libc::AF_INET {
                continue;
            }
            let name = std::ffi::CStr::from_ptr(entry.ifa_name).to_string_lossy();
            let ipv4 = &*entry.ifa_addr.cast::<libc::sockaddr_in>();
            let text = std::net::Ipv4Addr::from(u32::from_be(ipv4.sin_addr.s_addr)).to_string();
            for interface in [&mut interfaces.access_point, &mut interfaces.station].into_iter().flatten() {
                if interface.name == name && interface.ip.is_empty() {
                    interface.ip.clone_from(&text);
                }
            }
        }
        libc::freeifaddrs(list);
    }
}

impl WifiLink {
    fn dump(&mut self, command: u8, index: Option<u32>, each: impl FnMut(&[u8])) -> Option<()> {
        if self.socket.is_none() {
            self.socket = Socket::open().map_err(|e| log::debug!("wifi: {e}")).ok();
        }
        let socket = self.socket.as_mut()?;
        let mut attributes = Vec::new();
        if let Some(index) = index {
            netlink::push_attribute(&mut attributes, netlink::ATTR_IFINDEX, &index.to_ne_bytes());
        }
        let family = socket.family;
        if let Err(e) = socket.exchange(family, netlink::NLM_F_DUMP, command, &attributes, each) {
            log::debug!("wifi: {e}");
            // A new socket next time: this one may hold the rest of an old answer.
            self.socket = None;
            return None;
        }
        Some(())
    }

    pub(super) fn discover(&mut self) -> Option<Interfaces> {
        let mut found = Interfaces::default();
        self.dump(netlink::CMD_GET_INTERFACE, None, |body| netlink::add_interface(&mut found, body))?;
        addresses(&mut found);
        Some(found)
    }

    pub(super) fn station_of(&mut self, index: u32, managed: bool) -> Option<Station> {
        let mut first = None;
        self.dump(netlink::CMD_GET_STATION, Some(index), |body| {
            if first.is_none() {
                first = netlink::station(body, managed);
            }
        })?;
        first
    }
}
