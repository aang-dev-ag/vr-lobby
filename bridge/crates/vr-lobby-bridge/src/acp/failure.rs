//! What an agent's failure is told to the player as.

use vr_lobby_bridge_proto::v2_page::HostError;

use super::rpc::RpcFailure;
use crate::text::{clean_line, clean_text, clip};

const MAX_ERROR_CHARS: usize = 400;
const AUTH_REQUIRED: i32 = -32000;

pub(super) fn error(code: &str, message: &str) -> HostError {
    HostError {
        code: code.into(),
        message: clean_text(message, MAX_ERROR_CHARS),
    }
}

/// What an agent's failure is to the player. A provider's answer can be pages of JSON: one bounded
/// line of it is kept.
pub(super) fn describe(failure: &RpcFailure, hint: Option<&str>) -> HostError {
    let RpcFailure::Agent {
        code,
        message,
        data,
    } = failure
    else {
        return error("internal", &clean_line(&failure.to_string(), 240));
    };
    if *code == AUTH_REQUIRED {
        let how =
            hint.unwrap_or("Sign in with the agent's own program in a terminal, then try again.");
        return error(
            "auth_required",
            &clip(
                &format!("The agent is not signed in. {how}"),
                MAX_ERROR_CHARS,
            ),
        );
    }
    let mut said = clean_line(message, 240);
    if let Some(data) = data {
        let detail = data["details"]
            .as_str()
            .or_else(|| data["message"].as_str());
        let more = clean_line(detail.unwrap_or_default(), 240);
        if !more.is_empty() && more != said {
            said = clip(&format!("{said}: {more}"), 300);
        }
    }
    if said.is_empty() {
        said = format!("code {code}");
    }
    error(
        "agent_error",
        &clip(
            &format!("The agent reported an error: {said}"),
            MAX_ERROR_CHARS,
        ),
    )
}
