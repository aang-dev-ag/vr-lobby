//! The guards of every request: the pairing token compared in constant time, and the loopback
//! `Host` and `Origin` rules (protocol/minimal-bridge-v1.md §2).

use std::net::SocketAddr;

use axum::http::{HeaderMap, StatusCode, header};
use subtle::ConstantTimeEq;

use crate::config::origin_of;
use crate::contracts::{Secret, ServerConfig};

/// The WebSocket subprotocol that the token follows.
pub const TOKEN_PROTOCOL: &str = "token";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admission {
    Accept,
    /// A page with a wrong token: upgraded, then closed with 4401, so that it can tell.
    BadToken,
    Refuse(StatusCode),
}

pub fn token_matches(expected: &Secret, given: &str) -> bool {
    expected.expose().as_bytes().ct_eq(given.as_bytes()).into()
}

/// From `Sec-WebSocket-Protocol: token, <token>` or `Authorization: Bearer <token>`.
pub fn offered_token(headers: &HeaderMap) -> Option<&str> {
    let mut protocols = headers
        .get_all(header::SEC_WEBSOCKET_PROTOCOL)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim);
    if protocols.any(|protocol| protocol == TOKEN_PROTOCOL) {
        return protocols.next();
    }
    let authorization = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = authorization.split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then(|| token.trim())
}

/// A bridge on loopback takes only a loopback `Host`, which stops DNS rebinding.
pub fn host_allowed(local: SocketAddr, host: Option<&str>) -> bool {
    if !local.ip().is_loopback() {
        return true;
    }
    host.is_some_and(is_loopback_host)
}

/// `127.0.0.1`, `localhost` or `[::1]`, with or without a port.
pub fn is_loopback_host(host: &str) -> bool {
    let name = match host.rsplit_once(':') {
        Some((name, port)) if port.parse::<u16>().is_ok() => name,
        _ => host,
    };
    ["127.0.0.1", "localhost", "[::1]"]
        .iter()
        .any(|loopback| name.eq_ignore_ascii_case(loopback))
}

pub fn origin_allowed(server: &ServerConfig, origin: Option<&str>) -> bool {
    match origin {
        None => server.allow_no_origin,
        Some(origin) => server
            .origins
            .iter()
            .filter_map(|address| origin_of(address))
            .any(|allowed| allowed == origin),
    }
}

/// What to do with a request for one of the WebSockets.
pub fn admit(
    server: &ServerConfig,
    local: SocketAddr,
    token: &Secret,
    headers: &HeaderMap,
) -> Admission {
    let text = |name| headers.get(name).map(|value| value.to_str().unwrap_or(""));
    let origin = text(header::ORIGIN);
    let known = offered_token(headers).is_some_and(|given| token_matches(token, given));
    if !host_allowed(local, text(header::HOST)) {
        return Admission::Refuse(StatusCode::FORBIDDEN);
    }
    if origin.is_none() && !known {
        return Admission::Refuse(StatusCode::UNAUTHORIZED);
    }
    if !origin_allowed(server, origin) {
        return Admission::Refuse(StatusCode::FORBIDDEN);
    }
    if known {
        Admission::Accept
    } else {
        Admission::BadToken
    }
}
