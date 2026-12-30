//! The page's pointer, keyboard, fingers, pens and gamepads, as the sidecar takes them.

use vr_lobby_minimal_bridge_proto as wire;
use vr_lobby_proto::ipc;

/// Characters typed, or taken back, by one message at most.
const MAX_TYPED: usize = 2000;
/// Pixels the mouse moves by one message at most.
const MAX_MOVE: f64 = 4096.0;

/// `0..1` as the whole of `u16`; 0 for what is no number.
fn part(value: f64) -> u16 {
    (value.clamp(0.0, 1.0) * f64::from(u16::MAX)).round() as u16
}

/// `-1..1` as the whole of `i16`.
fn axis(value: f64) -> i16 {
    (value.clamp(-1.0, 1.0) * f64::from(i16::MAX)).round() as i16
}

/// Nothing for nothing to type. Control characters go as spaces: dictation never presses Enter.
pub fn keyboard(input: wire::KeyboardInput) -> Option<ipc::KeyboardInput> {
    match input.action {
        wire::KeyboardAction::Text => {
            let text: String = input
                .text?
                .chars()
                .take(MAX_TYPED)
                .map(|c| if c.is_control() { ' ' } else { c })
                .collect();
            (!text.is_empty()).then_some(ipc::KeyboardInput::Text { text })
        }
        wire::KeyboardAction::Erase => {
            let count = input.count?.min(MAX_TYPED as u32) as u16;
            (count > 0).then_some(ipc::KeyboardInput::Erase { count })
        }
        wire::KeyboardAction::Clear => Some(ipc::KeyboardInput::Clear),
        wire::KeyboardAction::Key => Some(ipc::KeyboardInput::Key {
            vk: input.vk?,
            down: input.down?,
        }),
    }
}

/// The move to a place on the picture, where one is given, then what is done there. Nothing for
/// what is no place, or a wheel that did not turn.
pub fn pointer(input: wire::PointerInput) -> Vec<ipc::PointerInput> {
    let place = match (input.u, input.v) {
        (Some(u), Some(v)) if u.is_finite() && v.is_finite() => Some((part(u), part(v))),
        (None, None) => None,
        _ => return Vec::new(),
    };
    let button = match input.button.unwrap_or(wire::PointerButton::Left) {
        wire::PointerButton::Left => ipc::PointerButton::Left,
        wire::PointerButton::Right => ipc::PointerButton::Right,
        wire::PointerButton::Middle => ipc::PointerButton::Middle,
        wire::PointerButton::X1 => ipc::PointerButton::X1,
        wire::PointerButton::X2 => ipc::PointerButton::X2,
    };
    let moved = place.map(|(x, y)| ipc::PointerInput::Move { x, y });
    let then = match input.action {
        wire::PointerAction::Move => None,
        wire::PointerAction::Down | wire::PointerAction::Up => Some(ipc::PointerInput::Press {
            button,
            down: input.action == wire::PointerAction::Down,
        }),
        wire::PointerAction::MoveBy => {
            let by = |pixels: Option<f64>| pixels.unwrap_or(0.0).clamp(-MAX_MOVE, MAX_MOVE) as i16;
            let (dx, dy) = (by(input.dx), by(input.dy));
            let by = (dx, dy) != (0, 0);
            return by
                .then_some(ipc::PointerInput::MoveBy { dx, dy })
                .into_iter()
                .collect();
        }
        wire::PointerAction::Scroll => {
            // Ten notches in one message is already more than a wheel turns at once.
            let notches = |steps: Option<f64>| {
                (steps.unwrap_or(0.0).clamp(-10.0, 10.0) * 120.0).round() as i16
            };
            let (dx, dy) = (notches(input.dx), notches(input.dy));
            if (dx, dy) == (0, 0) {
                return Vec::new();
            }
            Some(ipc::PointerInput::Scroll { dx, dy })
        }
    };
    moved.into_iter().chain(then).collect()
}

pub fn touch(input: wire::TouchInput) -> Option<ipc::TouchInput> {
    if !input.u.is_finite() || !input.v.is_finite() {
        return None;
    }
    let phase = match input.phase {
        wire::TouchPhase::Hover => ipc::TouchPhase::Hover,
        wire::TouchPhase::Down => ipc::TouchPhase::Down,
        wire::TouchPhase::Move => ipc::TouchPhase::Move,
        wire::TouchPhase::Up => ipc::TouchPhase::Up,
        wire::TouchPhase::Cancel => ipc::TouchPhase::Cancel,
        wire::TouchPhase::HoverLeave => ipc::TouchPhase::HoverLeave,
        wire::TouchPhase::CancelAll => ipc::TouchPhase::CancelAll,
    };
    let tool = match input.tool.unwrap_or(wire::TouchTool::Finger) {
        wire::TouchTool::Finger => ipc::TouchTool::Finger,
        wire::TouchTool::Pen => ipc::TouchTool::Pen,
        wire::TouchTool::Eraser => ipc::TouchTool::Eraser,
    };
    Some(ipc::TouchInput {
        phase,
        tool,
        id: input.id,
        x: part(input.u),
        y: part(input.v),
        pressure: part(input.pressure.unwrap_or(0.0)),
        // All bits: the host is told that neither is known.
        rotation: input.rotation.map_or(u16::MAX, |degrees| degrees % 360),
        tilt: input.tilt.map_or(u8::MAX, |degrees| degrees.min(90)),
        buttons: input.buttons.unwrap_or(0),
        major: part(input.major.unwrap_or(0.0)),
        minor: part(input.minor.unwrap_or(0.0)),
    })
}

/// Nothing for a number that is no gamepad's.
pub fn gamepad(input: wire::GamepadInput) -> Option<ipc::GamepadState> {
    let kind = match input.kind.unwrap_or_default() {
        wire::GamepadKind::Xbox => ipc::GamepadKind::Xbox,
        wire::GamepadKind::Playstation => ipc::GamepadKind::Playstation,
        wire::GamepadKind::Nintendo => ipc::GamepadKind::Nintendo,
    };
    let trigger = |value: Option<f64>| (value.unwrap_or(0.0).clamp(0.0, 1.0) * 255.0).round() as u8;
    let stick = |value: Option<f64>| axis(value.unwrap_or(0.0));
    (input.index < 16).then_some(ipc::GamepadState {
        index: input.index,
        connected: input.connected.unwrap_or(true),
        kind,
        buttons: input.buttons.unwrap_or(0),
        left_trigger: trigger(input.left_trigger),
        right_trigger: trigger(input.right_trigger),
        left_x: stick(input.left_x),
        left_y: stick(input.left_y),
        right_x: stick(input.right_x),
        right_y: stick(input.right_y),
    })
}
