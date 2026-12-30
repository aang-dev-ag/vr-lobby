//! `web.fetch`: a GET of a public address, which a page cannot make across origins. Every redirect
//! hop is resolved and checked here, and the connection is held to the checked address. The bytes
//! are passed on as they are.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use http::header::{CONTENT_TYPE, LOCATION, USER_AGENT};
use url::{Host, Url};
use vr_lobby_minimal_bridge_proto::BridgeFrame;

use super::web_url;
use crate::contracts::MAX_BODY_BYTES;

const MAX_REDIRECTS: usize = 5;
/// For all hops and the body together.
const TIMEOUT: Duration = Duration::from_secs(20);
const AGENT: &str = concat!("vr-lobby-minimal-bridge/", env!("CARGO_PKG_VERSION"));

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    let special = match a {
        0 | 10 | 127 => true,
        // Carrier-grade NAT, 100.64.0.0/10.
        100 => (64..=127).contains(&b),
        169 => b == 254,
        172 => (16..=31).contains(&b),
        192 => matches!((b, c), (0, 0 | 2) | (88, 99) | (168, _)),
        // Benchmarks and documentation.
        198 => b == 18 || b == 19 || (b == 51 && c == 100),
        203 => b == 0 && c == 113,
        // Multicast, reserved and broadcast.
        224.. => true,
        _ => false,
    };
    !special
}

fn is_public_ipv6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    // NAT64 (64:ff9b::/96) is how an IPv6-only network reaches an IPv4 address.
    if s[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
        let [.., a, b, c, d] = ip.octets();
        return is_public_ipv4(Ipv4Addr::new(a, b, c, d));
    }
    // Only global unicast, 2000::/3: that leaves out loopback, unspecified, link-local, ULA,
    // multicast and IPv4-mapped addresses.
    (s[0] & 0xe000) == 0x2000
        // IETF protocols (with Teredo and benchmarks), documentation and 6to4.
        && !(s[0] == 0x2001 && (s[1] < 0x0200 || s[1] == 0x0db8))
        && !(s[0] == 0x3fff && s[1] < 0x1000)
        && s[0] != 0x2002
}

/// Whether an address is one on the public internet.
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => is_public_ipv6(v6),
    }
}

/// What a fetch that was answered with success brought.
pub struct Page {
    pub final_url: String,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
    pub truncated: bool,
}

/// The address to connect to, refused unless every address of the host is allowed. The name is
/// given when the connection has to be held to that address.
async fn pinned(
    url: &Url,
    allowed: fn(IpAddr) -> bool,
) -> Result<(Option<String>, SocketAddr), String> {
    let port = url.port_or_known_default().ok_or("the URL has no port")?;
    let (name, addresses) = match url.host() {
        Some(Host::Ipv4(ip)) => (None, vec![SocketAddr::new(ip.into(), port)]),
        Some(Host::Ipv6(ip)) => (None, vec![SocketAddr::new(ip.into(), port)]),
        Some(Host::Domain(name)) => {
            let found = tokio::net::lookup_host((name, port))
                .await
                .map_err(|_| "the host was not found")?;
            (Some(name.to_owned()), found.collect())
        }
        None => return Err("the URL has no host".to_owned()),
    };
    if !addresses.iter().all(|address| allowed(address.ip())) {
        return Err("only public addresses can be fetched".to_owned());
    }
    let first = addresses.first().ok_or("the host was not found")?;
    Ok((name, *first))
}

fn parse(url: &str) -> Result<Url, String> {
    let url = web_url(url).ok_or("only http and https URLs can be fetched")?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("a URL with credentials is not fetched".to_owned());
    }
    Ok(url)
}

async fn get(url: &Url, allowed: fn(IpAddr) -> bool) -> Result<reqwest::Response, String> {
    let (name, address) = pinned(url, allowed).await?;
    let mut builder = crate::tls::direct_client();
    if let Some(name) = name {
        builder = builder.resolve(&name, address);
    }
    let client = builder.build().map_err(|_| "no HTTP client")?;
    let request = client.get(url.clone()).header(USER_AGENT, AGENT);
    request
        .send()
        .await
        .map_err(|_| "could not connect".to_owned())
}

/// Follows redirects, each hop held to an address that `allowed` passes.
pub async fn fetch(url: &str, allowed: fn(IpAddr) -> bool) -> Result<Page, String> {
    fetch_part(url, allowed, 0, MAX_BODY_BYTES).await
}

/// As [`fetch`], with the first `offset` bytes of the body passed over and at most `length` kept.
/// `truncated` says that more follow.
pub async fn fetch_part(
    url: &str,
    allowed: fn(IpAddr) -> bool,
    mut offset: u64,
    length: usize,
) -> Result<Page, String> {
    let mut url = parse(url)?;
    for _ in 0..=MAX_REDIRECTS {
        let mut response = get(&url, allowed).await?;
        let status = response.status();
        if status.is_redirection() {
            let next = response
                .headers()
                .get(LOCATION)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| url.join(value).ok())
                .ok_or("a redirect leads nowhere")?;
            url = parse(next.as_str())?;
            continue;
        }
        if !status.is_success() {
            return Err(format!("HTTP {}", status.as_u16()));
        }
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let mut body = Vec::new();
        let mut truncated = false;
        while !truncated {
            let chunk = response.chunk().await;
            let Some(chunk) = chunk.map_err(|_| "the page broke off")? else {
                break;
            };
            let passed = offset.min(chunk.len() as u64);
            offset -= passed;
            let chunk = &chunk[passed as usize..];
            let room = length - body.len();
            truncated = chunk.len() > room;
            body.extend_from_slice(&chunk[..chunk.len().min(room)]);
        }
        return Ok(Page {
            final_url: url.into(),
            content_type,
            body,
            truncated,
        });
    }
    Err("too many redirects".to_owned())
}

pub(super) async fn answer(
    req_id: u32,
    url: String,
    offset: Option<u64>,
    length: Option<u32>,
) -> BridgeFrame {
    let length = length.map_or(MAX_BODY_BYTES, |length| {
        (length as usize).min(MAX_BODY_BYTES)
    });
    let work = fetch_part(&url, is_public_ip, offset.unwrap_or(0), length);
    let fetched = tokio::time::timeout(TIMEOUT, work)
        .await
        .unwrap_or_else(|_| Err("the page did not answer in time".to_owned()));
    match fetched {
        Ok(page) => BridgeFrame::WebFetched {
            req_id,
            ok: true,
            final_url: Some(page.final_url),
            content_type: page.content_type,
            body_b64: Some(STANDARD.encode(page.body)),
            truncated: Some(page.truncated),
            error: None,
        },
        Err(error) => BridgeFrame::WebFetched {
            req_id,
            ok: false,
            final_url: None,
            content_type: None,
            body_b64: None,
            truncated: None,
            error: Some(error),
        },
    }
}
