//! The puppet tools: heads in the room that agents move, one of which may be the agent's own body
//! (docs/EMBODIED-AGENTS.md). The page carries them out; here they only learn who is calling.

use std::time::Duration;

use serde_json::{Value, json};

use super::{Call, ToolOutcome, json_result};
use crate::page_link::{OP_TIMEOUT, PageError};

/// A puppet that has to go somewhere first answers when it is there, after 12 s at the latest.
const MOVE_TIMEOUT: Duration = Duration::from_secs(15);

impl Call<'_> {
    /// Which conversation this is, for the ops that mean the caller's own body where they name no
    /// puppet: each open conversation of the hosted agent has one. Every other agent has one by
    /// its id, which goes along as `by`.
    pub(super) fn who(&self) -> Option<&str> {
        self.panel.map(|p| p.convo.as_str())
    }

    /// The call's arguments, with who is calling: `by`, the agent's id, and for the hosted agent
    /// `convo` as well. A page from before `by` does not look at it.
    fn own_args(&self) -> Value {
        let mut args = self.args.clone();
        args.insert("by".into(), json!(self.agent));
        if let Some(convo) = self.who() {
            args.insert("convo".into(), json!(convo));
        }
        Value::Object(args)
    }

    fn one_target(&self) -> Result<(), PageError> {
        let given = ["at", "entity", "player"]
            .iter()
            .filter(|name| self.args.contains_key(**name))
            .count();
        if given == 1 {
            Ok(())
        } else {
            Err(PageError::invalid(
                "give exactly one of at, entity and player",
            ))
        }
    }
}

pub(super) async fn call(name: &str, call: &Call<'_>) -> ToolOutcome {
    let (op, args, timeout) = match name {
        // Neither of these is about a body.
        "puppet_spawn" | "puppet_remove" => (name, Value::Object(call.args.clone()), OP_TIMEOUT),
        "puppet_move_to" => ("puppet_move", call.own_args(), MOVE_TIMEOUT),
        "puppet_look_at" => {
            call.one_target()?;
            ("puppet_look", call.own_args(), OP_TIMEOUT)
        }
        "puppet_throw" => {
            call.one_target()?;
            (name, call.own_args(), OP_TIMEOUT)
        }
        "puppet_grab" | "puppet_release" => (name, call.own_args(), MOVE_TIMEOUT),
        _ => (name, call.own_args(), OP_TIMEOUT),
    };
    let result = call.hub.page.request(op, args, timeout).await?;
    Ok(json_result(&result))
}
