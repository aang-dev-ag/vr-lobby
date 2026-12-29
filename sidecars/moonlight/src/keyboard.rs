//! What the player types: dictated text, and taking it back, as the host is told of it.

use moonlight_common::types::control::packet::ControlPacket;
use moonlight_common::types::control::{KeyAction, KeyCode, KeyFlags, KeyModifiers};

use crate::ipc::KeyboardInput;

/// Text goes one character to a packet. A Sunshine or Apollo host on Windows presses every
/// character of a packet down before it lets any up, so the second E of "need" would be pressed
/// while the first is still held, and lost.
pub fn packets(input: KeyboardInput) -> Vec<ControlPacket> {
    match input {
        KeyboardInput::Text { text } => text
            .chars()
            .flat_map(|c| ControlPacket::text(c.encode_utf8(&mut [0; 4])))
            .collect(),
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
    fn every_character_has_its_own_packet() {
        let text = "need ž 🙂";
        let pieces: Vec<String> = packets(KeyboardInput::Text { text: text.into() })
            .into_iter()
            .map(|p| match p {
                ControlPacket::Text { text, text_len } => {
                    String::from_utf8(text[..text_len].to_vec()).unwrap()
                }
                other => panic!("not text: {other:?}"),
            })
            .collect();
        assert_eq!(pieces, text.chars().map(String::from).collect::<Vec<_>>());
    }

    #[test]
    fn keys_come_up_again() {
        assert_eq!(packets(KeyboardInput::Erase { count: 3 }).len(), 6);
        assert_eq!(packets(KeyboardInput::Clear).len(), 6);
        assert!(packets(KeyboardInput::Text { text: String::new() }).is_empty());
    }
}
