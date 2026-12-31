//! Persistent host lobby key storage (`~/.config/vr-lobby/lobby.json`),
//! invite URL parsing, and guest dial exponential backoff.
//! Mirrors `web/src/net/tailcatSignaling.ts`.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

pub const DIAL_RETRY_MS: u64 = 2_000;
pub const DIAL_RETRY_MAX_MS: u64 = 15_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredLobby {
    pub addr: String,
    pub private_key: String,
    pub preshared_key: String,
    pub region_id: i64,
}

pub fn default_lobby_store_path() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        if !xdg.is_empty() {
            return PathBuf::from(xdg).join("vr-lobby").join("lobby.json");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        if !home.is_empty() {
            return PathBuf::from(home)
                .join(".config")
                .join("vr-lobby")
                .join("lobby.json");
        }
    }
    PathBuf::from("lobby.json")
}

pub fn read_stored_lobby(path: &Path) -> Option<StoredLobby> {
    let text = fs::read_to_string(path).ok()?;
    let parsed: StoredLobby = serde_json::from_str(&text).ok()?;
    if parsed.addr.starts_with("tc")
        && parsed.private_key.starts_with("privkey:")
        && parsed.preshared_key.starts_with("psk:")
    {
        Some(parsed)
    } else {
        None
    }
}

pub fn write_stored_lobby(path: &Path, lobby: &StoredLobby) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).with_context(|| format!("creating {}", parent.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    let json = serde_json::to_string_pretty(lobby)?;
    fs::write(path, json).with_context(|| format!("writing {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub fn clear_stored_lobby(path: &Path) -> Result<()> {
    if path.exists() {
        fs::remove_file(path).with_context(|| format!("removing {}", path.display()))?;
    }
    Ok(())
}

/// Percent-decodes an RFC 3986 query/fragment value (`%XX` and `+`).
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Extracts a `tc...` lobby address from a bare address or a full `https://...#invite=tc...` URL.
pub fn parse_invite(raw: &str) -> Option<String> {
    let text = raw.trim();
    let invite = if let Some(hash_at) = text.find('#') {
        let frag = &text[hash_at + 1..];
        frag.split('&').find_map(|pair| {
            let (k, v) = pair.split_once('=')?;
            if k == "invite" {
                Some(percent_decode(v).trim().to_string())
            } else {
                None
            }
        })?
    } else {
        text.to_string()
    };
    if invite.starts_with("tc") && invite.len() > 2 && !invite.chars().any(char::is_whitespace) {
        Some(invite)
    } else {
        None
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Host,
    Guest,
}

impl Role {
    pub fn peer_id(self) -> u8 {
        match self {
            Role::Host => 0,
            Role::Guest => 1,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Role::Host => "host",
            Role::Guest => "guest",
        }
    }
}

/// One link serves both players: owning the key for `invite` means Host, otherwise Guest.
pub fn role_for_invite(invite: &str, stored: Option<&StoredLobby>) -> Role {
    if stored.is_some_and(|s| s.addr == invite) {
        Role::Host
    } else {
        Role::Guest
    }
}

/// Exponential backoff matching `web/src/net/tailcatSignaling.ts` (2 s .. 15 s).
pub fn next_dial_retry_delay_ms(attempt: u32) -> u64 {
    let exp = attempt.min(10);
    DIAL_RETRY_MAX_MS.min(DIAL_RETRY_MS.saturating_mul(1u64 << exp))
}

pub fn is_permanent_dial_error(err: &anyhow::Error) -> bool {
    let msg = format!("{err:#}").to_ascii_lowercase();
    ["invalid", "legacy", "parsing", "required", "must be"]
        .iter()
        .any(|needle| msg.contains(needle))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bare_and_url_invites_and_matches_role() {
        assert_eq!(parse_invite("tcAbc123").as_deref(), Some("tcAbc123"));
        assert_eq!(
            parse_invite("https://example.github.io/vr-lobby/#foo=1&invite=tcAbc%2B123").as_deref(),
            Some("tcAbc+123")
        );
        assert_eq!(parse_invite("not-an-invite"), None);

        let stored = StoredLobby {
            addr: "tcHostKey".into(),
            private_key: "privkey:00".into(),
            preshared_key: "psk:00".into(),
            region_id: 1,
        };
        assert_eq!(role_for_invite("tcHostKey", Some(&stored)), Role::Host);
        assert_eq!(role_for_invite("tcOther", Some(&stored)), Role::Guest);
    }

    #[test]
    fn retry_backoff_and_roundtrip_storage() {
        assert_eq!(next_dial_retry_delay_ms(0), 2_000);
        assert_eq!(next_dial_retry_delay_ms(1), 4_000);
        assert_eq!(next_dial_retry_delay_ms(2), 8_000);
        assert_eq!(next_dial_retry_delay_ms(3), 15_000);
        assert_eq!(next_dial_retry_delay_ms(9), 15_000);

        let path = std::env::temp_dir().join(format!("vr-lobby-store-test-{}.json", std::process::id()));
        let lobby = StoredLobby {
            addr: "tcPersistTest".into(),
            private_key: "privkey:1122".into(),
            preshared_key: "psk:3344".into(),
            region_id: 4,
        };
        write_stored_lobby(&path, &lobby).unwrap();
        assert_eq!(read_stored_lobby(&path).as_ref(), Some(&lobby));
        clear_stored_lobby(&path).unwrap();
        assert_eq!(read_stored_lobby(&path), None);
    }
}
