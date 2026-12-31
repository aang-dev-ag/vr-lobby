//! Dictation: a recording goes to a speech server through a minimal bridge (protocol/minimal-bridge-v1.md), and the
//! words come back to be typed into whatever is in front.

mod bridge;
mod typing;

pub use bridge::{transcribe, wav, Bridge};
pub use typing::{press_enter, type_text};
