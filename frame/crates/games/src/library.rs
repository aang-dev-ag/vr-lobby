//! Game shelf rule book: exact Rust port of `web/src/games/library.ts`.
//!
//! No rendering, no networking, and no filesystem I/O live here so the native Steam Frame client
//! and the web client reach the exact same conclusions from the same two libraries.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
pub use vr_lobby_proto::{
    CartridgeState, GameEntry, WireHandSide, GAME_LIBRARY_MAX_GAMES, GAME_NAME_MAX_LENGTH,
};

pub type CartState = CartridgeState;
pub type Hand = WireHandSide;
/// The player's saved answer per AppID: `true` = on the shelf, `false` = kept off it.
pub type ShelfChoices = BTreeMap<u32, bool>;

pub const MAX_LIBRARY_GAMES: usize = GAME_LIBRARY_MAX_GAMES;
pub const MAX_GAME_NAME_LENGTH: usize = GAME_NAME_MAX_LENGTH;
pub const MAX_APP_ID: u32 = u32::MAX;
/// IDs from here up are programs the player added by hand; Steam's own AppIDs are far below.
/// The helper derives the ID from the program's name, so the same program has the same ID on
/// both PCs.
pub const FIRST_PROGRAM_ID: u32 = 0x8000_0000;
/// Cartridges that fit on one player's rack at a time; more are on further pages (`desk.rs`).
pub const RACK_PAGE_SIZE: usize = 36;
pub const LAUNCH_COUNTDOWN_MS: u64 = 3_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShelfEntry {
    pub app_id: u32,
    pub name: String,
    /// The other player has this game too, so the console starts it for both.
    pub shared: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct CartRef {
    /// `peer_id` of the player whose library the cartridge comes from.
    pub owner: u8,
    pub app_id: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConsoleCart {
    pub owner: u8,
    pub app_id: u32,
    pub name: String,
}

impl ConsoleCart {
    pub fn as_ref(&self) -> CartRef {
        CartRef {
            owner: self.owner,
            app_id: self.app_id,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Ownership {
    Both,
    OnlyLocal,
    OnlyRemote,
    /// We have it; the friend's games have not been loaded yet.
    FriendUnknown,
    /// The friend has it; our games have not been loaded yet.
    SelfUnknown,
    None,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TvTone {
    Idle,
    Info,
    Warn,
    Go,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TvState {
    /// Cover to show next to the text, if any.
    pub app_id: Option<u32>,
    pub headline: String,
    pub detail: String,
    pub tone: TvTone,
}

impl Default for TvState {
    fn default() -> Self {
        Self {
            app_id: None,
            headline: String::new(),
            detail: String::new(),
            tone: TvTone::Idle,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CartFocus {
    pub app_id: u32,
    pub name: String,
    pub owner: u8,
    pub held: bool,
}

pub struct TvInput<'a> {
    pub now_ms: u64,
    pub flow: &'a ConsoleFlow,
    pub local: Option<&'a [GameEntry]>,
    pub remote: Option<&'a [GameEntry]>,
    pub friend_name: &'a str,
    pub friend_connected: bool,
    /// This PC's helper/daemon can start games right now.
    pub can_launch_here: bool,
    /// Why the last local launch did not go out, if it did not.
    pub launch_problem: Option<&'a str>,
    /// Cartridge the local player is aiming at or holding.
    pub focus: Option<CartFocus>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ShelfSplit {
    pub approved: Vec<GameEntry>,
    pub undecided: Vec<GameEntry>,
    pub declined: Vec<GameEntry>,
}

#[inline]
pub fn is_valid_app_id(value: u64) -> bool {
    value > 0 && value <= MAX_APP_ID as u64
}

#[inline]
pub fn is_program_id(app_id: u32) -> bool {
    app_id >= FIRST_PROGRAM_ID
}

fn value_as_app_id(value: &Value) -> Option<u32> {
    let n = value.as_u64()?;
    if is_valid_app_id(n) {
        Some(n as u32)
    } else {
        None
    }
}

/// Truncates a trimmed game name to at most `MAX_GAME_NAME_LENGTH` Unicode scalar values.
pub(crate) fn clamp_game_name(raw: &str) -> String {
    raw.trim().chars().take(MAX_GAME_NAME_LENGTH).collect()
}

/// Cleans a game list from the helper (`{ id, name }`) or from a peer (`{ app_id, name }`):
/// drops malformed and duplicate entries, trims names, and caps the count.
pub fn sanitize_games(raw: &Value) -> Vec<GameEntry> {
    let Some(items) = raw.as_array() else {
        return Vec::new();
    };
    let mut seen = BTreeSet::new();
    let mut games = Vec::new();
    for item in items {
        let Some(rec) = item.as_object() else {
            continue;
        };
        let app_id_val = rec
            .get("app_id")
            .or_else(|| rec.get("appId"))
            .or_else(|| rec.get("id"));
        let Some(app_id) = app_id_val.and_then(value_as_app_id) else {
            continue;
        };
        if !seen.insert(app_id) {
            continue;
        }
        let name = rec.get("name").and_then(Value::as_str).map(clamp_game_name).unwrap_or_default();
        games.push(GameEntry {
            app_id,
            name: if name.is_empty() {
                format!("App {app_id}")
            } else {
                name
            },
        });
        if games.len() >= MAX_LIBRARY_GAMES {
            break;
        }
    }
    games
}

pub fn cart_key(owner: u8, app_id: u32) -> String {
    format!("{owner}:{app_id}")
}

/// Answers saved when the friend only ever saw games both players had. A "no" still stands, but
/// a "yes" was given on that promise, so those games are put to the player once more.
pub fn carry_over_choices(old: &ShelfChoices) -> ShelfChoices {
    old.iter().filter(|(_, &on)| !on).map(|(&id, &on)| (id, on)).collect()
}

/// Parses saved choices JSON (`{"620":1,"546560":0}`). Invalid JSON or junk entries are ignored,
/// leaving those games undecided (fail-closed).
pub fn parse_choices(json: &str) -> ShelfChoices {
    let mut choices = ShelfChoices::new();
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(json) else {
        return choices;
    };
    for (key, value) in map {
        let Ok(app_id) = key.parse::<u64>() else {
            continue;
        };
        if !is_valid_app_id(app_id) {
            continue;
        }
        match value.as_u64() {
            Some(1) => {
                choices.insert(app_id as u32, true);
            }
            Some(0) => {
                choices.insert(app_id as u32, false);
            }
            _ => {}
        }
    }
    choices
}

pub fn serialize_choices(choices: &ShelfChoices) -> String {
    let mut out = Map::with_capacity(choices.len());
    for (&app_id, &on) in choices {
        out.insert(app_id.to_string(), Value::from(if on { 1u8 } else { 0u8 }));
    }
    Value::Object(out).to_string()
}

/// Splits the candidate list by the player's saved choices. Only `approved` games ever leave this
/// device. A game with no saved choice (first use, or newly installed) is `undecided` and held
/// back until the player answers for it.
pub fn split_by_choice(candidates: &[GameEntry], choices: &ShelfChoices) -> ShelfSplit {
    let mut split = ShelfSplit::default();
    for game in candidates {
        match choices.get(&game.app_id) {
            None => split.undecided.push(game.clone()),
            Some(true) => split.approved.push(game.clone()),
            Some(false) => split.declined.push(game.clone()),
        }
    }
    split
}

/// Order of a player's cartridges on their rack: games both players have first, then the rest,
/// each alphabetical (case-insensitive, tie-broken by `app_id`). Both clients run this on the
/// same two libraries, so a cartridge gets the same slot on both sides.
pub fn layout_shelf(own: &[GameEntry], other: Option<&[GameEntry]>) -> Vec<ShelfEntry> {
    let other_ids: BTreeSet<u32> = other
        .into_iter()
        .flatten()
        .map(|g| g.app_id)
        .collect();
    let mut entries: Vec<ShelfEntry> = own
        .iter()
        .map(|g| ShelfEntry {
            app_id: g.app_id,
            name: g.name.clone(),
            shared: other_ids.contains(&g.app_id),
        })
        .collect();
    entries.sort_by(|a, b| {
        b.shared
            .cmp(&a.shared)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.app_id.cmp(&b.app_id))
    });
    entries
}

/// Determines who owns `app_id`. `None` means that player's library has not been loaded yet.
pub fn ownership(
    app_id: u32,
    local: Option<&[GameEntry]>,
    remote: Option<&[GameEntry]>,
) -> Ownership {
    let mine = local.is_some_and(|list| list.iter().any(|g| g.app_id == app_id));
    let theirs = remote.is_some_and(|list| list.iter().any(|g| g.app_id == app_id));
    match (mine, theirs) {
        (true, true) => Ownership::Both,
        (true, false) => {
            if remote.is_none() {
                Ownership::FriendUnknown
            } else {
                Ownership::OnlyLocal
            }
        }
        (false, true) => {
            if local.is_none() {
                Ownership::SelfUnknown
            } else {
                Ownership::OnlyRemote
            }
        }
        (false, false) => Ownership::None,
    }
}

/// What the console is doing with the cartridge in its slot. Each client runs its own copy and
/// starts its own copy of the game; cartridge messages keep the two in step.
///
/// A game both players have starts on both PCs, whoever pushed it in. One that only one player
/// has starts on that player's PC, and only if they pushed it in themselves: a friend cannot
/// start something on your PC that they do not have.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ConsoleFlow {
    pub cart: Option<ConsoleCart>,
    /// The cartridge was just pushed in and has not been launched (or refused) yet.
    pub armed: bool,
    /// The local player pushed it in.
    pub by_local: bool,
    pub countdown_end_ms: Option<u64>,
    /// Started on this PC.
    pub launched: bool,
    /// Started on this PC only.
    pub launched_alone: bool,
}

impl ConsoleFlow {
    pub fn new() -> Self {
        Self::default()
    }

    /// `launch` is true when a player just pushed the cartridge in. It is false when a peer only
    /// reports what is already in the console (after a reconnect): that must not start the game
    /// again. Taking a cartridge out always ejects it first, so a second report of the cartridge
    /// already counting down or launched is never a new insertion.
    pub fn insert(&mut self, cart: ConsoleCart, launch: bool, by_local: bool) {
        let same = self
            .cart
            .as_ref()
            .is_some_and(|c| c.owner == cart.owner && c.app_id == cart.app_id);
        if same && (!launch || self.armed || self.launched) {
            return;
        }
        self.eject();
        self.cart = Some(cart);
        self.armed = launch;
        self.by_local = by_local;
    }

    pub fn eject(&mut self) {
        self.cart = None;
        self.armed = false;
        self.by_local = false;
        self.countdown_end_ms = None;
        self.launched = false;
        self.launched_alone = false;
    }

    /// Whether the cartridge in the console starts on this PC.
    pub fn starts_here(&self, own: Ownership) -> bool {
        own == Ownership::Both
            || (self.by_local && matches!(own, Ownership::OnlyLocal | Ownership::FriendUnknown))
    }

    /// Call every frame. Returns the AppID to launch, exactly once per insertion.
    pub fn step(&mut self, now_ms: u64, own: Ownership) -> Option<u32> {
        let app_id = self.cart.as_ref()?.app_id;
        if !self.armed {
            return None;
        }
        // A library that is still loading may yet decide it, but only until the countdown ends:
        // nothing starts later by surprise.
        let undecided = matches!(own, Ownership::SelfUnknown | Ownership::FriendUnknown);
        if !self.starts_here(own) && !undecided {
            self.armed = false;
            self.countdown_end_ms = None;
            return None;
        }
        let end_ms = match self.countdown_end_ms {
            Some(end) => end,
            None => {
                self.countdown_end_ms = Some(now_ms.saturating_add(LAUNCH_COUNTDOWN_MS));
                return None;
            }
        };
        if now_ms < end_ms {
            return None;
        }
        self.armed = false;
        self.countdown_end_ms = None;
        if !self.starts_here(own) {
            return None;
        }
        self.launched = true;
        self.launched_alone = own != Ownership::Both;
        Some(app_id)
    }

    pub fn seconds_left(&self, now_ms: u64) -> Option<u32> {
        let end_ms = self.countdown_end_ms?;
        let remaining_ms = end_ms.saturating_sub(now_ms);
        let secs = remaining_ms.saturating_add(999) / 1000;
        Some(secs.max(1) as u32)
    }
}

fn ownership_line(own: Ownership, friend_name: &str) -> String {
    match own {
        Ownership::Both => "You both have this".to_string(),
        Ownership::OnlyLocal => format!("Only you have this, {friend_name} does not"),
        Ownership::OnlyRemote => format!("Only {friend_name} has this"),
        Ownership::FriendUnknown => format!("{friend_name}'s games are not loaded"),
        Ownership::SelfUnknown => "Your games are not loaded".to_string(),
        Ownership::None => "Nobody here has this any more".to_string(),
    }
}

fn not_starting_line(own: Ownership, by_local: bool, friend_name: &str) -> String {
    match own {
        Ownership::OnlyRemote => {
            if by_local {
                format!("Only {friend_name} has this, so {friend_name} has to put it in the console.")
            } else {
                format!("Only {friend_name} has this. It starts on their PC only.")
            }
        }
        Ownership::OnlyLocal | Ownership::FriendUnknown => {
            "To start this on your PC, pull it out and put it in the console yourself.".to_string()
        }
        _ => format!("Not launching: {}.", ownership_line(own, friend_name)),
    }
}

/// Text and tone for the TV on the desk.
pub fn describe_tv(input: &TvInput<'_>) -> TvState {
    let flow = input.flow;
    let friend_name = input.friend_name;
    if let Some(cart) = flow.cart.as_ref() {
        let own = ownership(cart.app_id, input.local, input.remote);
        if flow.launched {
            let detail = match input.launch_problem {
                Some(problem) => problem.to_string(),
                None => format!(
                    "{} Pull the cartridge out to pick another.",
                    if flow.launched_alone {
                        "Started on your PC."
                    } else {
                        "Launched for both of you."
                    }
                ),
            };
            return TvState {
                app_id: Some(cart.app_id),
                headline: cart.name.clone(),
                detail,
                tone: if input.launch_problem.is_some() {
                    TvTone::Warn
                } else {
                    TvTone::Go
                },
            };
        }
        if flow.starts_here(own) && flow.armed {
            let where_str = if own == Ownership::Both {
                "for both of you"
            } else {
                "on your PC only"
            };
            let prefix = match flow.seconds_left(input.now_ms) {
                None => "Launching…".to_string(),
                Some(secs) => format!("Launching {where_str} in {secs}…"),
            };
            let suffix = if input.can_launch_here {
                ""
            } else {
                " (the helper is not running on this PC)"
            };
            return TvState {
                app_id: Some(cart.app_id),
                headline: cart.name.clone(),
                detail: format!("{prefix}{suffix}"),
                tone: TvTone::Go,
            };
        }
        if own == Ownership::Both {
            return TvState {
                app_id: Some(cart.app_id),
                headline: cart.name.clone(),
                detail: "In the console. Pull it out and push it back in to launch.".to_string(),
                tone: TvTone::Info,
            };
        }
        return TvState {
            app_id: Some(cart.app_id),
            headline: cart.name.clone(),
            detail: not_starting_line(own, flow.by_local, friend_name),
            tone: TvTone::Warn,
        };
    }

    if let Some(focus) = input.focus.as_ref() {
        let own = ownership(focus.app_id, input.local, input.remote);
        let playable = matches!(
            own,
            Ownership::Both | Ownership::OnlyLocal | Ownership::FriendUnknown
        );
        let detail = if playable {
            format!(
                "{}. {} to start it {}.",
                ownership_line(own, friend_name),
                if focus.held {
                    "Drop it on the console"
                } else {
                    "Grab it and drop it on the console"
                },
                if own == Ownership::Both {
                    "for both of you"
                } else {
                    "on your PC"
                }
            )
        } else {
            format!("{}.", ownership_line(own, friend_name))
        };
        return TvState {
            app_id: Some(focus.app_id),
            headline: focus.name.clone(),
            detail,
            tone: if playable { TvTone::Info } else { TvTone::Idle },
        };
    }

    match (input.local, input.remote) {
        (None, None) => TvState {
            app_id: None,
            headline: "Game shelf".to_string(),
            detail: "Turn the back of your hand towards your face and press \"Load my games\" (or \"Game Shelf\" on the page) to put your VR games on the desk as cartridges.".to_string(),
            tone: TvTone::Idle,
        },
        (None, Some(_)) => TvState {
            app_id: None,
            headline: "Game shelf".to_string(),
            detail: format!("{friend_name}'s games are on the desk. Press \"Game Shelf\" on the page to add yours."),
            tone: TvTone::Idle,
        },
        (Some(local), remote) if local.is_empty() && remote.is_none_or(<[GameEntry]>::is_empty) => {
            TvState {
                app_id: None,
                headline: "Game shelf".to_string(),
                detail: "No games on the desk yet. Choose yours on the page.".to_string(),
                tone: TvTone::Idle,
            }
        }
        (Some(local), remote) => {
            let detail = match remote {
                None => {
                    if input.friend_connected {
                        format!(
                            "Drop one on the console to start it on your PC. {friend_name}'s games appear once they turn on their game shelf."
                        )
                    } else {
                        "Drop one on the console to start it on your PC.".to_string()
                    }
                }
                Some(remote_list) => {
                    let shared_count = local
                        .iter()
                        .filter(|g| remote_list.iter().any(|r| r.app_id == g.app_id))
                        .count();
                    if shared_count > 0 {
                        format!(
                            "You both have {shared_count} (marked green): dropping one on the console starts it for both of you. Others start only for their owner."
                        )
                    } else {
                        "You have no games in common, so each one starts only on its owner's PC."
                            .to_string()
                    }
                }
            };
            TvState {
                app_id: None,
                headline: "Insert a cartridge".to_string(),
                detail,
                tone: TvTone::Idle,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use vr_lobby_proto::{parse_control_message, ParsedControl};

    fn portal() -> GameEntry {
        GameEntry {
            app_id: 620,
            name: "Portal 2".to_string(),
        }
    }
    fn alyx() -> GameEntry {
        GameEntry {
            app_id: 546560,
            name: "Half-Life: Alyx".to_string(),
        }
    }
    fn beat() -> GameEntry {
        GameEntry {
            app_id: 620980,
            name: "Beat Saber".to_string(),
        }
    }

    #[test]
    fn sanitize_games_accepts_helper_and_wire_shapes_and_drops_junk() {
        let raw = json!([
            { "id": 620, "name": " Portal 2 " },
            { "app_id": 546560, "name": "Half-Life: Alyx" },
            { "id": 620, "name": "again" },
            { "id": -1, "name": "bad" },
            { "id": 1.5, "name": "bad" },
            { "id": "440", "name": "string id" },
            null,
            { "id": 7, "name": "" },
            { "appId": 0, "name": "zero" }
        ]);
        assert_eq!(
            sanitize_games(&raw),
            vec![
                portal(),
                alyx(),
                GameEntry {
                    app_id: 7,
                    name: "App 7".to_string()
                }
            ]
        );
        assert_eq!(sanitize_games(&json!("nope")), Vec::<GameEntry>::new());
    }

    #[test]
    fn sanitize_games_caps_library_size_and_name_length() {
        let long_name = "x".repeat(400);
        let many: Vec<Value> = (1..=500)
            .map(|i| json!({ "id": i, "name": long_name }))
            .collect();
        let out = sanitize_games(&Value::Array(many));
        assert_eq!(out.len(), MAX_LIBRARY_GAMES);
        assert_eq!(out[0].name.len(), MAX_GAME_NAME_LENGTH);
        assert!(is_valid_app_id(1));
        assert!(!is_valid_app_id(0));
        assert!(!is_valid_app_id(u32::MAX as u64 + 1));
        assert!(!is_program_id(FIRST_PROGRAM_ID - 1));
        assert!(is_program_id(FIRST_PROGRAM_ID));
    }

    #[test]
    fn layout_shelf_shared_first_and_consistent_order() {
        let aircar = GameEntry {
            app_id: 9,
            name: "Aircar".to_string(),
        };
        let zed = GameEntry {
            app_id: 1,
            name: "Zed".to_string(),
        };
        let mine = vec![portal(), beat(), alyx(), aircar];
        let theirs = vec![alyx(), zed, beat()];
        let shelf = layout_shelf(&mine, Some(&theirs));
        let laid: Vec<(&str, bool)> = shelf
            .iter()
            .map(|g| (g.name.as_str(), g.shared))
            .collect();
        assert_eq!(
            laid,
            vec![
                ("Beat Saber", true),
                ("Half-Life: Alyx", true),
                ("Aircar", false),
                ("Portal 2", false),
            ]
        );
        let mut rev = mine.clone();
        rev.reverse();
        assert_eq!(layout_shelf(&rev, Some(&theirs)), layout_shelf(&mine, Some(&theirs)));
        let their_names: Vec<String> = layout_shelf(&theirs, Some(&mine))
            .into_iter()
            .map(|g| g.name)
            .collect();
        assert_eq!(their_names, vec!["Beat Saber", "Half-Life: Alyx", "Zed"]);
    }

    #[test]
    fn layout_shelf_works_without_other_and_keeps_all() {
        let out: Vec<(String, bool)> = layout_shelf(&[portal(), beat()], None)
            .into_iter()
            .map(|g| (g.name, g.shared))
            .collect();
        assert_eq!(
            out,
            vec![
                ("Beat Saber".to_string(), false),
                ("Portal 2".to_string(), false)
            ]
        );
        let many: Vec<GameEntry> = (1..=120)
            .map(|i| GameEntry {
                app_id: i,
                name: format!("Game {i}"),
            })
            .collect();
        assert_eq!(layout_shelf(&many, None).len(), 120);
    }

    #[test]
    fn shelf_choices_split_carry_over_and_roundtrip() {
        let choices = parse_choices(r#"{"620":1,"546560":0}"#);
        let split = split_by_choice(&[portal(), alyx(), beat()], &choices);
        assert_eq!(split.approved, vec![portal()]);
        assert_eq!(split.declined, vec![alyx()]);
        assert_eq!(split.undecided, vec![beat()]);
        assert!(split_by_choice(&[portal()], &parse_choices("")).approved.is_empty());

        let carried = carry_over_choices(&choices);
        let split2 = split_by_choice(&[portal(), alyx()], &carried);
        assert_eq!(split2.approved, Vec::<GameEntry>::new());
        assert_eq!(split2.undecided, vec![portal()]);
        assert_eq!(split2.declined, vec![alyx()]);

        let junk = parse_choices(r#"{"620":1,"546560":0,"x":1,"-4":1,"0":1,"7":"yes"}"#);
        assert_eq!(junk, choices);
        assert_eq!(parse_choices(&serialize_choices(&junk)), junk);
        assert!(parse_choices("[1,2]").is_empty());
        assert!(parse_choices("not json").is_empty());
    }

    #[test]
    fn ownership_covers_all_cases() {
        assert_eq!(ownership(620, Some(&[portal()]), Some(&[portal()])), Ownership::Both);
        assert_eq!(ownership(620, Some(&[portal()]), Some(&[alyx()])), Ownership::OnlyLocal);
        assert_eq!(ownership(620, Some(&[alyx()]), Some(&[portal()])), Ownership::OnlyRemote);
        assert_eq!(ownership(620, Some(&[portal()]), None), Ownership::FriendUnknown);
        assert_eq!(ownership(620, None, Some(&[portal()])), Ownership::SelfUnknown);
        assert_eq!(ownership(620, Some(&[alyx()]), None), Ownership::None);
    }

    #[test]
    fn console_flow_launches_once_and_enforces_ownership() {
        let cart = ConsoleCart {
            owner: 0,
            app_id: 620,
            name: "Portal 2".to_string(),
        };

        let mut flow = ConsoleFlow::new();
        flow.insert(cart.clone(), true, true);
        assert_eq!(flow.step(1000, Ownership::Both), None);
        assert_eq!(flow.seconds_left(1000), Some(3));
        assert_eq!(flow.step(1000 + LAUNCH_COUNTDOWN_MS - 1, Ownership::Both), None);
        assert_eq!(flow.step(1000 + LAUNCH_COUNTDOWN_MS, Ownership::Both), Some(620));
        assert!(flow.launched);
        assert!(!flow.launched_alone);
        assert_eq!(flow.step(99_999, Ownership::Both), None);

        for own in [Ownership::OnlyLocal, Ownership::FriendUnknown] {
            let mut solo = ConsoleFlow::new();
            solo.insert(cart.clone(), true, true);
            assert_eq!(solo.step(0, own), None);
            assert_eq!(solo.step(LAUNCH_COUNTDOWN_MS, own), Some(620));
            assert!(solo.launched_alone);
        }

        // Never lets a friend start something here they don't have.
        let mut refused = ConsoleFlow::new();
        refused.insert(cart.clone(), true, false);
        assert_eq!(refused.step(0, Ownership::OnlyLocal), None);
        assert!(!refused.armed);
        assert_eq!(refused.step(10_000, Ownership::Both), None);
        assert!(!refused.launched);

        refused.eject();
        refused.insert(cart.clone(), true, false);
        assert_eq!(refused.step(0, Ownership::FriendUnknown), None);
        assert_eq!(refused.step(LAUNCH_COUNTDOWN_MS, Ownership::FriendUnknown), None);
        assert_eq!(refused.step(99_999, Ownership::Both), None);
        assert!(!refused.launched);

        // Starts nothing here for a game only the friend has.
        for by_local in [true, false] {
            let mut remote_only = ConsoleFlow::new();
            remote_only.insert(cart.clone(), true, by_local);
            assert_eq!(remote_only.step(0, Ownership::OnlyRemote), None);
            assert_eq!(remote_only.step(99_999, Ownership::OnlyRemote), None);
        }

        // Launches for both when friend's library arrives during countdown.
        let mut arriving = ConsoleFlow::new();
        arriving.insert(cart.clone(), true, false);
        assert_eq!(arriving.step(0, Ownership::FriendUnknown), None);
        assert!(arriving.armed);
        assert_eq!(arriving.step(LAUNCH_COUNTDOWN_MS, Ownership::Both), Some(620));
        assert!(!arriving.launched_alone);

        // Not restarted or taken over by friend's report of same cartridge.
        let mut keep = ConsoleFlow::new();
        keep.insert(cart.clone(), true, true);
        keep.step(0, Ownership::OnlyLocal);
        keep.insert(cart.clone(), true, false);
        assert_eq!(keep.step(LAUNCH_COUNTDOWN_MS, Ownership::OnlyLocal), Some(620));
        keep.insert(cart.clone(), true, false);
        assert_eq!(keep.step(99_999, Ownership::Both), None);

        // Cancels on eject during countdown.
        let mut cancel = ConsoleFlow::new();
        cancel.insert(cart.clone(), true, true);
        cancel.step(0, Ownership::Both);
        cancel.eject();
        assert_eq!(cancel.step(LAUNCH_COUNTDOWN_MS + 1, Ownership::Both), None);
        assert!(cancel.cart.is_none());

        // Re-sync does not launch or disturb an active launch.
        let mut resync = ConsoleFlow::new();
        resync.insert(cart.clone(), false, false);
        assert_eq!(resync.step(0, Ownership::Both), None);
        assert_eq!(resync.step(60_000, Ownership::Both), None);
        resync.insert(cart.clone(), true, true);
        resync.step(100, Ownership::Both);
        resync.insert(cart, false, false);
        assert_eq!(resync.step(100 + LAUNCH_COUNTDOWN_MS, Ownership::Both), Some(620));
        assert!(resync.launched);
    }

    #[test]
    fn describe_tv_messages() {
        let local = [portal(), alyx()];
        let remote = [portal()];
        let own_alyx = ownership(alyx().app_id, Some(&local), Some(&remote));

        let mut mine = ConsoleFlow::new();
        mine.insert(
            ConsoleCart {
                owner: 0,
                app_id: alyx().app_id,
                name: alyx().name,
            },
            true,
            true,
        );
        mine.step(0, own_alyx);
        let tv = describe_tv(&TvInput {
            now_ms: 0,
            flow: &mine,
            local: Some(&local),
            remote: Some(&remote),
            friend_name: "Sam",
            friend_connected: true,
            can_launch_here: true,
            launch_problem: None,
            focus: None,
        });
        assert!(tv.detail.contains("on your PC only in 3"));
        mine.step(LAUNCH_COUNTDOWN_MS, own_alyx);
        let tv_done = describe_tv(&TvInput {
            now_ms: LAUNCH_COUNTDOWN_MS,
            flow: &mine,
            local: Some(&local),
            remote: Some(&remote),
            friend_name: "Sam",
            friend_connected: true,
            can_launch_here: true,
            launch_problem: None,
            focus: None,
        });
        assert!(tv_done.detail.contains("Started on your PC"));

        let mut by_friend = ConsoleFlow::new();
        by_friend.insert(
            ConsoleCart {
                owner: 0,
                app_id: alyx().app_id,
                name: alyx().name,
            },
            true,
            false,
        );
        by_friend.step(0, own_alyx);
        let tv_warn = describe_tv(&TvInput {
            now_ms: 0,
            flow: &by_friend,
            local: Some(&local),
            remote: Some(&remote),
            friend_name: "Sam",
            friend_connected: true,
            can_launch_here: true,
            launch_problem: None,
            focus: None,
        });
        assert_eq!(tv_warn.tone, TvTone::Warn);
        assert!(tv_warn.detail.contains("put it in the console yourself"));

        let mut theirs = ConsoleFlow::new();
        theirs.insert(
            ConsoleCart {
                owner: 1,
                app_id: beat().app_id,
                name: beat().name,
            },
            true,
            true,
        );
        theirs.step(0, Ownership::OnlyRemote);
        let remote_beat = [beat()];
        let tv_theirs = describe_tv(&TvInput {
            now_ms: 0,
            flow: &theirs,
            local: Some(&local),
            remote: Some(&remote_beat),
            friend_name: "Sam",
            friend_connected: true,
            can_launch_here: true,
            launch_problem: None,
            focus: None,
        });
        assert!(tv_theirs.detail.contains("Sam has to put it in the console"));

        let mut shared = ConsoleFlow::new();
        shared.insert(
            ConsoleCart {
                owner: 1,
                app_id: 620,
                name: "Portal 2".to_string(),
            },
            true,
            true,
        );
        shared.step(0, Ownership::Both);
        let tv_count = describe_tv(&TvInput {
            now_ms: 500,
            flow: &shared,
            local: Some(&local),
            remote: Some(&remote),
            friend_name: "Sam",
            friend_connected: true,
            can_launch_here: true,
            launch_problem: None,
            focus: None,
        });
        assert!(tv_count.detail.contains("in 3"));
        shared.step(LAUNCH_COUNTDOWN_MS, Ownership::Both);
        let tv_launched = describe_tv(&TvInput {
            now_ms: LAUNCH_COUNTDOWN_MS,
            flow: &shared,
            local: Some(&local),
            remote: Some(&remote),
            friend_name: "Sam",
            friend_connected: true,
            can_launch_here: true,
            launch_problem: None,
            focus: None,
        });
        assert!(tv_launched.detail.contains("Launched for both of you"));
        let tv_err = describe_tv(&TvInput {
            now_ms: LAUNCH_COUNTDOWN_MS,
            flow: &shared,
            local: Some(&local),
            remote: Some(&remote),
            friend_name: "Sam",
            friend_connected: true,
            can_launch_here: true,
            launch_problem: Some("nope"),
            focus: None,
        });
        assert_eq!(tv_err.tone, TvTone::Warn);
        assert_eq!(tv_err.detail, "nope");

        let idle = ConsoleFlow::new();
        assert!(describe_tv(&TvInput {
            now_ms: 0,
            flow: &idle,
            local: None,
            remote: None,
            friend_name: "Sam",
            friend_connected: true,
            can_launch_here: true,
            launch_problem: None,
            focus: None,
        })
        .detail
        .contains("Game Shelf"));
        assert!(describe_tv(&TvInput {
            now_ms: 0,
            flow: &idle,
            local: Some(&local),
            remote: Some(&remote),
            friend_name: "Sam",
            friend_connected: true,
            can_launch_here: true,
            launch_problem: None,
            focus: None,
        })
        .detail
        .contains("You both have 1"));
        assert!(describe_tv(&TvInput {
            now_ms: 0,
            flow: &idle,
            local: Some(&local),
            remote: Some(&remote_beat),
            friend_name: "Sam",
            friend_connected: true,
            can_launch_here: true,
            launch_problem: None,
            focus: None,
        })
        .detail
        .contains("no games in common"));
        assert!(describe_tv(&TvInput {
            now_ms: 0,
            flow: &idle,
            local: Some(&local),
            remote: Some(&remote),
            friend_name: "Sam",
            friend_connected: true,
            can_launch_here: true,
            launch_problem: None,
            focus: Some(CartFocus {
                app_id: 620,
                name: "Portal 2".to_string(),
                owner: 0,
                held: true,
            }),
        })
        .detail
        .contains("Drop it on the console"));
    }

    #[test]
    fn wire_control_messages_roundtrip() {
        let lib = r#"{"type":"game_library","peer_id":0,"games":[{"app_id":620,"name":"Portal 2"}]}"#;
        assert!(matches!(parse_control_message(lib).unwrap(), ParsedControl::Message(_)));
        let art = r#"{"type":"game_art","app_id":620,"jpeg_b64":"AAECAw=="}"#;
        assert!(matches!(parse_control_message(art).unwrap(), ParsedControl::Message(_)));
        let cart = r#"{"type":"cartridge","peer_id":1,"owner_peer_id":0,"app_id":620,"state":"console","launch":true}"#;
        assert!(matches!(parse_control_message(cart).unwrap(), ParsedControl::Message(_)));
    }
}
