//! Where things are on the endpoint: the address to listen on, the `PATH` agents are looked for
//! along, and the newest of an agent's versioned installs.

use std::cmp::Ordering;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};

use indexmap::IndexMap;

use crate::acp::argv::split_command_line;
use crate::paths::Paths;

/// What `endpoint.bind` may say.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Bind {
    /// `host:port`.
    Address(String),
    /// `interface:<name>:port`.
    Interface(String, u16),
    /// `tailscale:port`.
    Tailscale(u16),
}

pub fn parse_bind(text: &str) -> Result<Bind, String> {
    let shape = "must be host:port, interface:<name>:port or tailscale:port";
    let port = |p: &str| p.parse::<u16>().map_err(|_| shape.to_owned());
    if let Some(rest) = text.strip_prefix("interface:") {
        let (name, p) = rest.rsplit_once(':').ok_or(shape)?;
        if name.is_empty() {
            return Err(shape.into());
        }
        return Ok(Bind::Interface(name.into(), port(p)?));
    }
    if let Some(p) = text.strip_prefix("tailscale:") {
        return Ok(Bind::Tailscale(port(p)?));
    }
    let (host, p) = text.rsplit_once(':').ok_or(shape)?;
    port(p)?;
    if host.is_empty() {
        return Err(shape.into());
    }
    Ok(Bind::Address(text.into()))
}

/// Tailscale gives its nodes addresses of the carrier-grade NAT range.
fn is_tailnet(ip: Ipv4Addr) -> bool {
    ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1])
}

/// The address `bind` means on this computer now.
pub async fn resolve_bind(bind: &str) -> Result<SocketAddr, String> {
    let parsed = parse_bind(bind)?;
    if let Bind::Address(text) = &parsed {
        return tokio::net::lookup_host(text.as_str())
            .await
            .ok()
            .and_then(|mut found| found.next())
            .ok_or_else(|| format!("\"{text}\" is not an address of this computer"));
    }
    let interfaces = if_addrs::get_if_addrs()
        .map_err(|e| format!("the network interfaces cannot be listed: {e}"))?;
    match parsed {
        Bind::Interface(name, port) => {
            let mut found: Vec<IpAddr> = interfaces
                .iter()
                .filter(|i| i.name == name && !i.is_link_local())
                .map(|i| i.ip())
                .collect();
            found.sort_by_key(|ip| !ip.is_ipv4());
            found
                .first()
                .map(|ip| SocketAddr::new(*ip, port))
                .ok_or_else(|| format!("the interface \"{name}\" has no address"))
        }
        Bind::Tailscale(port) => interfaces
            .iter()
            .find_map(|i| match i.ip() {
                IpAddr::V4(ip) if is_tailnet(ip) => Some(SocketAddr::new(ip.into(), port)),
                _ => None,
            })
            .ok_or_else(|| {
                "there is no Tailscale address; is Tailscale up on this computer?".into()
            }),
        Bind::Address(_) => unreachable!("handled above"),
    }
}

/// `env` with the folders of `endpoint.extra_path` before its `PATH`.
pub fn with_path(env: &mut IndexMap<String, String>, extra: &[PathBuf]) {
    if extra.is_empty() {
        return;
    }
    let name = env
        .keys()
        .find(|k| k.eq_ignore_ascii_case("PATH"))
        .cloned()
        .unwrap_or_else(|| "PATH".into());
    let separator = if cfg!(windows) { ";" } else { ":" };
    let mut path: Vec<String> = extra.iter().map(|p| p.display().to_string()).collect();
    path.extend(env.get(&name).filter(|p| !p.is_empty()).cloned());
    env.insert(name, path.join(separator));
}

/// Compares names with their numbers as numbers: `1.10` comes after `1.9`.
fn natural(a: &str, b: &str) -> Ordering {
    let (mut a, mut b) = (a.as_bytes(), b.as_bytes());
    loop {
        let digits = |s: &[u8]| s.iter().take_while(|c| c.is_ascii_digit()).count();
        let (i, j) = (digits(a), digits(b));
        if i > 0 && j > 0 {
            let trim = |s: &[u8]| {
                let zeros = s.iter().take_while(|c| **c == b'0').count();
                s[zeros..].to_vec()
            };
            let (m, n) = (trim(&a[..i]), trim(&b[..j]));
            match m.len().cmp(&n.len()).then_with(|| m.cmp(&n)) {
                Ordering::Equal => (a, b) = (&a[i..], &b[j..]),
                other => return other,
            }
            continue;
        }
        match (a.first(), b.first()) {
            (None, None) => return Ordering::Equal,
            (x, y) if x != y => return x.cmp(&y),
            _ => (a, b) = (&a[1..], &b[1..]),
        }
    }
}

/// A command line whose program is a pattern, with the newest match in its place.
pub fn newest_match(command: &str, paths: &Paths) -> Result<Vec<String>, String> {
    let mut argv = split_command_line(command).map_err(|e| e.to_string())?;
    let pattern = paths.resolve(&argv[0]).display().to_string();
    let found = glob::glob(&pattern)
        .map_err(|e| format!("\"{pattern}\" is not a pattern: {e}"))?
        .filter_map(Result::ok)
        .filter(|p: &PathBuf| is_file(p))
        .max_by(|a, b| natural(&a.to_string_lossy(), &b.to_string_lossy()))
        .ok_or_else(|| format!("nothing matches \"{pattern}\""))?;
    argv[0] = found.display().to_string();
    Ok(argv)
}

fn is_file(path: &Path) -> bool {
    path.metadata().is_ok_and(|m| m.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binds_are_understood() {
        assert_eq!(
            parse_bind("interface:en0:47820"),
            Ok(Bind::Interface("en0".into(), 47820))
        );
        assert_eq!(parse_bind("tailscale:1"), Ok(Bind::Tailscale(1)));
        assert!(matches!(parse_bind("[::1]:80"), Ok(Bind::Address(_))));
        for bad in ["localhost", "interface::1", "tailscale:", ":80", "h:99999"] {
            assert!(parse_bind(bad).is_err(), "{bad}");
        }
        assert!(is_tailnet(Ipv4Addr::new(100, 101, 1, 2)));
        assert!(!is_tailnet(Ipv4Addr::new(100, 1, 1, 2)));
    }

    #[test]
    fn the_newest_install_is_taken() {
        let dir = tempfile::tempdir().unwrap();
        for version in ["1.2.9", "1.2.10", "1.2.1"] {
            let folder = dir.path().join(format!("opencode-{version}"));
            std::fs::create_dir(&folder).unwrap();
            std::fs::write(folder.join("opencode"), "x").unwrap();
        }
        let paths = Paths::new(dir.path());
        let argv = newest_match("opencode-*/opencode acp", &paths).unwrap();
        assert!(argv[0].contains("1.2.10"), "{argv:?}");
        assert_eq!(argv[1], "acp");
        assert!(newest_match("none-*/x", &paths).is_err());
    }

    #[test]
    fn extra_folders_come_first() {
        let mut env = IndexMap::from([("PATH".to_owned(), "/bin".to_owned())]);
        with_path(&mut env, &[PathBuf::from("/opt/x")]);
        assert_eq!(
            env["PATH"],
            format!("/opt/x{}/bin", if cfg!(windows) { ";" } else { ":" })
        );
    }
}
