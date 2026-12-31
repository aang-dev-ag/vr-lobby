//! Speech over a minimal bridge of this app's own (protocol/minimal-bridge-v1.md): a recording is written down, typed
//! into whatever is in front or said to an agent the bridge runs, and the agent's answer is spoken.

mod acp;
mod bridge;
mod client;
mod typing;

pub use bridge::{wav, Bridge};
pub use client::Client;
pub use typing::{press_enter, type_text};
