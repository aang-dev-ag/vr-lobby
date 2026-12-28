//! Wire packing and unpacking for shared rule scripts (`world_script` / `world_script_end`).
//!
//! Matches `web/src/world/rules/sharedScript.ts` and `protocol/world.md` §8.

use serde_json::{json, Map, Value};
use vr_lobby_proto::world::{
    join_world_script_parts, WorldMessage, WORLD_MAX_MESSAGE_BYTES, WORLD_SCRIPT_MAX_PARTS,
};

use crate::types::{RuleError, RuleVars};

/// Initial chunk size in UTF-8 bytes before halving to fit inside `WORLD_MAX_MESSAGE_BYTES`.
const PART_BYTES: usize = 12_000;

fn floor_char_boundary(s: &str, index: usize) -> usize {
    if index >= s.len() {
        return s.len();
    }
    let mut i = index;
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// Splits a script and its initial vars into `WorldMessage::WorldScript` messages that each fit
/// within `WORLD_MAX_MESSAGE_BYTES`. Fails with `RuleError::limit` if more than
/// `WORLD_SCRIPT_MAX_PARTS` messages are needed.
pub fn pack_script(
    name: &str,
    load: u32,
    script: &str,
    vars: &RuleVars,
) -> Result<Vec<WorldMessage>, RuleError> {
    let payload = serde_json::to_string(&json!({ "script": script, "vars": vars }))
        .map_err(|e| RuleError::internal(format!("serializing shared script: {e}")))?;

    let mut texts = Vec::new();
    let mut at = 0;
    while at < payload.len() {
        let first_char_len = payload[at..].chars().next().map_or(0, char::len_utf8);
        let mut units = PART_BYTES.min(payload.len() - at);
        let candidate = loop {
            let floored = floor_char_boundary(&payload, at + units);
            let end = if floored == at {
                at + first_char_len
            } else {
                floored
            };
            let slice = &payload[at..end];
            // Measure with the widest part/parts numbers a valid message can carry.
            let probe = WorldMessage::WorldScript {
                name: name.to_string(),
                load,
                part: WORLD_SCRIPT_MAX_PARTS as u8,
                parts: WORLD_SCRIPT_MAX_PARTS as u8,
                text: slice.to_string(),
            };
            let size = serde_json::to_vec(&probe)
                .map_err(|e| RuleError::internal(format!("measuring shared script part: {e}")))?
                .len();
            if size <= WORLD_MAX_MESSAGE_BYTES {
                break slice;
            }
            if end <= at + first_char_len {
                return Err(RuleError::limit(
                    "the script part could not fit in a world message",
                ));
            }
            units /= 2;
        };
        texts.push(candidate.to_string());
        at += candidate.len();
    }

    if texts.len() > WORLD_SCRIPT_MAX_PARTS {
        return Err(RuleError::limit(format!(
            "the script and its vars take {} messages to share; at most {WORLD_SCRIPT_MAX_PARTS} are allowed. Make it shorter, or load it without \"shared\"",
            texts.len()
        )));
    }

    let total = texts.len() as u8;
    let mut out = Vec::with_capacity(texts.len());
    for (part, text) in texts.into_iter().enumerate() {
        let msg = WorldMessage::WorldScript {
            name: name.to_string(),
            load,
            part: part as u8,
            parts: total,
            text,
        };
        let size = serde_json::to_vec(&msg)
            .map_err(|e| RuleError::internal(format!("serializing shared script part: {e}")))?
            .len();
        if size > WORLD_MAX_MESSAGE_BYTES {
            return Err(RuleError::limit(format!(
                "world_script message is {size} bytes; at most {WORLD_MAX_MESSAGE_BYTES} are allowed"
            )));
        }
        out.push(msg);
    }
    Ok(out)
}

/// Joins received `world_script` text parts and extracts `(script, vars)` without validating them yet.
/// An absent `"vars"` field defaults to `{}` while an explicit `null` is preserved so `parse_vars`
/// rejects it identically to JavaScript.
pub fn unpack_script_parts(parts: &[String]) -> Result<(Value, Value), RuleError> {
    let payload = join_world_script_parts(parts).map_err(|e| RuleError::invalid(e.to_string()))?;
    let value: Value = serde_json::from_str(&payload)
        .map_err(|_| RuleError::invalid("the parts of the shared script do not make JSON"))?;
    let Value::Object(mut obj) = value else {
        return Err(RuleError::invalid(
            "a shared script must be an object with \"script\" and \"vars\"",
        ));
    };
    let script = obj.remove("script").unwrap_or(Value::Null);
    let vars = obj
        .remove("vars")
        .unwrap_or_else(|| Value::Object(Map::new()));
    Ok((script, vars))
}
