//! The agent panel contract (`protocol/agent-ui.md`) as code: limits, patterns, text cleaning,
//! value formats, the validators for a widget and the layout, and their composition into one
//! panel document.
//!
//! Everything here reads untrusted JSON written by an AI agent. The validators never panic, refuse
//! unknown properties, and say for each refusal which file and path, what is wrong and what is
//! allowed. What they return is rebuilt from the checked values only, in a fixed property order.
//!
//! `web/src/agentUi/types.ts` repeats the limits and `format_value`; both are tested from
//! `protocol/agent-ui-vectors.json`. Text lengths are counted in UTF-16 code units, as the page
//! counts them.

mod compose;
mod format;
mod schema;

pub use compose::*;
pub use format::*;
pub use schema::*;
