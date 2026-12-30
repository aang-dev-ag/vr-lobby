//! What the player types: dictated text, and single keys, as the host is told of them.

use moonlight_common::types::control::packet::ControlPacket;
use moonlight_common::types::control::{KeyAction, KeyCode, KeyFlags, KeyModifiers};

use crate::ipc::KeyboardInput;

/// Turns what the player types into the host's packets, and knows what is held.
#[derive(Default)]
pub struct Keyboard {
    held: Vec<u16>,
}

impl Keyboard {
    /// Text goes one character to a packet. A Sunshine or Apollo host on Windows presses every
    /// character of a packet down before it lets any up, so the second E of "need" would be
    /// pressed while the first is still held, and lost.
    pub fn packets(&mut self, input: KeyboardInput) -> Vec<ControlPacket> {
        match input {
            KeyboardInput::Text { text } => text
                .chars()
                .flat_map(|c| ControlPacket::text(c.encode_utf8(&mut [0; 4])))
                .collect(),
            KeyboardInput::Erase { count } => (0..count)
                .flat_map(|_| tap(KeyCode::VK_BACK, KeyModifiers::empty()))
                .collect(),
            KeyboardInput::Clear => {
                let mut out = vec![key(
                    KeyCode::VK_CONTROL,
                    KeyAction::Down,
                    KeyModifiers::CTRL,
                )];
                out.extend(tap(KeyCode::VK_KEY_A, KeyModifiers::CTRL));
                out.push(key(
                    KeyCode::VK_CONTROL,
                    KeyAction::Up,
                    KeyModifiers::empty(),
                ));
                out.extend(tap(KeyCode::VK_BACK, KeyModifiers::empty()));
                out
            }
            KeyboardInput::Key { vk, down } => {
                self.held.retain(|held| *held != vk);
                if down {
                    self.held.push(vk);
                }
                let action = if down { KeyAction::Down } else { KeyAction::Up };
                vec![key(code(vk), action, self.modifiers())]
            }
            KeyboardInput::Release => self.release(),
        }
    }

    /// Lets go of what is held, the last first: a key must not stay down on the host.
    pub fn release(&mut self) -> Vec<ControlPacket> {
        std::iter::from_fn(|| {
            let vk = self.held.pop()?;
            Some(key(code(vk), KeyAction::Up, self.modifiers()))
        })
        .collect()
    }

    /// What the host is told is held along with a key.
    fn modifiers(&self) -> KeyModifiers {
        self.held
            .iter()
            .fold(KeyModifiers::empty(), |all, vk| all | modifier(*vk))
    }
}

/// Shift, Ctrl, Alt and the Windows keys, either side of each.
fn modifier(vk: u16) -> KeyModifiers {
    match vk {
        0x10 | 0xA0 | 0xA1 => KeyModifiers::SHIFT,
        0x11 | 0xA2 | 0xA3 => KeyModifiers::CTRL,
        0x12 | 0xA4 | 0xA5 => KeyModifiers::ALT,
        0x5B | 0x5C => KeyModifiers::META,
        _ => KeyModifiers::empty(),
    }
}

/// Virtual-key codes end at 254, so every one of them fits.
fn code(vk: u16) -> KeyCode {
    KeyCode(vk as i16)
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
        let pieces: Vec<String> = Keyboard::default()
            .packets(KeyboardInput::Text { text: text.into() })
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

    fn sent(packets: Vec<ControlPacket>) -> Vec<(i16, bool, KeyModifiers)> {
        packets
            .into_iter()
            .map(|p| match p {
                ControlPacket::Keyboard {
                    action,
                    key_code,
                    modifiers,
                    ..
                } => (key_code.0, matches!(action, KeyAction::Down), modifiers),
                other => panic!("not a key: {other:?}"),
            })
            .collect()
    }

    #[test]
    fn keys_come_up_again() {
        let mut keyboard = Keyboard::default();
        assert_eq!(keyboard.packets(KeyboardInput::Erase { count: 3 }).len(), 6);
        assert_eq!(keyboard.packets(KeyboardInput::Clear).len(), 6);
        assert!(keyboard.release().is_empty());
    }

    #[test]
    fn any_key_is_held_with_its_modifiers_and_let_go() {
        let mut keyboard = Keyboard::default();
        let (none, alt) = (KeyModifiers::empty(), KeyModifiers::ALT);
        let mut press = |vk, down| sent(keyboard.packets(KeyboardInput::Key { vk, down }));
        assert_eq!(press(0x12, true), [(0x12, true, alt)]);
        assert_eq!(press(0x73, true), [(0x73, true, alt)]);
        assert_eq!(press(0x73, false), [(0x73, false, alt)]);
        assert_eq!(press(0x09, true), [(0x09, true, alt)]);
        assert_eq!(
            sent(keyboard.release()),
            [(0x09, false, alt), (0x12, false, none)]
        );
        assert!(keyboard.release().is_empty());
    }
}
