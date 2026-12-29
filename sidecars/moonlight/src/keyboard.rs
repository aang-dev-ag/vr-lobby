//! What the player types: dictated text, and taking it back, as the host is told of it.

use moonlight_common::types::control::packet::{ControlPacket, UTF8_TEXT_MAX_COUNT};
use moonlight_common::types::control::{KeyAction, KeyCode, KeyFlags, KeyModifiers};

use crate::ipc::KeyboardInput;

/// Text goes in packets of at most this many bytes, cut between characters.
pub fn packets(input: KeyboardInput) -> Vec<ControlPacket> {
    match input {
        KeyboardInput::Text { text } => {
            let mut out = Vec::new();
            let mut rest = text.as_str();
            while !rest.is_empty() {
                let mut end = rest.len().min(UTF8_TEXT_MAX_COUNT);
                while !rest.is_char_boundary(end) {
                    end -= 1;
                }
                let (piece, after) = rest.split_at(end);
                out.extend(ControlPacket::text(piece));
                rest = after;
            }
            out
        }
        KeyboardInput::Erase { count } => (0..count)
            .flat_map(|_| tap(KeyCode::VK_BACK, KeyModifiers::empty()))
            .collect(),
        KeyboardInput::Clear => {
            let mut out = vec![key(KeyCode::VK_CONTROL, KeyAction::Down, KeyModifiers::CTRL)];
            out.extend(tap(KeyCode::VK_KEY_A, KeyModifiers::CTRL));
            out.push(key(KeyCode::VK_CONTROL, KeyAction::Up, KeyModifiers::empty()));
            out.extend(tap(KeyCode::VK_BACK, KeyModifiers::empty()));
            out
        }
    }
}

fn tap(code: KeyCode, modifiers: KeyModifiers) -> [ControlPacket; 2] {
    [
        key(code, KeyAction::Down, modifiers),
        key(code, KeyAction::Up, modifiers),
    ]
}

fn key(key_code: KeyCode, action: KeyAction, modifiers: KeyModifiers) -> ControlPacket {
    ControlPacket::Keyboard {
        action,
        flags: KeyFlags::empty(),
        key_code,
        modifiers,
        zero: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_text_is_cut_between_characters() {
        let text = "ž".repeat(40) + "end";
        let pieces: Vec<String> = packets(KeyboardInput::Text { text: text.clone() })
            .into_iter()
            .map(|p| match p {
                ControlPacket::Text { text, text_len } => {
                    String::from_utf8(text[..text_len].to_vec()).unwrap()
                }
                other => panic!("not text: {other:?}"),
            })
            .collect();
        assert!(pieces.iter().all(|p| p.len() <= UTF8_TEXT_MAX_COUNT));
        assert_eq!(pieces.concat(), text);
    }

    #[test]
    fn keys_come_up_again() {
        assert_eq!(packets(KeyboardInput::Erase { count: 3 }).len(), 6);
        assert_eq!(packets(KeyboardInput::Clear).len(), 6);
        assert!(packets(KeyboardInput::Text { text: String::new() }).is_empty());
    }
}
