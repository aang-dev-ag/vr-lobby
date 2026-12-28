//! The permission modes of an agent's session, and which of them ask the player.
//!
//! An agent asks for permission because it chooses to, and many have a mode in which they do not.
//! The bridge keeps the session in one that asks. It fails closed: a mode that is not known to
//! ask counts as one that may not.
//!
//! ACP has two ways to say it, and an agent may use both for the same thing: `modes`
//! (`session/set_mode`, `current_mode_update`), and a select among the `configOptions`
//! (`session/set_config_option`, `config_option_update`) whose `category` is `mode`.

use indexmap::IndexMap;
use serde_json::Value;

use crate::text::{clean_line, clip};

pub const MAX_MODE_CHARS: usize = 40;
const MAX_ID_CHARS: usize = 200;
const MAX_MODES: usize = 64;

/// Without case and punctuation: `auto-edit`, `autoEdit` and `auto_edit` are one.
pub fn plain(text: &str) -> String {
    text.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// Modes in which the agent decides, by id or name.
const AUTO: [&str; 21] = [
    "auto",
    "autopilot",
    "autoreview",
    "autoapprove",
    "autorun",
    "autoedit",
    "autoaccept",
    "autoacceptedits",
    "acceptedits",
    "acceptall",
    "approveall",
    "allowall",
    "bypass",
    "bypasspermissions",
    "dontask",
    "neverask",
    "never",
    "yolo",
    "fullaccess",
    "agentfullaccess",
    "dangerfullaccess",
];
const MORE_AUTO: [&str; 2] = ["fullauto", "unrestricted"];
/// Modes that ask, by id, the most useful first. Not here on purpose: `plan`, which changes
/// nothing and so cannot build, and `agent`, `build` and `code`, which say nothing about asking.
const ASKING: [&str; 5] = ["default", "manual", "ask", "alwaysask", "readonly"];
/// Levels of thinking, which pi-acp offers as modes.
const THINKING: [&str; 8] = [
    "off", "none", "minimal", "low", "medium", "high", "xhigh", "max",
];
/// Config options that are a permission mode although their category does not say so.
const MODE_OPTIONS: [&str; 6] = [
    "mode",
    "sessionmode",
    "permissionmode",
    "permissions",
    "approvalmode",
    "approvalpolicy",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mode {
    pub id: String,
    pub name: String,
}

/// One place where the agent keeps a mode.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Selector {
    /// Of the config option; `None`: the session's own `modes`.
    pub config_id: Option<String>,
    pub current: String,
    pub available: Vec<Mode>,
    /// The agent has named the current one since [`SessionModes::awaiting`].
    pub said: bool,
}

/// What the configuration says about an agent's modes.
#[derive(Debug, Clone, Default)]
pub struct ModeRules {
    /// The player's own choice: the only one that will do.
    pub mode: Option<String>,
    /// From the catalog: the mode of this agent that asks.
    pub ask_mode: Option<String>,
    /// Modes that decide by themselves, whatever they are called.
    pub auto_modes: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModeClass {
    Asking,
    Auto,
    Unknown,
}

fn id_of(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| !s.is_empty() && vr_lobby_agent_ui::utf16_len(s) <= MAX_ID_CHARS)
}

fn read_list(list: &Value, key: &str, into: &mut Vec<Mode>) {
    for m in list.as_array().into_iter().flatten() {
        if into.len() >= MAX_MODES {
            return;
        }
        // Options may come in groups.
        if key == "value" && m["options"].is_array() {
            read_list(&m["options"], key, into);
        } else if let Some(id) = id_of(&m[key]) {
            into.push(Mode {
                id: id.into(),
                name: m["name"].as_str().unwrap_or_default().into(),
            });
        }
    }
}

fn is_about_thinking(s: &Selector) -> bool {
    !s.available.is_empty()
        && THINKING.contains(&plain(&s.current).as_str())
        && s.available
            .iter()
            .all(|m| THINKING.contains(&plain(&m.id).as_str()))
}

fn key_of(config_id: Option<&str>) -> String {
    match config_id {
        None => "modes".into(),
        Some(id) => format!("option:{id}"),
    }
}

/// What the agent last said about its modes.
#[derive(Debug, Clone, Default)]
pub struct SessionModes {
    selectors: IndexMap<String, Selector>,
}

impl SessionModes {
    /// Another session is being opened.
    pub fn clear(&mut self) {
        self.selectors.clear();
    }

    /// Those that are about permissions.
    pub fn selectors(&self) -> impl Iterator<Item = &Selector> {
        self.selectors.values().filter(|s| !is_about_thinking(s))
    }

    /// Whether it offered modes that are none.
    pub fn only_thinking(&self) -> bool {
        !self.selectors.is_empty() && self.selectors().next().is_none()
    }

    fn said(&mut self, config_id: Option<String>, current: &str, available: Vec<Mode>) {
        self.selectors.insert(
            key_of(config_id.as_deref()),
            Selector {
                config_id,
                current: current.into(),
                available,
                said: true,
            },
        );
    }

    /// Takes in an answer to `session/new`, `session/load` or `session/set_config_option`, or an
    /// update: whatever of it is about modes. True when there was something.
    pub fn absorb(&mut self, said: &Value) -> bool {
        let mut found = false;
        let modes = &said["modes"];
        if let Some(current) = id_of(&modes["currentModeId"]) {
            found = true;
            let mut available = Vec::new();
            read_list(&modes["availableModes"], "id", &mut available);
            self.said(None, current, available);
        }
        if said["sessionUpdate"] == "current_mode_update"
            && let Some(current) = id_of(&said["currentModeId"])
        {
            found = true;
            match self.selectors.get_mut("modes") {
                Some(known) => {
                    known.current = current.into();
                    known.said = true;
                }
                None => self.said(None, current, Vec::new()),
            }
        }
        if let Some(options) = said["configOptions"].as_array() {
            // Always the full set.
            self.selectors.retain(|_, s| s.config_id.is_none());
            for o in options {
                let (Some(id), Some(current)) = (id_of(&o["id"]), id_of(&o["currentValue"])) else {
                    continue;
                };
                let is_mode = o["category"] == "mode"
                    || (o["category"].is_null() && MODE_OPTIONS.contains(&plain(id).as_str()));
                if !is_mode {
                    continue;
                }
                found = true;
                let mut available = Vec::new();
                read_list(&o["options"], "value", &mut available);
                self.said(Some(id.into()), current, available);
            }
        }
        found
    }

    /// The agent is about to be asked for another mode: what it says from here on is news.
    pub fn awaiting(&mut self, config_id: Option<&str>) {
        if let Some(s) = self.selectors.get_mut(&key_of(config_id)) {
            s.said = false;
        }
    }

    /// It has answered. `session/set_mode` is confirmed by an empty answer, so without word of its
    /// own the agent is taken to be in the mode asked for. The answer to
    /// `session/set_config_option` holds what is set now; without that nothing is confirmed.
    /// Whether the agent has said, one way or the other, which mode it is in.
    pub fn answered(&mut self, config_id: Option<&str>, asked: &str) -> bool {
        match self.selectors.get_mut(&key_of(config_id)) {
            Some(now) if !now.said => {
                if config_id.is_none() {
                    now.current = asked.into();
                }
                config_id.is_none()
            }
            _ => true,
        }
    }
}

fn same(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

fn is_auto_word(word: &str) -> bool {
    let word = plain(word);
    AUTO.contains(&word.as_str()) || MORE_AUTO.contains(&word.as_str())
}

/// What a mode does. Its name can only make it worse: it is the agent's own word.
pub fn classify_mode(mode: &Mode, rules: &ModeRules) -> ModeClass {
    if rules.auto_modes.iter().any(|id| same(id, &mode.id)) || is_auto_word(&mode.id) {
        return ModeClass::Auto;
    }
    if let Some(chosen) = &rules.mode {
        return if same(chosen, &mode.id) {
            ModeClass::Asking
        } else {
            ModeClass::Unknown
        };
    }
    if rules
        .ask_mode
        .as_deref()
        .is_some_and(|ask| same(ask, &mode.id))
    {
        return ModeClass::Asking;
    }
    if is_auto_word(&mode.name) {
        return ModeClass::Auto;
    }
    if ASKING.contains(&plain(&mode.id).as_str()) {
        ModeClass::Asking
    } else {
        ModeClass::Unknown
    }
}

/// Whether a mode given by the player is known to decide by itself.
pub fn is_auto_mode(id: &str, auto_modes: &[String]) -> bool {
    let rules = ModeRules {
        auto_modes: auto_modes.to_vec(),
        ..ModeRules::default()
    };
    classify_mode(
        &Mode {
            id: id.into(),
            name: String::new(),
        },
        &rules,
    ) == ModeClass::Auto
}

pub fn current_mode(s: &Selector) -> Mode {
    s.available
        .iter()
        .find(|m| m.id == s.current)
        .cloned()
        .unwrap_or_else(|| Mode {
            id: s.current.clone(),
            name: String::new(),
        })
}

/// The mode to put a session into so that it asks: the player's, the catalog's, or the best one
/// known.
pub fn asking_mode<'a>(s: &'a Selector, rules: &ModeRules) -> Option<&'a Mode> {
    let asking = || {
        s.available
            .iter()
            .filter(|m| classify_mode(m, rules) == ModeClass::Asking)
    };
    asking()
        .find(|m| {
            rules
                .ask_mode
                .as_deref()
                .is_some_and(|ask| same(ask, &m.id))
        })
        .or_else(|| {
            asking().min_by_key(|m| {
                ASKING
                    .iter()
                    .position(|a| *a == plain(&m.id))
                    .map_or(-1, |i| i as i32)
            })
        })
}

/// For the player: the name the agent gives it, or its id.
pub fn mode_label(s: &Selector) -> String {
    let name = clean_line(&current_mode(s).name, MAX_MODE_CHARS);
    if name.is_empty() {
        clean_line(&s.current, MAX_MODE_CHARS)
    } else {
        name
    }
}

pub fn mode_ids(s: &Selector) -> String {
    let ids: Vec<String> = s
        .available
        .iter()
        .map(|m| clean_line(&m.id, MAX_ID_CHARS))
        .collect();
    clip(&ids.join(", "), 1000)
}

/// Why the agent is not used, and what to do.
pub fn mode_problem(s: &Selector, rules: &ModeRules, why: &str) -> String {
    let is = if classify_mode(&current_mode(s), rules) == ModeClass::Auto {
        "in which it decides about permissions itself"
    } else {
        "which is not known to ask you for permission"
    };
    let mut ids = clip(&mode_ids(s), 80);
    if ids.is_empty() {
        ids = "none named".into();
    }
    format!(
        "The agent is in mode \"{}\", {is}; {}. Set the provider's `mode` to one that asks (it has: {ids}), or `allow_auto_mode = true` to let it decide.",
        clean_line(&s.current, 30),
        clip(why, 90)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn mode(id: &str, name: &str) -> Mode {
        Mode {
            id: id.into(),
            name: name.into(),
        }
    }

    #[test]
    fn fails_closed_on_modes_it_does_not_know() {
        let rules = ModeRules::default();
        for (id, name, class) in [
            ("default", "Default", ModeClass::Asking),
            ("read-only", "", ModeClass::Asking),
            ("build", "Build", ModeClass::Unknown),
            ("acceptEdits", "", ModeClass::Auto),
            ("x", "Full Access", ModeClass::Auto),
        ] {
            assert_eq!(classify_mode(&mode(id, name), &rules), class, "{id}");
        }
        let chosen = ModeRules {
            mode: Some("build".into()),
            ..ModeRules::default()
        };
        assert_eq!(
            classify_mode(&mode("build", ""), &chosen),
            ModeClass::Asking
        );
        assert_eq!(
            classify_mode(&mode("default", ""), &chosen),
            ModeClass::Unknown
        );
    }

    #[test]
    fn takes_in_both_ways_of_saying_a_mode() {
        let mut modes = SessionModes::default();
        assert!(modes.absorb(&json!({
            "modes": { "currentModeId": "agent", "availableModes": [{ "id": "agent" }, { "id": "read-only" }] },
            "configOptions": [{ "id": "mode", "category": "mode", "currentValue": "agent",
                "options": [{ "group": "g", "options": [{ "value": "default" }, { "value": "manual" }] }] }]
        })));
        assert_eq!(modes.selectors().count(), 2);
        let option = modes.selectors().find(|s| s.config_id.is_some()).unwrap();
        assert_eq!(
            asking_mode(option, &ModeRules::default()).unwrap().id,
            "default"
        );
        modes.awaiting(None);
        assert!(modes.answered(None, "read-only"));
        assert_eq!(modes.selectors().next().unwrap().current, "read-only");
        modes.awaiting(Some("mode"));
        assert!(!modes.answered(Some("mode"), "default"));
    }

    #[test]
    fn levels_of_thinking_are_no_permission_modes() {
        let mut modes = SessionModes::default();
        modes.absorb(&json!({ "modes": { "currentModeId": "medium", "availableModes": [{ "id": "low" }, { "id": "high" }] } }));
        assert!(modes.only_thinking());
    }
}
