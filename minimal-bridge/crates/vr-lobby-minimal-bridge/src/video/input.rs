//! The page's pointer and keyboard, as the sidecar takes them.

use vr_lobby_minimal_bridge_proto as wire;
use vr_lobby_proto::ipc;

/// Characters typed, or taken back, by one message at most.
const MAX_TYPED: usize = 2000;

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
    }
}

/// Nothing for what is no place on the picture, or a wheel that did not turn.
pub fn pointer(input: wire::PointerInput) -> Option<ipc::PointerInput> {
    let across = |at: f64| {
        at.is_finite()
            .then(|| (at.clamp(0.0, 1.0) * f64::from(u16::MAX)).round() as u16)
    };
    let (x, y) = (across(input.u)?, across(input.v)?);
    let button = match input.button.unwrap_or(wire::PointerButton::Left) {
        wire::PointerButton::Left => ipc::PointerButton::Left,
        wire::PointerButton::Right => ipc::PointerButton::Right,
        wire::PointerButton::Middle => ipc::PointerButton::Middle,
    };
    Some(match input.action {
        wire::PointerAction::Move => ipc::PointerInput::Move { x, y },
        wire::PointerAction::Down | wire::PointerAction::Up => ipc::PointerInput::Button {
            x,
            y,
            button,
            down: input.action == wire::PointerAction::Down,
        },
        wire::PointerAction::Scroll => {
            // Ten notches in one message is already more than a wheel turns at once.
            let amount = (input.dy?.clamp(-10.0, 10.0) * 120.0).round() as i16;
            if amount == 0 {
                return None;
            }
            ipc::PointerInput::Wheel { x, y, amount }
        }
    })
}
