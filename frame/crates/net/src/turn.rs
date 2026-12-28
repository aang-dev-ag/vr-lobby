//! Cloudflare Realtime TURN ephemeral credential minting (M4 / P6).
//!
//! Reads credentials from environment variables (`CF_TURN_KEY_ID`, `CF_TURN_API_TOKEN`, optional
//! `CF_TURN_TTL_SECS`) or from `$XDG_CONFIG_HOME/vr-lobby/turn.toml` (falling back to
//! `~/.config/vr-lobby/turn.toml`), accepting either simple `key = "value"` TOML lines or JSON.
//! `api_token` is redacted in `Debug` output and never echoed into errors or logs.

use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use serde::Deserialize;
use serde_json::Value;
use vr_lobby_proto::{IceServer, IceUrls};

pub const DEFAULT_TURN_TTL_SECS: u32 = 86_400;
const TURN_HTTP_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, PartialEq, Eq)]
pub struct CloudflareTurnConfig {
    pub key_id: String,
    pub api_token: String,
    pub ttl_secs: u32,
}

impl fmt::Debug for CloudflareTurnConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CloudflareTurnConfig")
            .field("key_id", &self.key_id)
            .field("api_token", &"[redacted]")
            .field("ttl_secs", &self.ttl_secs)
            .finish()
    }
}

pub fn default_turn_config_path() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        if !xdg.is_empty() {
            return PathBuf::from(xdg).join("vr-lobby").join("turn.toml");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        if !home.is_empty() {
            return PathBuf::from(home)
                .join(".config")
                .join("vr-lobby")
                .join("turn.toml");
        }
    }
    PathBuf::from("turn.toml")
}

#[derive(Deserialize)]
struct JsonTurnConfig {
    key_id: String,
    api_token: String,
    ttl_secs: Option<u32>,
}

fn strip_inline_comment(line: &str) -> &str {
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if in_double {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
        } else if in_single {
            if ch == '\'' {
                in_single = false;
            }
        } else {
            match ch {
                '"' => in_double = true,
                '\'' => in_single = true,
                '#' => return &line[..idx],
                _ => {}
            }
        }
    }
    line
}

fn unquote_toml_value(raw: &str, key: &str) -> Result<String> {
    let s = raw.trim();
    if let Some(inner) = s.strip_prefix('"').and_then(|rest| rest.strip_suffix('"')) {
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                match chars.next() {
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some('n') => out.push('\n'),
                    Some('t') => out.push('\t'),
                    Some('r') => out.push('\r'),
                    Some(_) | None => bail!("invalid escape sequence in '{key}'"),
                }
            } else {
                out.push(c);
            }
        }
        return Ok(out);
    }
    if let Some(inner) = s
        .strip_prefix('\'')
        .and_then(|rest| rest.strip_suffix('\''))
    {
        return Ok(inner.to_string());
    }
    if s.starts_with('"') || s.starts_with('\'') {
        bail!("unterminated quote in '{key}'");
    }
    Ok(s.to_string())
}

fn validate_turn_config(key_id: String, api_token: String, ttl_secs: u32) -> Result<CloudflareTurnConfig> {
    let key_id = key_id.trim().to_string();
    let api_token = api_token.trim().to_string();
    if key_id.is_empty() {
        bail!("TURN config missing non-empty 'key_id'");
    }
    if api_token.is_empty() {
        bail!("TURN config missing non-empty 'api_token'");
    }
    if ttl_secs == 0 {
        bail!("TURN config 'ttl_secs' must be greater than zero");
    }
    Ok(CloudflareTurnConfig {
        key_id,
        api_token,
        ttl_secs,
    })
}

/// Parses a `CloudflareTurnConfig` from either JSON or simple `key = "value"` TOML lines.
pub fn parse_turn_config_str(text: &str) -> Result<CloudflareTurnConfig> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        bail!("TURN config is empty");
    }
    if trimmed.starts_with('{') {
        let parsed: JsonTurnConfig =
            serde_json::from_str(trimmed).map_err(|_| anyhow::anyhow!("invalid JSON TURN config"))?;
        return validate_turn_config(
            parsed.key_id,
            parsed.api_token,
            parsed.ttl_secs.unwrap_or(DEFAULT_TURN_TTL_SECS),
        );
    }

    let mut key_id: Option<String> = None;
    let mut api_token: Option<String> = None;
    let mut ttl_secs: u32 = DEFAULT_TURN_TTL_SECS;

    for (line_no, raw_line) in text.lines().enumerate() {
        let line = strip_inline_comment(raw_line).trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            bail!("invalid TURN config line {}: expected key = value", line_no + 1);
        };
        let key = k.trim();
        match key {
            "key_id" => {
                key_id = Some(unquote_toml_value(v, "key_id")?);
            }
            "api_token" => {
                api_token = Some(unquote_toml_value(v, "api_token")?);
            }
            "ttl_secs" => {
                let raw_ttl = unquote_toml_value(v, "ttl_secs")?;
                let cleaned: String = raw_ttl.chars().filter(|&c| c != '_').collect();
                ttl_secs = cleaned
                    .trim()
                    .parse::<u32>()
                    .with_context(|| format!("invalid 'ttl_secs' on line {}", line_no + 1))?;
            }
            _ => {}
        }
    }

    let key_id = key_id.context("TURN config missing 'key_id'")?;
    let api_token = api_token.context("TURN config missing 'api_token'")?;
    validate_turn_config(key_id, api_token, ttl_secs)
}

/// Loads Cloudflare TURN credentials from environment variables (`CF_TURN_KEY_ID`,
/// `CF_TURN_API_TOKEN`, optional `CF_TURN_TTL_SECS`) first, then falls back to `path`.
pub fn load_turn_config(path: &Path) -> Option<CloudflareTurnConfig> {
    if let (Ok(key_id), Ok(api_token)) = (
        std::env::var("CF_TURN_KEY_ID"),
        std::env::var("CF_TURN_API_TOKEN"),
    ) {
        if !key_id.trim().is_empty() && !api_token.trim().is_empty() {
            let ttl_secs = match std::env::var("CF_TURN_TTL_SECS") {
                Ok(raw) if !raw.trim().is_empty() => match raw.trim().parse::<u32>() {
                    Ok(v) if v > 0 => v,
                    _ => {
                        log::warn!(
                            "Invalid CF_TURN_TTL_SECS; defaulting to {DEFAULT_TURN_TTL_SECS}s"
                        );
                        DEFAULT_TURN_TTL_SECS
                    }
                },
                _ => DEFAULT_TURN_TTL_SECS,
            };
            return validate_turn_config(key_id, api_token, ttl_secs).ok();
        }
    }

    let text = fs::read_to_string(path).ok()?;
    match parse_turn_config_str(&text) {
        Ok(cfg) => Some(cfg),
        Err(err) => {
            log::warn!("Ignoring invalid TURN config {}: {err}", path.display());
            None
        }
    }
}

fn parse_ice_server_entry(val: &Value) -> Result<IceServer> {
    let obj = val
        .as_object()
        .context("iceServers entry must be a JSON object")?;
    let urls_val = obj
        .get("urls")
        .context("iceServers entry missing 'urls' field")?;
    let urls = match urls_val {
        Value::String(s) => {
            if s.trim().is_empty() {
                bail!("iceServers entry 'urls' string is empty");
            }
            IceUrls::Single(s.clone())
        }
        Value::Array(arr) => {
            if arr.is_empty() {
                bail!("iceServers entry 'urls' array is empty");
            }
            let mut list = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item
                    .as_str()
                    .context("iceServers 'urls' array entries must be strings")?;
                if s.trim().is_empty() {
                    bail!("iceServers 'urls' array contains empty string");
                }
                list.push(s.to_string());
            }
            IceUrls::Multiple(list)
        }
        _ => bail!("iceServers entry 'urls' must be a string or array of strings"),
    };

    let parse_opt_str = |key: &str| -> Result<Option<String>> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.clone())),
            Some(_) => bail!("iceServers entry '{key}' must be a string"),
        }
    };

    Ok(IceServer {
        urls,
        username: parse_opt_str("username")?,
        credential: parse_opt_str("credential")?,
    })
}

/// Parses Cloudflare's `generate-ice-servers` JSON response supporting object and array forms
/// of `iceServers`, and both single-string and array forms of `urls`.
pub fn parse_cloudflare_turn_response(json_str: &str) -> Result<Vec<IceServer>> {
    let root: Value =
        serde_json::from_str(json_str).context("parsing Cloudflare TURN response JSON")?;
    let ice_val = root
        .as_object()
        .context("Cloudflare TURN response must be a JSON object")?
        .get("iceServers")
        .context("Cloudflare TURN response missing 'iceServers'")?;

    match ice_val {
        Value::Object(_) => Ok(vec![parse_ice_server_entry(ice_val)?]),
        Value::Array(arr) => {
            if arr.is_empty() {
                bail!("Cloudflare TURN response 'iceServers' array is empty");
            }
            arr.iter().map(parse_ice_server_entry).collect()
        }
        _ => bail!("Cloudflare TURN response 'iceServers' must be an object or array"),
    }
}

/// Mints ephemeral Cloudflare Realtime TURN ICE server credentials via HTTPS (`rustls-tls`).
pub async fn mint_cloudflare_turn_credentials(cfg: &CloudflareTurnConfig) -> Result<Vec<IceServer>> {
    let key_id = cfg.key_id.trim();
    let api_token = cfg.api_token.trim();
    if key_id.is_empty() {
        bail!("Cloudflare TURN key_id is empty");
    }
    if api_token.is_empty() {
        bail!("Cloudflare TURN api_token is empty");
    }
    if cfg.ttl_secs == 0 {
        bail!("Cloudflare TURN ttl_secs must be greater than zero");
    }

    let url = format!(
        "https://rtc.live.cloudflare.com/v1/turn/keys/{key_id}/credentials/generate-ice-servers"
    );
    let client = reqwest::Client::builder()
        .timeout(TURN_HTTP_TIMEOUT)
        .build()
        .context("building HTTP client for Cloudflare TURN")?;

    let resp = client
        .post(&url)
        .bearer_auth(api_token)
        .json(&serde_json::json!({ "ttl": cfg.ttl_secs }))
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("Cloudflare TURN request failed: {}", e.without_url()))?;

    let status = resp.status();
    if !status.is_success() {
        bail!("Cloudflare TURN credential request failed with HTTP {status}");
    }

    let body = resp
        .text()
        .await
        .map_err(|e| anyhow::anyhow!("reading Cloudflare TURN response: {}", e.without_url()))?;
    parse_cloudflare_turn_response(&body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_single_object_cloudflare_turn_response() {
        let json = r#"{
            "iceServers": {
                "urls": [
                    "stun:stun.cloudflare.com:3478",
                    "turn:turn.cloudflare.com:3478?transport=udp"
                ],
                "username": "user123",
                "credential": "cred456"
            }
        }"#;
        let servers = parse_cloudflare_turn_response(json).unwrap();
        assert_eq!(servers.len(), 1);
        assert_eq!(
            servers[0].urls,
            IceUrls::Multiple(vec![
                "stun:stun.cloudflare.com:3478".into(),
                "turn:turn.cloudflare.com:3478?transport=udp".into(),
            ])
        );
        assert_eq!(servers[0].username.as_deref(), Some("user123"));
        assert_eq!(servers[0].credential.as_deref(), Some("cred456"));
    }

    #[test]
    fn parses_array_and_single_url_cloudflare_turn_responses() {
        let json_arr = r#"{
            "iceServers": [
                {
                    "urls": "stun:stun.cloudflare.com:3478"
                },
                {
                    "urls": ["turn:turn.cloudflare.com:3478?transport=udp"],
                    "username": "u",
                    "credential": "p"
                }
            ]
        }"#;
        let servers = parse_cloudflare_turn_response(json_arr).unwrap();
        assert_eq!(servers.len(), 2);
        assert_eq!(
            servers[0].urls,
            IceUrls::Single("stun:stun.cloudflare.com:3478".into())
        );
        assert_eq!(servers[0].username, None);
        assert_eq!(servers[0].credential, None);
        assert_eq!(servers[1].username.as_deref(), Some("u"));
        assert_eq!(servers[1].credential.as_deref(), Some("p"));

        let json_single_obj_url = r#"{
            "iceServers": {
                "urls": "turn:turn.cloudflare.com:53?transport=udp",
                "username": "u2",
                "credential": "p2"
            }
        }"#;
        let servers2 = parse_cloudflare_turn_response(json_single_obj_url).unwrap();
        assert_eq!(servers2.len(), 1);
        assert_eq!(
            servers2[0].urls,
            IceUrls::Single("turn:turn.cloudflare.com:53?transport=udp".into())
        );
    }

    #[test]
    fn rejects_malformed_cloudflare_turn_responses() {
        for bad in [
            "not json",
            "{}",
            r#"{"iceServers": []}"#,
            r#"{"iceServers": "oops"}"#,
            r#"{"iceServers": {"username": "u"}}"#,
            r#"{"iceServers": {"urls": ""}}"#,
            r#"{"iceServers": {"urls": []}}"#,
            r#"{"iceServers": {"urls": [123]}}"#,
            r#"{"iceServers": {"urls": ["turn:a"], "credential": 42}}"#,
            r#"{"iceServers": [null]}"#,
        ] {
            assert!(
                parse_cloudflare_turn_response(bad).is_err(),
                "expected error for malformed response: {bad}"
            );
        }
    }

    #[test]
    fn parses_toml_and_json_turn_config_strings() {
        let toml = r#"
            # Cloudflare Realtime TURN
            [turn]
            key_id = "cf-key-01" # inline comment
            api_token = 'tok#with#hashes'
            ttl_secs = 14_400
        "#;
        let cfg = parse_turn_config_str(toml).unwrap();
        assert_eq!(cfg.key_id, "cf-key-01");
        assert_eq!(cfg.api_token, "tok#with#hashes");
        assert_eq!(cfg.ttl_secs, 14_400);

        let toml_default_ttl = r#"
            key_id = "cf-key-02"
            api_token = "esc\"aped\\tok"
        "#;
        let cfg2 = parse_turn_config_str(toml_default_ttl).unwrap();
        assert_eq!(cfg2.key_id, "cf-key-02");
        assert_eq!(cfg2.api_token, "esc\"aped\\tok");
        assert_eq!(cfg2.ttl_secs, DEFAULT_TURN_TTL_SECS);

        let json = r#"{"key_id":"cf-json","api_token":"secret-json","ttl_secs":3600}"#;
        let cfg3 = parse_turn_config_str(json).unwrap();
        assert_eq!(cfg3.key_id, "cf-json");
        assert_eq!(cfg3.api_token, "secret-json");
        assert_eq!(cfg3.ttl_secs, 3600);

        let json_default_ttl = r#"{"key_id":"cf-json-2","api_token":"secret-2"}"#;
        let cfg4 = parse_turn_config_str(json_default_ttl).unwrap();
        assert_eq!(cfg4.ttl_secs, DEFAULT_TURN_TTL_SECS);

        for bad in [
            "",
            r#"key_id = "only-key""#,
            r#"api_token = "only-token""#,
            r#"key_id = ""
api_token = "t""#,
            r#"key_id = "k"
api_token = "t"
ttl_secs = 0"#,
            r#"{"key_id":"k","api_token":"t","ttl_secs":0}"#,
            "bad line without equals",
        ] {
            assert!(
                parse_turn_config_str(bad).is_err(),
                "expected error for invalid config: {bad}"
            );
        }
    }

    #[test]
    fn debug_redacts_api_token() {
        let secret = "super-secret-cf-token-xyz";
        let cfg = CloudflareTurnConfig {
            key_id: "key-123".into(),
            api_token: secret.into(),
            ttl_secs: 3600,
        };
        let rendered = format!("{cfg:?}");
        assert!(rendered.contains("key-123"));
        assert!(rendered.contains("[redacted]"));
        assert!(!rendered.contains(secret));
    }

    #[test]
    fn load_turn_config_reads_file_fallback() {
        let path = std::env::temp_dir().join(format!(
            "vr-lobby-turn-config-test-{}.toml",
            std::process::id()
        ));
        let content = "key_id = \"file-key\"\napi_token = \"file-tok\"\nttl_secs = 7200\n";
        fs::write(&path, content).unwrap();
        let loaded = load_turn_config(&path);
        let _ = fs::remove_file(&path);
        assert_eq!(
            loaded,
            Some(CloudflareTurnConfig {
                key_id: "file-key".into(),
                api_token: "file-tok".into(),
                ttl_secs: 7200,
            })
        );
    }
}
