//! The pointer, fingers, pens and gamepads, as the Moonlight sidecar is told of them. The sidecar
//! has a copy (`sidecars/moonlight/src/ipc_input.rs`).

use serde::{Deserialize, Serialize};

/// `x` and `y` are across the picture, from its top left: 0 to 65535.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "do", rename_all = "snake_case")]
pub enum PointerInput {
    Move {
        x: u16,
        y: u16,
    },
    Button {
        x: u16,
        y: u16,
        button: PointerButton,
        down: bool,
    },
    /// 120 a notch, up positive.
    Wheel {
        x: u16,
        y: u16,
        amount: i16,
    },
    /// By pixels of the host's screen, right and down.
    MoveBy {
        dx: i16,
        dy: i16,
    },
    /// A button where the pointer is.
    Press {
        button: PointerButton,
        down: bool,
    },
    /// The wheel where the pointer is: 120 a notch, up and right positive.
    Scroll {
        dx: i16,
        dy: i16,
    },
    /// Lets go of whatever button is held.
    Release,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PointerButton {
    Left,
    Right,
    Middle,
    X1,
    X2,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TouchPhase {
    Hover,
    Down,
    Move,
    Up,
    Cancel,
    HoverLeave,
    CancelAll,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TouchTool {
    Finger,
    Pen,
    Eraser,
}

/// One finger or pen. `x`, `y`, `pressure`, `major` and `minor` are 0 to 65535 of their range.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TouchInput {
    pub phase: TouchPhase,
    pub tool: TouchTool,
    pub id: u32,
    pub x: u16,
    pub y: u16,
    pub pressure: u16,
    /// Degrees clockwise.
    pub rotation: u16,
    /// Degrees from upright.
    pub tilt: u8,
    pub buttons: u8,
    pub major: u16,
    pub minor: u16,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GamepadKind {
    Xbox,
    Playstation,
    Nintendo,
}

/// All of one gamepad. `buttons` are Moonlight's bits.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GamepadState {
    pub index: u8,
    /// `false` unplugs it.
    pub connected: bool,
    pub kind: GamepadKind,
    pub buttons: u32,
    pub left_trigger: u8,
    pub right_trigger: u8,
    pub left_x: i16,
    pub left_y: i16,
    pub right_x: i16,
    pub right_y: i16,
}
