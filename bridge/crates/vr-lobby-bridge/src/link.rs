//! Reads web links (with SSRF checks) and workspace/project-scoped local files for VR reader
//! panels, and delegates desktop browser opening to [`crate::platform::open_url`].

use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Component, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use futures_util::StreamExt;
use tokio::sync::Semaphore;
use url::{Host, Url};
use vr_lobby_agent_ui::{sanitize_text, utf16_len};
use vr_lobby_bridge_proto::v2_page::{BridgeMessage, LinkContentKind};

use crate::acp::permissions::is_inside;
use crate::assets;
use crate::hub::Hub;
use crate::link_html::html_to_markdown;
use crate::text::clip;

pub const MAX_URL_LEN: usize = 4096;
pub const MAX_FETCH_BYTES: usize = 1024 * 1024;
const MAX_LOCAL_TEXT_BYTES: usize = 512 * 1024;
pub const MAX_BODY_CHARS: usize = 12_000;
const MAX_REDIRECTS: usize = 5;
const FETCH_TIMEOUT: Duration = Duration::from_secs(12);

static FETCH_SLOTS: LazyLock<Semaphore> = LazyLock::new(|| Semaphore::new(4));

fn err_result(id: u64, url: Option<String>, message: impl Into<String>) -> BridgeMessage {
    BridgeMessage::LinkResult {
        id,
        ok: false,
        kind: None,
        title: None,
        final_url: url,
        body: None,
        truncated: None,
        error: Some(message.into()),
    }
}

fn ok_result(
    id: u64,
    kind: LinkContentKind,
    title: Option<String>,
    final_url: String,
    body: Option<String>,
    truncated: bool,
) -> BridgeMessage {
    BridgeMessage::LinkResult {
        id,
        ok: true,
        kind: Some(kind),
        title,
        final_url: Some(final_url),
        body,
        truncated: truncated.then_some(true),
        error: None,
    }
}

/// Returns true only for globally routable unicast IP addresses.
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => is_public_ipv6(v6),
    }
}

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    if a == 0 || a == 10 || a == 127 || a >= 224 {
        return false;
    }
    if a == 100 && (64..=127).contains(&b) {
        return false;
    }
    if a == 169 && b == 254 {
        return false;
    }
    if a == 172 && (16..=31).contains(&b) {
        return false;
    }
    if a == 192 && b == 168 {
        return false;
    }
    if a == 192 && b == 0 && (c == 0 || c == 2) {
        return false;
    }
    if a == 198 && (b == 18 || b == 19 || (b == 51 && c == 100)) {
        return false;
    }
    if a == 203 && b == 0 && c == 113 {
        return false;
    }
    true
}

fn is_public_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_public_ipv4(mapped);
    }
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return false;
    }
    let seg = ip.segments();
    // ULA fc00::/7, link-local fe80::/10, documentation 2001:db8::/32.
    if (seg[0] & 0xfe00) == 0xfc00
        || (seg[0] & 0xffc0) == 0xfe80
        || (seg[0] == 0x2001 && seg[1] == 0x0db8)
    {
        return false;
    }
    true
}

/// Validates and opens an `http(s)` URL in the player's default desktop browser.
pub fn open_in_browser(url: &str) -> Result<(), String> {
    crate::platform::open_url(url).map_err(|e| format!("Could not open link in browser: {e}"))
}

/// Fetches a web link or reads a local file inside `hub.link_roots()`.
pub async fn fetch(hub: &Hub, id: u64, raw_url: String, allow_local: bool) -> BridgeMessage {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_URL_LEN || trimmed.chars().any(char::is_control) {
        return err_result(id, None, "Invalid link address.");
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        let Ok(_permit) = FETCH_SLOTS.acquire().await else {
            return err_result(id, None, "Link reader is closing.");
        };
        return fetch_web(id, trimmed, false).await;
    }
    let roots = hub.link_roots();
    fetch_local(id, trimmed, &roots, allow_local)
}

async fn resolve_checked(url: &Url, allow_private: bool) -> Result<(String, SocketAddr), String> {
    let port = url
        .port_or_known_default()
        .ok_or_else(|| "URL has no port.".to_owned())?;
    let host_str = match url.host() {
        Some(Host::Domain(domain)) => domain.to_owned(),
        Some(Host::Ipv4(ip)) => {
            if !allow_private && !is_public_ip(IpAddr::V4(ip)) {
                return Err("Private or local network addresses cannot be fetched.".into());
            }
            return Ok((ip.to_string(), SocketAddr::new(IpAddr::V4(ip), port)));
        }
        Some(Host::Ipv6(ip)) => {
            if !allow_private && !is_public_ip(IpAddr::V6(ip)) {
                return Err("Private or local network addresses cannot be fetched.".into());
            }
            return Ok((ip.to_string(), SocketAddr::new(IpAddr::V6(ip), port)));
        }
        None => return Err("URL has no host.".into()),
    };
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host_str.as_str(), port))
        .await
        .map_err(|_| "Could not resolve host.".to_owned())?
        .collect();
    if addrs.is_empty() {
        return Err("Host resolved to no addresses.".into());
    }
    if !allow_private && addrs.iter().any(|addr| !is_public_ip(addr.ip())) {
        return Err("Private or local network addresses cannot be fetched.".into());
    }
    Ok((host_str, addrs[0]))
}

async fn fetch_web(id: u64, raw_url: &str, allow_private: bool) -> BridgeMessage {
    let mut current = match Url::parse(raw_url) {
        Ok(url) => url,
        Err(_) => return err_result(id, None, "That web address could not be parsed."),
    };
    for hop in 0..=MAX_REDIRECTS {
        if !matches!(current.scheme(), "http" | "https")
            || !current.username().is_empty()
            || current.password().is_some()
        {
            return err_result(
                id,
                Some(current.to_string()),
                "Only plain http:// and https:// URLs without credentials can be fetched.",
            );
        }
        let (host, addr) = match resolve_checked(&current, allow_private).await {
            Ok(resolved) => resolved,
            Err(why) => return err_result(id, Some(current.to_string()), why),
        };
        let client = match crate::http_client()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(FETCH_TIMEOUT)
            .user_agent("vr-lobby-bridge")
            .resolve(&host, addr)
            .build()
        {
            Ok(c) => c,
            Err(_) => {
                return err_result(
                    id,
                    Some(current.to_string()),
                    "Could not prepare HTTP request.",
                );
            }
        };
        let response = match client
            .get(current.clone())
            .header(
                reqwest::header::ACCEPT,
                "text/markdown, text/html, text/plain, image/*;q=0.8, */*;q=0.5",
            )
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(err) if err.is_timeout() => {
                return err_result(id, Some(current.to_string()), "The request timed out.");
            }
            Err(_) => {
                return err_result(id, Some(current.to_string()), "Could not fetch that page.");
            }
        };
        let status = response.status();
        if status.is_redirection() {
            if hop == MAX_REDIRECTS {
                return err_result(id, Some(current.to_string()), "Too many redirects.");
            }
            let Some(location) = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
            else {
                return err_result(
                    id,
                    Some(current.to_string()),
                    format!(
                        "Redirect HTTP {} without a Location header.",
                        status.as_u16()
                    ),
                );
            };
            match current.join(location) {
                Ok(next) => {
                    current = next;
                    continue;
                }
                Err(_) => {
                    return err_result(
                        id,
                        Some(current.to_string()),
                        "Redirect target is not a valid URL.",
                    );
                }
            }
        }
        if !status.is_success() {
            return err_result(
                id,
                Some(current.to_string()),
                format!("HTTP {}", status.as_u16()),
            );
        }
        return read_web_response(id, current, response).await;
    }
    err_result(id, Some(current.to_string()), "Too many redirects.")
}

fn sniff_image(bytes: &[u8]) -> Option<&'static str> {
    match assets::sniff(bytes) {
        Some(mime @ ("image/png" | "image/jpeg" | "image/webp")) => Some(mime),
        _ if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") => Some("image/gif"),
        _ => None,
    }
}

async fn read_bounded(
    response: reqwest::Response,
    limit: usize,
) -> Result<(Vec<u8>, bool), String> {
    let mut out = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| "Connection broke while reading the page.".to_owned())?;
        if out.len() + chunk.len() > limit {
            let take = limit.saturating_sub(out.len());
            out.extend_from_slice(&chunk[..take]);
            return Ok((out, true));
        }
        out.extend_from_slice(&chunk);
    }
    Ok((out, false))
}

fn title_from_url(url: &Url) -> Option<String> {
    let seg = url.path_segments().and_then(|mut s| s.next_back())?;
    if !seg.is_empty() {
        Some(clip(seg, 80))
    } else {
        url.host_str().map(|h| clip(h, 80))
    }
}

async fn read_web_response(id: u64, url: Url, response: reqwest::Response) -> BridgeMessage {
    let final_url = url.to_string();
    let mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(|v| v.trim().to_ascii_lowercase())
        .unwrap_or_else(|| "text/plain".to_owned());

    if mime.starts_with("video/") {
        return ok_result(
            id,
            LinkContentKind::Video,
            title_from_url(&url),
            final_url,
            None,
            false,
        );
    }
    let is_image = matches!(
        mime.as_str(),
        "image/png" | "image/jpeg" | "image/webp" | "image/gif"
    );
    let is_md = matches!(mime.as_str(), "text/markdown" | "text/x-markdown");
    let is_html = matches!(mime.as_str(), "text/html" | "application/xhtml+xml");
    let is_text = mime.starts_with("text/")
        || matches!(
            mime.as_str(),
            "application/json" | "application/xml" | "application/javascript" | "application/toml"
        );
    if !is_image && !is_md && !is_html && !is_text {
        return err_result(
            id,
            Some(final_url),
            format!("Unsupported content type ({mime}). Use Open in browser instead."),
        );
    }
    let (bytes, cut_bytes) = match read_bounded(response, MAX_FETCH_BYTES).await {
        Ok(data) => data,
        Err(why) => return err_result(id, Some(final_url), why),
    };
    if is_image {
        if cut_bytes {
            return err_result(id, Some(final_url), "Image is larger than 1 MiB.");
        }
        let Some(real_mime) = sniff_image(&bytes) else {
            return err_result(
                id,
                Some(final_url),
                "Image bytes did not match a supported format.",
            );
        };
        let encoded = format!("data:{real_mime};base64,{}", STANDARD.encode(&bytes));
        return ok_result(
            id,
            LinkContentKind::Image,
            title_from_url(&url),
            final_url,
            Some(encoded),
            false,
        );
    }
    let text = String::from_utf8_lossy(&bytes);
    if is_html {
        let extracted = html_to_markdown(&text, &url, MAX_BODY_CHARS);
        let body = if extracted.markdown.trim().is_empty() {
            "This page has no readable text without JavaScript. Use \"Open in browser\" below to view it.".to_owned()
        } else {
            extracted.markdown
        };
        let title = extracted.title.or_else(|| title_from_url(&url));
        return ok_result(
            id,
            LinkContentKind::Markdown,
            title,
            final_url,
            Some(body),
            cut_bytes || extracted.truncated,
        );
    }
    let cleaned = sanitize_text(&text.replace("\r\n", "\n").replace('\r', "\n"), true);
    let cut_chars = utf16_len(&cleaned) > MAX_BODY_CHARS;
    let body = if cut_chars {
        clip(&cleaned, MAX_BODY_CHARS)
    } else {
        cleaned
    };
    let kind = if is_md {
        LinkContentKind::Markdown
    } else {
        LinkContentKind::Text
    };
    ok_result(
        id,
        kind,
        title_from_url(&url),
        final_url,
        Some(body),
        cut_bytes || cut_chars,
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct LineRange {
    start: usize,
    end: Option<usize>,
}

/// Splits optional `:line`, `:line:col`, `#Lline`, or `#Lstart-Lend` suffix off a local file path.
fn split_line_suffix(raw: &str) -> (&str, Option<LineRange>) {
    if let Some(hash) = raw.rfind("#L") {
        let tail = &raw[hash + 2..];
        let parsed = if let Some((a, b)) = tail.split_once("-L").or_else(|| tail.split_once('-')) {
            match (a.parse::<usize>(), b.parse::<usize>()) {
                (Ok(start @ 1..), Ok(end)) if end >= start => Some(LineRange {
                    start,
                    end: Some(end),
                }),
                _ => None,
            }
        } else {
            tail.parse::<usize>()
                .ok()
                .filter(|&n| n >= 1)
                .map(|start| LineRange { start, end: None })
        };
        if parsed.is_some() {
            return (&raw[..hash], parsed);
        }
    }
    // Match trailing `:line` or `:line:col`, without breaking Windows drive letters (`C:\...`).
    if let Some(colon) = raw.rfind(':')
        && colon > 1
        && let Ok(n1) = raw[colon + 1..].parse::<usize>()
        && n1 >= 1
    {
        let before = &raw[..colon];
        if let Some(prev) = before.rfind(':')
            && prev > 1
            && let Ok(line) = before[prev + 1..].parse::<usize>()
            && line >= 1
        {
            return (
                &before[..prev],
                Some(LineRange {
                    start: line,
                    end: None,
                }),
            );
        }
        return (
            before,
            Some(LineRange {
                start: n1,
                end: None,
            }),
        );
    }
    (raw, None)
}

fn lang_for_ext(ext: &str) -> &'static str {
    match ext {
        "rs" => "rust",
        "ts" | "mts" | "cts" => "ts",
        "tsx" => "tsx",
        "js" | "mjs" | "cjs" => "js",
        "jsx" => "jsx",
        "json" => "json",
        "toml" => "toml",
        "yaml" | "yml" => "yaml",
        "css" => "css",
        "html" | "htm" => "html",
        "sh" | "bash" | "zsh" => "sh",
        "py" => "py",
        "sql" => "sql",
        "xml" | "svg" => "xml",
        _ => "",
    }
}

fn image_ext(ext: &str) -> bool {
    matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "gif")
}

fn resolve_local_path(raw: &str, roots: &[PathBuf]) -> Result<(PathBuf, PathBuf), String> {
    let candidate = if raw.len() >= 7 && raw[..7].eq_ignore_ascii_case("file://") {
        let parsed = Url::parse(raw).map_err(|_| "That file:// address could not be parsed.")?;
        if !matches!(parsed.host_str(), None | Some("") | Some("localhost")) {
            return Err("Remote file:// addresses cannot be opened.".into());
        }
        parsed
            .to_file_path()
            .map_err(|()| "That file:// address is not a local path.")?
    } else {
        PathBuf::from(raw)
    };
    if candidate.as_os_str().is_empty()
        || raw.contains('\0')
        || candidate.components().any(|c| c == Component::ParentDir)
    {
        return Err("That path is not allowed.".into());
    }
    let as_str = candidate.to_string_lossy();
    if candidate.is_absolute() {
        let canonical = std::fs::canonicalize(&candidate)
            .map_err(|_| "That file does not exist or cannot be read.".to_owned())?;
        for root in roots {
            if let Ok(real_root) = std::fs::canonicalize(root)
                && canonical.starts_with(&real_root)
            {
                return Ok((canonical, real_root));
            }
        }
        return Err(
            "This file is outside the agent workspace and configured project folders.".into(),
        );
    }
    for root in roots {
        if is_inside(root, &as_str, root)
            && let Ok(real_root) = std::fs::canonicalize(root)
            && let Ok(canonical) = std::fs::canonicalize(root.join(&candidate))
            && canonical.starts_with(&real_root)
            && canonical.is_file()
        {
            return Ok((canonical, real_root));
        }
    }
    Err("This file is outside the agent workspace and configured project folders.".into())
}

fn wrap_code_block(text: &str, lang: &str) -> String {
    let mut fence_len = 3usize;
    while text.contains(&"`".repeat(fence_len)) {
        fence_len += 1;
    }
    let fence = "`".repeat(fence_len);
    format!("{fence}{lang}\n{text}\n{fence}")
}

fn fetch_local(id: u64, raw_url: &str, roots: &[PathBuf], allow_local: bool) -> BridgeMessage {
    if !allow_local {
        return err_result(
            id,
            Some(raw_url.to_owned()),
            "Local file links from another player's window cannot be opened on this computer.",
        );
    }
    if roots.is_empty() {
        return err_result(
            id,
            Some(raw_url.to_owned()),
            "No agent workspace or project folders are configured.",
        );
    }
    let (raw_path, range) = split_line_suffix(raw_url);
    let (path, root) = match resolve_local_path(raw_path, roots) {
        Ok(found) => found,
        Err(why) => return err_result(id, Some(raw_url.to_owned()), why),
    };
    let Ok(meta) = std::fs::metadata(&path) else {
        return err_result(id, Some(raw_url.to_owned()), "That file cannot be read.");
    };
    if !meta.is_file() {
        return err_result(
            id,
            Some(raw_url.to_owned()),
            "That path is not a regular file.",
        );
    }
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let rel = path
        .strip_prefix(&root)
        .unwrap_or(&path)
        .to_string_lossy()
        .replace('\\', "/");
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| rel.clone());
    let title = match range {
        Some(r) => format!("{file_name}:{}", r.start),
        None => file_name,
    };

    if image_ext(&ext) {
        let mut bytes = Vec::new();
        let read = std::fs::File::open(&path)
            .and_then(|f| f.take(MAX_FETCH_BYTES as u64 + 1).read_to_end(&mut bytes));
        if read.is_err() {
            return err_result(id, Some(rel), "Could not read image file.");
        }
        if bytes.len() > MAX_FETCH_BYTES {
            return err_result(id, Some(rel), "Image is larger than 1 MiB.");
        }
        let Some(mime) = sniff_image(&bytes) else {
            return err_result(
                id,
                Some(rel),
                "Image bytes did not match a supported format.",
            );
        };
        let encoded = format!("data:{mime};base64,{}", STANDARD.encode(&bytes));
        return ok_result(
            id,
            LinkContentKind::Image,
            Some(title),
            rel,
            Some(encoded),
            false,
        );
    }

    let mut bytes = Vec::new();
    let read = std::fs::File::open(&path).and_then(|f| {
        f.take(MAX_LOCAL_TEXT_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
    });
    if read.is_err() {
        return err_result(id, Some(rel), "Could not read file.");
    }
    let cut_bytes = bytes.len() > MAX_LOCAL_TEXT_BYTES;
    if cut_bytes {
        bytes.truncate(MAX_LOCAL_TEXT_BYTES);
    }
    if bytes.contains(&0) {
        return err_result(id, Some(rel), "Binary file cannot be shown as text.");
    }
    let Ok(text) = String::from_utf8(bytes) else {
        return err_result(id, Some(rel), "Binary file cannot be shown as text.");
    };
    let cleaned = sanitize_text(&text.replace("\r\n", "\n").replace('\r', "\n"), true);

    if matches!(ext.as_str(), "md" | "markdown") && range.is_none() {
        let cut_chars = utf16_len(&cleaned) > MAX_BODY_CHARS;
        let body = if cut_chars {
            clip(&cleaned, MAX_BODY_CHARS)
        } else {
            cleaned
        };
        return ok_result(
            id,
            LinkContentKind::Markdown,
            Some(title),
            rel,
            Some(body),
            cut_bytes || cut_chars,
        );
    }

    let mut truncated = cut_bytes;
    let body_text = if let Some(r) = range
        && utf16_len(&cleaned) > MAX_BODY_CHARS - 100
    {
        let lines: Vec<&str> = cleaned.lines().collect();
        let start_idx = r.start.saturating_sub(21).min(lines.len());
        let end_idx = r
            .end
            .unwrap_or(r.start.saturating_add(100))
            .min(lines.len());
        truncated = true;
        let slice = lines[start_idx..end_idx.max(start_idx)].join("\n");
        let clipped = clip(&slice, MAX_BODY_CHARS - 120);
        format!(
            "Lines {}-{}:\n\n{}",
            start_idx + 1,
            end_idx.max(start_idx),
            wrap_code_block(&clipped, lang_for_ext(&ext))
        )
    } else {
        let reserve = 24;
        let max_code = MAX_BODY_CHARS.saturating_sub(reserve);
        let cut_chars = utf16_len(&cleaned) > max_code;
        if cut_chars {
            truncated = true;
        }
        let code = if cut_chars {
            clip(&cleaned, max_code)
        } else {
            cleaned
        };
        wrap_code_block(&code, lang_for_ext(&ext))
    };

    ok_result(
        id,
        LinkContentKind::Markdown,
        Some(title),
        rel,
        Some(body_text),
        truncated,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::http::header;
    use axum::response::{IntoResponse, Redirect};
    use axum::routing::get;

    async fn mock_server() -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route(
                "/page",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                        "<title>Hi</title><p>Hello <b>world</b></p>",
                    )
                }),
            )
            .route(
                "/doc.md",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "text/markdown")],
                        "# Heading\n\nSome text",
                    )
                }),
            )
            .route(
                "/plain.txt",
                get(|| async { ([(header::CONTENT_TYPE, "text/plain")], "plain body") }),
            )
            .route(
                "/pic.png",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "image/png")],
                        b"\x89PNG\r\n\x1a\n1234".to_vec(),
                    )
                }),
            )
            .route(
                "/clip.mp4",
                get(|| async { ([(header::CONTENT_TYPE, "video/mp4")], vec![0u8; 16]) }),
            )
            .route(
                "/big.txt",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "text/plain")],
                        "a".repeat(MAX_FETCH_BYTES + 100),
                    )
                }),
            )
            .route(
                "/redir",
                get(|| async { Redirect::temporary("http://127.0.0.1:1/nope").into_response() }),
            );
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (format!("http://127.0.0.1:{}", addr.port()), handle)
    }

    #[test]
    fn public_ip_blocks_private_loopback_and_special_ranges() {
        for bad in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.1.1",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "203.0.113.5",
            "::1",
            "::",
            "fc00::1",
            "fe80::1",
            "2001:db8::1",
            "::ffff:127.0.0.1",
            "::ffff:192.168.0.5",
        ] {
            assert!(!is_public_ip(bad.parse().unwrap()), "{bad}");
        }
        for good in [
            "1.1.1.1",
            "8.8.8.8",
            "93.184.216.34",
            "2606:2800:220:1::248",
        ] {
            assert!(is_public_ip(good.parse().unwrap()), "{good}");
        }
    }

    #[tokio::test]
    async fn web_fetch_handles_types_and_ssrf_blocks_loopback() {
        let (base, server) = mock_server().await;
        let blocked = fetch_web(1, &format!("{base}/page"), false).await;
        assert!(matches!(
            blocked,
            BridgeMessage::LinkResult { ok: false, .. }
        ));

        let html = fetch_web(2, &format!("{base}/page"), true).await;
        assert!(matches!(
            html,
            BridgeMessage::LinkResult {
                ok: true,
                kind: Some(LinkContentKind::Markdown),
                title: Some(ref t),
                body: Some(ref b),
                ..
            } if t == "Hi" && b.contains("**world**")
        ));

        let md = fetch_web(3, &format!("{base}/doc.md"), true).await;
        assert!(matches!(
            md,
            BridgeMessage::LinkResult {
                ok: true,
                kind: Some(LinkContentKind::Markdown),
                body: Some(ref b),
                ..
            } if b == "# Heading\n\nSome text"
        ));

        let txt = fetch_web(4, &format!("{base}/plain.txt"), true).await;
        assert!(matches!(
            txt,
            BridgeMessage::LinkResult {
                ok: true,
                kind: Some(LinkContentKind::Text),
                body: Some(ref b),
                ..
            } if b == "plain body"
        ));

        let img = fetch_web(5, &format!("{base}/pic.png"), true).await;
        assert!(matches!(
            img,
            BridgeMessage::LinkResult {
                ok: true,
                kind: Some(LinkContentKind::Image),
                body: Some(ref b),
                ..
            } if b.starts_with("data:image/png;base64,")
        ));

        let video = fetch_web(6, &format!("{base}/clip.mp4"), true).await;
        assert!(matches!(
            video,
            BridgeMessage::LinkResult {
                ok: true,
                kind: Some(LinkContentKind::Video),
                body: None,
                ..
            }
        ));

        let big = fetch_web(7, &format!("{base}/big.txt"), true).await;
        assert!(matches!(
            big,
            BridgeMessage::LinkResult {
                ok: true,
                truncated: Some(true),
                ..
            }
        ));

        // Even a redirect target to loopback is refused when allow_private is false.
        let redir_url = format!("{base}/redir");
        let redir = fetch_web(8, &redir_url, false).await;
        assert!(matches!(redir, BridgeMessage::LinkResult { ok: false, .. }));

        server.abort();
    }

    #[test]
    fn local_file_reading_is_scoped_and_supports_line_ranges() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let md_path = root.path().join("README.md");
        let code_path = root.path().join("main.rs");
        let secret_path = outside.path().join("secret.txt");
        std::fs::write(&md_path, "# Notes\n\nHello").unwrap();
        std::fs::write(&code_path, "fn main() {}\n".repeat(1200)).unwrap();
        std::fs::write(&secret_path, "secret").unwrap();
        let roots = vec![root.path().to_path_buf()];

        // Disallowed when allow_local is false.
        let denied = fetch_local(1, "README.md", &roots, false);
        assert!(matches!(
            denied,
            BridgeMessage::LinkResult { ok: false, .. }
        ));

        // Relative Markdown path succeeds.
        let md = fetch_local(2, "README.md", &roots, true);
        assert!(matches!(
            md,
            BridgeMessage::LinkResult {
                ok: true,
                kind: Some(LinkContentKind::Markdown),
                body: Some(ref b),
                ..
            } if b == "# Notes\n\nHello"
        ));

        // Absolute file:// path with :line slices a focused window.
        let file_url = format!("{}:500", Url::from_file_path(&code_path).unwrap().as_str());
        let code = fetch_local(3, &file_url, &roots, true);
        assert!(matches!(
            code,
            BridgeMessage::LinkResult {
                ok: true,
                kind: Some(LinkContentKind::Markdown),
                title: Some(ref t),
                body: Some(ref b),
                truncated: Some(true),
                ..
            } if t == "main.rs:500" && b.contains("```rust") && b.contains("Lines 480-600:")
        ));

        // Parent traversal and outside paths are rejected.
        let trav = fetch_local(4, "../secret.txt", &roots, true);
        assert!(matches!(trav, BridgeMessage::LinkResult { ok: false, .. }));
        let ext = fetch_local(5, secret_path.to_str().unwrap(), &roots, true);
        assert!(matches!(ext, BridgeMessage::LinkResult { ok: false, .. }));

        #[cfg(unix)]
        {
            let link_path = root.path().join("escape.txt");
            std::os::unix::fs::symlink(&secret_path, &link_path).unwrap();
            let esc = fetch_local(6, "escape.txt", &roots, true);
            assert!(matches!(esc, BridgeMessage::LinkResult { ok: false, .. }));
        }
    }
}
