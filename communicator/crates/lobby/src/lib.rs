//! A voice-only peer of the VR lobby. It speaks the peer protocol of `protocol/README.md` as far as a voice client
//! needs it: the invite link, one audio track, the `avatar` and `control` channels. Shared screens, the world and
//! the games are not taken: their media is answered `inactive`, so no video is ever sent here.
//!
//! The peer protocol's version is [`PEER_PROTOCOL_VERSION`]. What this client sends is the same in version 1 and 2,
//! and of what a friend sends it ignores whatever it does not know, so both versions work.

mod control;
mod manager;
mod net;
mod peer;
pub mod pose;
mod signal;

pub use manager::spawn;
pub use vr_lobby_net::{parse_invite, read_stored_lobby};
pub use vr_lobby_proto::{IceServer, LobbyLayout};

use std::path::PathBuf;

use tokio::sync::mpsc;

/// The version of the peer protocol this client states in `hello` (`web/src/protocol/packets.ts`).
pub const PEER_PROTOCOL_VERSION: u8 = 2;

#[derive(Clone, Debug)]
pub struct LobbyConfig {
    /// The name the friend sees.
    pub name: String,
    /// The friend's invite (a `tc...` address). `None` opens a lobby of our own.
    pub invite: Option<String>,
    /// Where the key of our own lobby is kept, so its link stays the same.
    pub store_path: PathBuf,
    /// TURN credentials to hand a browser that joins our lobby (`turn.toml`).
    pub turn_config: Option<PathBuf>,
    /// Only loopback candidates and no STUN, for tests.
    pub loopback_only: bool,
}

#[derive(Debug)]
pub enum LobbyCommand {
    /// One 20 ms Opus frame of the microphone.
    Voice(Vec<u8>),
    /// Where the player's head and hands are, and whether they are speaking. Sent as it comes.
    Pose(pose::LocalPose),
    Mute(bool),
    Shutdown,
}

#[derive(Clone, Debug, PartialEq)]
pub enum LinkState {
    /// Opening our lobby, or dialling the friend's.
    Reaching,
    /// Our lobby is open and nobody is in it, or the friend's does not answer yet.
    Waiting,
    /// The friend's page is there and the direct link is being set up.
    Connecting,
    Connected,
}

#[derive(Debug)]
pub enum LobbyEvent {
    State(LinkState),
    /// Our own lobby's link, once it is known.
    Invite(String),
    /// The friend's name, as they entered it.
    FriendName(String),
    FriendMuted(bool),
    FriendPose(pose::FriendPose),
    Layout(LobbyLayout),
    /// One Opus packet of the friend's voice.
    Voice(Vec<u8>),
    Status(String),
}

pub struct LobbyHandle {
    pub commands: mpsc::UnboundedSender<LobbyCommand>,
    pub events: mpsc::UnboundedReceiver<LobbyEvent>,
}
