//! Who may speak to `/mcp`: programs on this computer, and no web page.

use std::net::SocketAddr;

use axum::extract::{ConnectInfo, Request};
use axum::http::header::{HOST, ORIGIN};

use crate::security::is_loopback_host;

/// Why a request is refused, if it is.
pub(super) fn refusal(request: &Request) -> Option<&'static str> {
    let peer = request.extensions().get::<ConnectInfo<SocketAddr>>();
    if !peer.is_some_and(|ConnectInfo(address)| address.ip().to_canonical().is_loopback()) {
        return Some("only programs on this computer may use /mcp");
    }
    // A browser says where a page is from: against cross-site requests and DNS rebinding.
    if request.headers().contains_key(ORIGIN) {
        return Some("web pages may not use /mcp");
    }
    let mut hosts = request.headers().get_all(HOST).iter();
    let header = match (hosts.next(), hosts.next()) {
        (Some(host), None) => host.to_str().ok(),
        (None, _) => None,
        (Some(_), Some(_)) => return Some("more than one Host"),
    };
    let authority = request.uri().authority().map(|a| a.as_str());
    let mut named = header.into_iter().chain(authority).peekable();
    if named.peek().is_none() || !named.all(is_loopback_host) {
        return Some("the Host is not this computer");
    }
    None
}
