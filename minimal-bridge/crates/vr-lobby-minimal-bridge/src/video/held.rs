//! What the page holds down, touches or has plugged in on the other computer, so that all of it is
//! taken back when the page stops watching.

use vr_lobby_proto::ipc::{
    DaemonToSidecar, GamepadKind, GamepadState, KeyboardInput, PointerButton, PointerInput,
    TouchInput, TouchPhase, TouchTool,
};

#[derive(Default)]
pub struct Held {
    buttons: Vec<PointerButton>,
    /// A single key went down and was not yet told to come up with the rest.
    keys: bool,
    /// The gamepads that are plugged in, as bits by their number.
    gamepads: u16,
    touching: bool,
}

impl Held {
    /// Takes note of what is about to be sent.
    pub fn note(&mut self, message: &DaemonToSidecar) {
        match message {
            DaemonToSidecar::Pointer(
                PointerInput::Button { button, down, .. } | PointerInput::Press { button, down },
            ) => {
                self.buttons.retain(|held| held != button);
                if *down {
                    self.buttons.push(*button);
                }
            }
            DaemonToSidecar::Keyboard(KeyboardInput::Key { down: true, .. }) => self.keys = true,
            DaemonToSidecar::Gamepad(pad) if pad.index < 16 => {
                let bit = 1 << pad.index;
                self.gamepads = if pad.connected {
                    self.gamepads | bit
                } else {
                    self.gamepads & !bit
                };
            }
            DaemonToSidecar::Touch(touch) => {
                self.touching |= matches!(touch.phase, TouchPhase::Down | TouchPhase::Hover);
            }
            _ => {}
        }
    }

    /// What takes it all back; nothing is held afterwards.
    pub fn release(&mut self) -> Vec<DaemonToSidecar> {
        let held = std::mem::take(self);
        let mut messages = Vec::new();
        if !held.buttons.is_empty() {
            messages.push(DaemonToSidecar::Pointer(PointerInput::Release));
        }
        if held.keys {
            messages.push(DaemonToSidecar::Keyboard(KeyboardInput::Release));
        }
        for index in (0..16).filter(|index| held.gamepads & (1 << index) != 0) {
            messages.push(DaemonToSidecar::Gamepad(unplugged(index)));
        }
        if held.touching {
            messages.push(DaemonToSidecar::Touch(lifted()));
        }
        messages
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

/// Every finger and pen at once.
fn lifted() -> TouchInput {
    TouchInput {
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
    }
}
