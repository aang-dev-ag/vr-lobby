//! The pairing token and the guards of the local server: loopback `Host`, allowed `Origin`,
//! constant-time token comparison.

use std::io;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::config_store::write_atomic;
use crate::paths::Paths;
use crate::secrets::{Secret, cleaned};

/// The dev servers of `web/`, allowed beside what the configuration names.
pub const DEFAULT_PAGES: [&str; 4] = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
];

/// True when a `Host` header names this machine's loopback. A web page that rebinds its own DNS
/// name to 127.0.0.1 still sends that name here, so it is refused.
pub fn is_loopback_host(host: &str) -> bool {
    let (name, port) = match host.strip_prefix('[') {
        Some(rest) => match rest.split_once(']') {
            Some(("::1", "")) => return true,
            Some(("::1", port)) => ("localhost", port.strip_prefix(':')),
            _ => return false,
        },
        None => match host.split_once(':') {
            Some((name, port)) => (name, Some(port)),
            None => (host, None),
        },
    };
    (name.eq_ignore_ascii_case("localhost") || name == "127.0.0.1")
        && port.is_none_or(|p| (1..=5).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()))
}

/// A lobby page the player may open: its address and the origin its browser reports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Page {
    pub origin: String,
    pub page: String,
}

/// Turns an `origins` value into the page and its origin. The value may be a full page address:
/// `https://<owner>.github.io/vr-lobby/` has the origin `https://<owner>.github.io`.
pub fn parse_page(value: &str) -> Result<Page, String> {
    let mut url = url::Url::parse(value)
        .map_err(|_| format!("needs an address such as https://example.com, got \"{value}\""))?;
    let wildcard = url.host_str().is_none_or(|h| h.contains('*'));
    if !matches!(url.scheme(), "http" | "https") || wildcard {
        return Err(format!(
            "needs one http or https address without wildcards, got \"{value}\""
        ));
    }
    url.set_fragment(None);
    Ok(Page {
        origin: url.origin().ascii_serialization(),
        page: url.to_string(),
    })
}

/// Compares without revealing, through timing, how much of the token was right.
pub fn token_matches(given: Option<&str>, expected: &Secret) -> bool {
    match given {
        Some(given) if !given.is_empty() && !expected.expose().is_empty() => {
            let a = Sha256::digest(given.as_bytes());
            let b = Sha256::digest(expected.expose().as_bytes());
            a.ct_eq(&b).into()
        }
        _ => false,
    }
}

/// The token of an `Authorization: Bearer …` value.
pub fn bearer(authorization: &str) -> Option<&str> {
    let (scheme, token) = authorization.split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then(|| token.trim())
}

/// The token of an `Authorization` value as speech clients send it: `Bearer …`, or Deepgram's
/// `Token …`.
pub fn api_token(authorization: &str) -> Option<&str> {
    let (scheme, token) = authorization.split_once(' ')?;
    ["bearer", "token"]
        .iter()
        .any(|s| scheme.eq_ignore_ascii_case(s))
        .then(|| token.trim())
}

/// The token of `Sec-WebSocket-Protocol: token, <token>`, which is how a browser authenticates a
/// WebSocket without a header of its own or a query string.
pub fn subprotocol_token(protocols: &str) -> Option<&str> {
    let mut items = protocols.split(',').map(str::trim);
    items.find(|p| p.eq_ignore_ascii_case("token"))?;
    items.next().filter(|t| !t.is_empty())
}

/// A new random token: 32 bytes, base64url.
pub fn new_token() -> io::Result<Secret> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    Ok(Secret::new(URL_SAFE_NO_PAD.encode(bytes)))
}

fn is_token(text: &str) -> bool {
    text.len() >= 32
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// The pairing token of the VR node: read from the configuration directory, or made on the first
/// run (and again with `renew`).
pub fn load_token(paths: &Paths, renew: bool) -> io::Result<Secret> {
    let file = paths.token();
    if !renew {
        match std::fs::read_to_string(&file) {
            Ok(text) if is_token(cleaned(&text)) => {
                // Windows has no such mode bits; there the profile folder's permissions apply.
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if std::fs::metadata(&file)?.permissions().mode() & 0o077 != 0 {
                        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600))?;
                    }
                }
                return Ok(Secret::new(cleaned(&text)));
            }
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    let token = new_token()?;
    write_atomic(&file, format!("{}\n", token.expose()).as_bytes())?;
    Ok(token)
}

/// The link that pairs a lobby page with this node. In the fragment, so it is never sent to the
/// server the page comes from.
pub fn pairing_link(page: &str, port: u16, token: &Secret) -> String {
    let socket = format!(
        "ws://127.0.0.1:{port}{}?token={}",
        vr_lobby_bridge_proto::PAGE_PATH,
        token.expose()
    );
    let mut encoded = String::new();
    for byte in socket.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    let base = page.split('#').next().unwrap_or(page);
    format!("{base}#agent={encoded}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_loopback_hosts_pass() {
        for host in [
            "localhost",
            "LocalHost:47810",
            "127.0.0.1:1",
            "[::1]",
            "[::1]:80",
        ] {
            assert!(is_loopback_host(host), "{host}");
        }
        for host in [
            "evil.example",
            "127.0.0.1.evil.example",
            "localhost:",
            "localhost:123456",
            "[::2]",
            "192.168.0.1",
        ] {
            assert!(!is_loopback_host(host), "{host}");
        }
    }

    #[test]
    fn pages_and_their_origins() {
        let page = parse_page("https://a.github.io/vr-lobby/#x").unwrap();
        assert_eq!(
            (page.origin.as_str(), page.page.as_str()),
            ("https://a.github.io", "https://a.github.io/vr-lobby/")
        );
        assert_eq!(
            parse_page("http://localhost:5173").unwrap().origin,
            "http://localhost:5173"
        );
        for bad in ["ftp://x", "https://*.x.io", "not a url", "file:///etc"] {
            assert!(parse_page(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_token_is_kept_and_renewed() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::new(dir.path());
        let first = load_token(&paths, false).unwrap();
        assert_eq!(load_token(&paths, false).unwrap(), first);
        let renewed = load_token(&paths, true).unwrap();
        assert_ne!(renewed, first);
        assert!(token_matches(Some(renewed.expose()), &renewed));
        assert!(!token_matches(Some(first.expose()), &renewed));
        assert!(!token_matches(None, &renewed));
        assert!(!token_matches(Some(""), &Secret::new("")));
    }

    #[test]
    fn tokens_of_headers() {
        assert_eq!(bearer("Bearer abc"), Some("abc"));
        assert_eq!(bearer("Basic abc"), None);
        assert_eq!(subprotocol_token("token, abc"), Some("abc"));
        assert_eq!(subprotocol_token("abc"), None);
        let link = pairing_link("https://x/y#old", 47810, &Secret::new("t0k"));
        assert_eq!(
            link,
            "https://x/y#agent=ws%3A%2F%2F127.0.0.1%3A47810%2Fv2%2Fpage%3Ftoken%3Dt0k"
        );
    }
}
