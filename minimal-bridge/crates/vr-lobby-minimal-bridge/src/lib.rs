//! Minimal Bridge (docs/MINIMAL-BRIDGE-PLAN.md): it forwards to the lobby page only what a web
//! browser cannot do itself. Product logic belongs in `web/src/minimalBridge/`.
//!
//! [`contracts`] holds what the modules share; a module never reaches into another's internals.

pub mod cli;
pub mod config;
pub mod contracts;
pub mod endpoints;
pub mod exec;
pub mod http;
pub mod mcp;
pub mod optional;
pub mod paths;
mod process;
pub mod secrets;
pub mod security;
pub mod tls;
pub mod video;
