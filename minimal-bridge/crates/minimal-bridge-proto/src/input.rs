//! What the player does on another computer's screen: the mouse, the keyboard, fingers and pens,
//! and gamepads. All of it is passed on as it is; what it is used for is the page's.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum PointerAction {
    /// To `u`, `v` on the picture.
    Move,
    /// By `dx`, `dy` pixels of the computer's screen, right and down: a game that looks around
    /// with the mouse. Protocol 3.
    MoveBy,
    Down,
    Up,
    /// The wheel: `dy` steps up, `dx` steps to the right.
    Scroll,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum PointerButton {
    Left,
    Right,
    Middle,
    /// Back. Protocol 3.
    X1,
    /// Forward. Protocol 3.
    X2,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct PointerInput {
    pub action: PointerAction,
    /// Across and down the picture, 0 to 1. Without them a button or the wheel is used where the
    /// computer's pointer is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub u: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub v: Option<f64>,
    /// For `down` and `up`; `left` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub button: Option<PointerButton>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub dx: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub dy: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum KeyboardAction {
    /// Types `text`.
    Text,
    /// Presses Backspace `count` times.
    Erase,
    /// Selects all of the focused field and deletes it.
    Clear,
    /// `vk` goes down or comes up (`down`): any key, by its Windows virtual-key code. Protocol 3.
    Key,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct KeyboardInput {
    pub action: KeyboardAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub vk: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub down: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum TouchPhase {
    /// Near the screen but not on it.
    Hover,
    Down,
    Move,
    Up,
    /// This contact ends without having meant anything.
    Cancel,
    HoverLeave,
    CancelAll,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum TouchTool {
    Finger,
    Pen,
    Eraser,
}

/// One finger or pen on the picture (`video.touch`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct TouchInput {
    pub phase: TouchPhase,
    /// Which contact, the same from its `down` to its `up`.
    pub id: u32,
    /// Across and down the picture, 0 to 1.
    pub u: f64,
    pub v: f64,
    /// A finger when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tool: Option<TouchTool>,
    /// 0 to 1; while hovering, how far above the screen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pressure: Option<f64>,
    /// Degrees clockwise, 0 to 359.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rotation: Option<u16>,
    /// A pen's lean from upright, in degrees, 0 to 90.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tilt: Option<u8>,
    /// A pen's buttons: 1, 2 and 4.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub buttons: Option<u8>,
    /// The size of the contact, as a part of the picture.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub major: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub minor: Option<f64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum GamepadKind {
    #[default]
    Xbox,
    Playstation,
    Nintendo,
}

/// All of one gamepad as it is now (`video.gamepad`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct GamepadInput {
    /// Which gamepad, 0 to 15.
    pub index: u8,
    /// `false` unplugs it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub connected: Option<bool>,
    /// What the computer is told it is, when it is first seen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub kind: Option<GamepadKind>,
    /// Held buttons, as bits: up 0x1, down 0x2, left 0x4, right 0x8, start 0x10, back 0x20, left
    /// stick 0x40, right stick 0x80, left bumper 0x100, right bumper 0x200, guide 0x400, A
    /// 0x1000, B 0x2000, X 0x4000, Y 0x8000, paddles 0x10000 to 0x80000, touchpad 0x100000, misc
    /// 0x200000.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub buttons: Option<u32>,
    /// 0 to 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub left_trigger: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub right_trigger: Option<f64>,
    /// -1 to 1, right and up positive.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub left_x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub left_y: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub right_x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub right_y: Option<f64>,
}
