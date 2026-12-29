//! mDNS: an endpoint says that it is there, so that no address has to be written down.

use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};

use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use vr_lobby_bridge_proto::discovery::MDNS_SERVICE_TYPE;

use crate::text::clean_line;

/// This computer's name, without a domain.
pub fn host_name() -> String {
    #[cfg(unix)]
    let name = {
        let mut buffer = [0u8; 256];
        // SAFETY: the buffer is as long as is said, and one byte less is used of it.
        let ok = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len() - 1) } == 0;
        ok.then(|| {
            let end = buffer.iter().position(|b| *b == 0).unwrap_or(0);
            String::from_utf8_lossy(&buffer[..end]).into_owned()
        })
    };
    #[cfg(windows)]
    let name = std::env::var("COMPUTERNAME").ok();
    let name: String = name
        .unwrap_or_default()
        .split('.')
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(40)
        .collect();
    if name.is_empty() {
        "endpoint".into()
    } else {
        name
    }
}

/// Stops the advertisement when dropped.
pub struct Advertised(ServiceDaemon);

impl Drop for Advertised {
    fn drop(&mut self) {
        // Says goodbye, so that nobody keeps a stale entry.
        if let Ok(done) = self.0.shutdown() {
            let _ = done.recv_timeout(Duration::from_millis(500));
        }
    }
}

pub fn advertise(name: &str, addr: SocketAddr, tls: bool) -> Result<Advertised, String> {
    let daemon = ServiceDaemon::new().map_err(|e| e.to_string())?;
    let instance = if name.is_empty() {
        host_name()
    } else {
        clean_line(name, 60).replace('.', " ")
    };
    // A name of its own, so that nothing contends with the system's for the computer's name.
    let host = format!("vr-lobby-{}.local.", host_name().to_ascii_lowercase());
    let version = crate::VERSION;
    let properties = [("version", version), ("tls", if tls { "1" } else { "0" })];
    let ip = if addr.ip().is_unspecified() {
        String::new()
    } else {
        addr.ip().to_string()
    };
    let service = ServiceInfo::new(
        MDNS_SERVICE_TYPE,
        &instance,
        &host,
        ip.as_str(),
        addr.port(),
        &properties[..],
    )
    .map_err(|e| e.to_string())?;
    let service = if ip.is_empty() {
        service.enable_addr_auto()
    } else {
        service
    };
    daemon.register(service).map_err(|e| e.to_string())?;
    Ok(Advertised(daemon))
}

/// An endpoint that was heard of.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub name: String,
    /// By its name on the network, which stays when its address changes.
    pub url: String,
    /// Where that name leads now.
    pub addresses: Vec<IpAddr>,
}

/// Listens for endpoints for `within`.
pub fn browse(within: Duration) -> Result<Vec<Found>, String> {
    let daemon = ServiceDaemon::new().map_err(|e| e.to_string())?;
    let heard = daemon
        .browse(MDNS_SERVICE_TYPE)
        .map_err(|e| e.to_string())?;
    let until = Instant::now() + within;
    let mut found: Vec<Found> = Vec::new();
    while let Some(left) = until.checked_duration_since(Instant::now()) {
        let Ok(event) = heard.recv_timeout(left) else {
            break;
        };
        let ServiceEvent::ServiceResolved(service) = event else {
            continue;
        };
        let scheme = if service.txt_properties.get_property_val_str("tls") == Some("1") {
            "wss"
        } else {
            "ws"
        };
        let name = service
            .fullname
            .strip_suffix(&format!(".{MDNS_SERVICE_TYPE}"))
            .unwrap_or(&service.fullname);
        let name = clean_line(name, 60);
        let host = clean_line(service.host.trim_end_matches('.'), 100);
        let url = format!("{scheme}://{host}:{}", service.port);
        // Heard once for every network it is on.
        let at = found.iter().position(|f| f.url == url).unwrap_or_else(|| {
            found.push(Found {
                name,
                url,
                addresses: Vec::new(),
            });
            found.len() - 1
        });
        for ip in service.addresses.iter().map(|a| a.to_ip_addr()) {
            let link_local = match ip {
                IpAddr::V4(ip) => ip.is_link_local(),
                IpAddr::V6(ip) => ip.segments()[0] & 0xffc0 == 0xfe80,
            };
            if !link_local && !ip.is_loopback() && !found[at].addresses.contains(&ip) {
                found[at].addresses.push(ip);
                found[at].addresses.sort_by_key(|ip| (!ip.is_ipv4(), *ip));
            }
        }
    }
    let _ = daemon.shutdown();
    Ok(found)
}
