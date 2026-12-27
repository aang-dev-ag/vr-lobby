//! Per-game native voice-chat handoff policy and tracker.
//! Watches external non-virtual `Stream/Input/Audio` PipeWire nodes (matching
//! Valve's own `microphone-tracker.lua` predicate) and pauses lobby voice when
//! another game/app activates the microphone.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const GAME_VOICE_REASON: &str = "in-game voice chat";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffPolicy {
    #[default]
    Auto,
    AlwaysKeep,
    AlwaysDisable,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HandoffConfig {
    #[serde(default)]
    pub default_policy: HandoffPolicy,
    #[serde(default)]
    pub apps: HashMap<String, HandoffPolicy>,
}

impl Default for HandoffConfig {
    fn default() -> Self {
        Self {
            default_policy: HandoffPolicy::Auto,
            apps: HashMap::new(),
        }
    }
}

pub fn default_handoff_config_path() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        if !xdg.is_empty() {
            return PathBuf::from(xdg).join("vr-lobby").join("voice-handoff.toml");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        if !home.is_empty() {
            return PathBuf::from(home)
                .join(".config")
                .join("vr-lobby")
                .join("voice-handoff.toml");
        }
    }
    PathBuf::from("voice-handoff.toml")
}

const DEFAULT_TOML_TEMPLATE: &str = r#"# Per-game voice handoff policy for vr-lobby on Steam Frame.
# Valid values: "auto", "always_keep", "always_disable".
default_policy = "auto"

[apps]
# Example overrides keyed by Steam AppID or process binary name:
# "123456" = "always_keep"
# "some-game" = "always_disable"
"#;

pub fn load_or_create_handoff_config(path: &Path) -> HandoffConfig {
    if let Ok(text) = fs::read_to_string(path) {
        if let Ok(cfg) = toml::from_str::<HandoffConfig>(&text) {
            return cfg;
        }
    } else if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
        let _ = fs::write(path, DEFAULT_TOML_TEMPLATE);
    }
    HandoffConfig::default()
}

pub fn parse_steam_app_id_from_environ(bytes: &[u8]) -> Option<String> {
    for entry in bytes.split(|&b| b == 0) {
        if let Ok(s) = std::str::from_utf8(entry) {
            if let Some(val) = s.strip_prefix("SteamAppId=") {
                if !val.is_empty() && val != "0" {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

pub fn read_steam_app_id_for_pid(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    let bytes = fs::read(format!("/proc/{pid}/environ")).ok()?;
    parse_steam_app_id_from_environ(&bytes)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveMicStream {
    pub node_id: u32,
    pub pid: Option<u32>,
    pub app_name: String,
    pub binary: String,
    pub steam_app_id: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HandoffState {
    pub paused: bool,
    pub reason: Option<String>,
    pub game_name: Option<String>,
}

pub struct HandoffTracker {
    config: HandoffConfig,
    streams: HashMap<u32, ActiveMicStream>,
}

impl HandoffTracker {
    pub fn new(config: HandoffConfig) -> Self {
        Self {
            config,
            streams: HashMap::new(),
        }
    }

    pub fn add_or_update(&mut self, stream: ActiveMicStream) -> HandoffState {
        self.streams.insert(stream.node_id, stream);
        self.evaluate()
    }

    pub fn remove(&mut self, node_id: u32) -> HandoffState {
        self.streams.remove(&node_id);
        self.evaluate()
    }

    pub fn clear(&mut self) -> HandoffState {
        self.streams.clear();
        self.evaluate()
    }

    pub fn active_count(&self) -> usize {
        self.streams.len()
    }

    pub fn policy_for(&self, s: &ActiveMicStream) -> HandoffPolicy {
        if let Some(ref id) = s.steam_app_id {
            if let Some(&p) = self.config.apps.get(id) {
                return p;
            }
        }
        if !s.binary.is_empty() {
            if let Some(&p) = self.config.apps.get(&s.binary) {
                return p;
            }
        }
        if !s.app_name.is_empty() {
            if let Some(&p) = self.config.apps.get(&s.app_name) {
                return p;
            }
        }
        self.config.default_policy
    }

    pub fn evaluate(&self) -> HandoffState {
        let mut paused_by: Option<&ActiveMicStream> = None;
        for s in self.streams.values() {
            match self.policy_for(s) {
                HandoffPolicy::AlwaysKeep => continue,
                HandoffPolicy::AlwaysDisable | HandoffPolicy::Auto => {
                    paused_by = Some(s);
                    break;
                }
            }
        }
        match paused_by {
            Some(s) => {
                let name = if !s.app_name.is_empty() {
                    Some(s.app_name.clone())
                } else if !s.binary.is_empty() {
                    Some(s.binary.clone())
                } else {
                    s.steam_app_id.clone()
                };
                HandoffState {
                    paused: true,
                    reason: Some(GAME_VOICE_REASON.to_string()),
                    game_name: name,
                }
            }
            None => HandoffState::default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_toml_and_tracks_overlapping_streams() {
        let cfg: HandoffConfig = toml::from_str(
            r#"
            default_policy = "auto"
            [apps]
            "480" = "always_keep"
            "discord" = "always_disable"
            "#,
        )
        .unwrap();
        let mut tracker = HandoffTracker::new(cfg);

        // Excluded by SteamAppId override
        let st = tracker.add_or_update(ActiveMicStream {
            node_id: 1,
            pid: Some(100),
            app_name: "Spacewar".into(),
            binary: "spacewar".into(),
            steam_app_id: Some("480".into()),
        });
        assert!(!st.paused);

        // Game A pauses lobby voice
        let st = tracker.add_or_update(ActiveMicStream {
            node_id: 2,
            pid: Some(200),
            app_name: "GameA".into(),
            binary: "game_a".into(),
            steam_app_id: Some("999".into()),
        });
        assert!(st.paused);
        assert_eq!(st.reason.as_deref(), Some(GAME_VOICE_REASON));

        // Game B overlaps; closing Game A keeps voice paused until Game B closes
        tracker.add_or_update(ActiveMicStream {
            node_id: 3,
            pid: Some(300),
            app_name: "GameB".into(),
            binary: "discord".into(),
            steam_app_id: None,
        });
        assert!(tracker.remove(2).paused);
        assert!(!tracker.remove(3).paused);
    }

    #[test]
    fn extracts_steam_app_id_from_environ() {
        let env = b"PATH=/usr/bin\0SteamAppId=123456\0HOME=/home/steamos\0";
        assert_eq!(parse_steam_app_id_from_environ(env).as_deref(), Some("123456"));
        assert_eq!(parse_steam_app_id_from_environ(b"SteamAppId=0\0"), None);
    }
}
