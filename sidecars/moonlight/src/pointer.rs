//! The player's pointer, as the host is told of it.
//!
//! Every packet goes out at once and in order. The library's batching of moves would let a press
//! overtake the move before it, and the click would land where the pointer was.

use moonlight_common::types::control::packet::ControlPacket;
use moonlight_common::types::control::{MouseButton, MouseButtonAction};

use crate::ipc::{PointerButton, PointerInput};

/// Turns what the player does on the picture into the host's packets, and knows what is held.
pub struct Pointer {
    width: u32,
    height: u32,
    held: Vec<PointerButton>,
}

impl Pointer {
    pub fn new(width: u32, height: u32) -> Self {
        Self {
            width: width.clamp(1, i16::MAX as u32),
            height: height.clamp(1, i16::MAX as u32),
            held: Vec::new(),
        }
    }

    fn move_to(&self, x: u16, y: u16) -> ControlPacket {
        let across = |at: u16, size: u32| {
            (u32::from(at) * (size - 1) + u32::from(u16::MAX) / 2) / u32::from(u16::MAX)
        };
        ControlPacket::MouseMoveAbsolute {
            x: across(x, self.width) as i16,
            y: across(y, self.height) as i16,
            unused: 0,
            reference_width: self.width as i16,
            reference_height: self.height as i16,
        }
    }

    pub fn packets(&mut self, input: PointerInput) -> Vec<ControlPacket> {
        match input {
            PointerInput::Move { x, y } => vec![self.move_to(x, y)],
            PointerInput::Button { x, y, button, down } => {
                self.held.retain(|b| *b != button);
                if down {
                    self.held.push(button);
                }
                vec![self.move_to(x, y), press(button, down)]
            }
            PointerInput::Wheel { x, y, amount } => vec![
                self.move_to(x, y),
                ControlPacket::MouseScroll {
                    scroll_amount_1: amount,
                    scroll_amount_2: amount,
                    zero: 0,
                },
            ],
            PointerInput::MoveBy { dx, dy } => vec![ControlPacket::MouseMoveRelative {
                delta_x: dx,
                delta_y: dy,
            }],
            PointerInput::Press { button, down } => {
                self.held.retain(|b| *b != button);
                if down {
                    self.held.push(button);
                }
                vec![press(button, down)]
            }
            PointerInput::Scroll { dx, dy } => {
                let mut packets = Vec::new();
                if dy != 0 {
                    packets.push(ControlPacket::MouseScroll {
                        scroll_amount_1: dy,
                        scroll_amount_2: dy,
                        zero: 0,
                    });
                }
                if dx != 0 {
                    packets.push(ControlPacket::MouseHorizontalScroll { scroll_amount: dx });
                }
                packets
            }
            PointerInput::Release => self.release(),
        }
    }

    /// Lets go of what is held: a button must not stay down on the host.
    pub fn release(&mut self) -> Vec<ControlPacket> {
        self.held.drain(..).map(|b| press(b, false)).collect()
    }
}

fn press(button: PointerButton, down: bool) -> ControlPacket {
    ControlPacket::MouseButton {
        action: if down {
            MouseButtonAction::Press
        } else {
            MouseButtonAction::Release
        },
        button: match button {
            PointerButton::Left => MouseButton::Left,
            PointerButton::Right => MouseButton::Right,
            PointerButton::Middle => MouseButton::Middle,
            PointerButton::X1 => MouseButton::X1,
            PointerButton::X2 => MouseButton::X2,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn moved(packet: &ControlPacket) -> (i16, i16) {
        match packet {
            ControlPacket::MouseMoveAbsolute { x, y, .. } => (*x, *y),
            other => panic!("not a move: {other:?}"),
        }
    }

    #[test]
    fn the_corners_of_the_picture_are_the_corners_of_the_screen() {
        let mut pointer = Pointer::new(1920, 1080);
        let at = |p: &mut Pointer, x, y| moved(&p.packets(PointerInput::Move { x, y })[0]);
        assert_eq!(at(&mut pointer, 0, 0), (0, 0));
        assert_eq!(at(&mut pointer, u16::MAX, u16::MAX), (1919, 1079));
        assert_eq!(at(&mut pointer, 32768, 32768), (960, 540));
    }

    #[test]
    fn a_press_comes_after_its_move_and_is_let_go_once() {
        let mut pointer = Pointer::new(100, 100);
        let down = pointer.packets(PointerInput::Button {
            x: 0,
            y: 0,
            button: PointerButton::Left,
            down: true,
        });
        assert_eq!(moved(&down[0]), (0, 0));
        assert!(matches!(
            down[1],
            ControlPacket::MouseButton {
                action: MouseButtonAction::Press,
                button: MouseButton::Left
            }
        ));
        let released = pointer.packets(PointerInput::Release);
        assert!(matches!(
            released[..],
            [ControlPacket::MouseButton {
                action: MouseButtonAction::Release,
                ..
            }]
        ));
        assert!(pointer.release().is_empty());
    }
}
