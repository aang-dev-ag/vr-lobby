//! Fingers, pens and gamepads, as the host is told of them.

use moonlight_common::types::control::packet::ControlPacket;
use moonlight_common::types::control::{
    ActiveGamepads, ControllerButtons, ControllerCapabilities, ControllerType, PenButtons,
    ToolType, TouchEventType,
};

use crate::ipc::{GamepadKind, GamepadState, TouchInput, TouchPhase, TouchTool};

/// What is touching and what is plugged in: all of it is taken back when the stream is left.
#[derive(Default)]
pub struct Devices {
    /// The gamepads the host knows, as bits by their number.
    plugged: u16,
    touching: bool,
}

fn part(value: u16) -> f32 {
    f32::from(value) / f32::from(u16::MAX)
}

fn axis(value: i16) -> f32 {
    f32::from(value) / f32::from(i16::MAX)
}

impl Devices {
    pub fn touch(&mut self, input: TouchInput) -> Vec<ControlPacket> {
        let event_type = match input.phase {
            TouchPhase::Hover => TouchEventType::Hover,
            TouchPhase::Down => TouchEventType::Down,
            TouchPhase::Move => TouchEventType::Move,
            TouchPhase::Up => TouchEventType::Up,
            TouchPhase::Cancel => TouchEventType::Cancel,
            TouchPhase::HoverLeave => TouchEventType::HoverLeave,
            TouchPhase::CancelAll => TouchEventType::CancelAll,
        };
        self.touching |= matches!(input.phase, TouchPhase::Down | TouchPhase::Hover);
        let (x, y) = (part(input.x), part(input.y));
        let pressure_or_distance = part(input.pressure);
        let (contact_area_major, contact_area_minor) = (part(input.major), part(input.minor));
        let tool_type = match input.tool {
            TouchTool::Finger => {
                return vec![ControlPacket::Touch {
                    event_type,
                    reserved: 0,
                    rotation: input.rotation,
                    pointer_id: input.id,
                    x,
                    y,
                    pressure_or_distance,
                    contact_area_minor,
                    contact_area_major,
                }];
            }
            TouchTool::Pen => ToolType::Pen,
            TouchTool::Eraser => ToolType::Eraser,
        };
        vec![ControlPacket::Pen {
            event_type,
            tool_type,
            buttons: PenButtons::from_bits_truncate(input.buttons),
            zero: 0,
            x,
            y,
            pressure_or_distance,
            rotation: input.rotation,
            tilt: input.tilt,
            zero2: 0,
            contact_area_minor,
            contact_area_major,
        }]
    }

    fn state(&self, pad: &GamepadState) -> ControlPacket {
        ControlPacket::controller_state(
            ActiveGamepads::from_bits_truncate(self.plugged),
            i16::from(pad.index),
            ControllerButtons::from_bits_truncate(pad.buttons),
            f32::from(pad.left_trigger) / f32::from(u8::MAX),
            f32::from(pad.right_trigger) / f32::from(u8::MAX),
            axis(pad.left_x),
            axis(pad.left_y),
            axis(pad.right_x),
            axis(pad.right_y),
        )
    }

    pub fn gamepad(&mut self, pad: GamepadState) -> Vec<ControlPacket> {
        if pad.index >= 16 {
            return Vec::new();
        }
        let bit = 1u16 << pad.index;
        let known = self.plugged & bit != 0;
        if !pad.connected {
            self.plugged &= !bit;
            // A state without its bit in the mask is how a gamepad is unplugged.
            return if known {
                vec![self.state(&unplugged(pad.index))]
            } else {
                Vec::new()
            };
        }
        self.plugged |= bit;
        let mut packets = Vec::new();
        if !known {
            packets.push(ControlPacket::ControllerArrival {
                controller_number: pad.index,
                ty: match pad.kind {
                    GamepadKind::Xbox => ControllerType::Xbox,
                    GamepadKind::Playstation => ControllerType::PlayStation,
                    GamepadKind::Nintendo => ControllerType::Nintendo,
                },
                capabilities: ControllerCapabilities::ANALOG_TRIGGERS
                    | ControllerCapabilities::RUMBLE,
                supported_buttons: ControllerButtons::all(),
            });
        }
        packets.push(self.state(&pad));
        packets
    }

    /// Unplugs every gamepad and lifts every finger: none must stay on the host.
    pub fn release(&mut self) -> Vec<ControlPacket> {
        let mut packets = Vec::new();
        for index in 0..16 {
            packets.extend(self.gamepad(unplugged(index)));
        }
        if std::mem::take(&mut self.touching) {
            packets.extend(self.touch(TouchInput {
                phase: TouchPhase::CancelAll,
                tool: TouchTool::Finger,
                id: 0,
                x: 0,
                y: 0,
                pressure: 0,
                rotation: u16::MAX,
                tilt: u8::MAX,
                buttons: 0,
                major: 0,
                minor: 0,
            }));
        }
        packets
    }
}

fn unplugged(index: u8) -> GamepadState {
    GamepadState {
        index,
        connected: false,
        kind: GamepadKind::Xbox,
        buttons: 0,
        left_trigger: 0,
        right_trigger: 0,
        left_x: 0,
        left_y: 0,
        right_x: 0,
        right_y: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn held(index: u8) -> GamepadState {
        GamepadState {
            connected: true,
            buttons: 0x1000,
            left_x: i16::MAX,
            ..unplugged(index)
        }
    }

    #[test]
    fn a_gamepad_arrives_once_and_is_unplugged_at_the_end() {
        let mut devices = Devices::default();
        let first = devices.gamepad(held(1));
        assert!(matches!(
            first[..],
            [
                ControlPacket::ControllerArrival {
                    controller_number: 1,
                    ..
                },
                ControlPacket::ControllerState { .. }
            ]
        ));
        assert_eq!(devices.gamepad(held(1)).len(), 1);
        let gone = devices.release();
        assert!(matches!(gone[..], [ControlPacket::ControllerState { .. }]));
        assert!(devices.release().is_empty());
        assert!(devices.gamepad(held(16)).is_empty());
    }

    #[test]
    fn a_finger_left_down_is_cancelled() {
        let mut devices = Devices::default();
        let down = TouchInput {
            phase: TouchPhase::Down,
            tool: TouchTool::Finger,
            id: 7,
            x: u16::MAX,
            y: 0,
            pressure: 0,
            rotation: u16::MAX,
            tilt: u8::MAX,
            buttons: 0,
            major: 0,
            minor: 0,
        };
        assert!(matches!(
            devices.touch(down)[..],
            [ControlPacket::Touch { pointer_id: 7, .. }]
        ));
        assert!(matches!(
            devices.release()[..],
            [ControlPacket::Touch {
                event_type: TouchEventType::CancelAll,
                ..
            }]
        ));
    }
}
