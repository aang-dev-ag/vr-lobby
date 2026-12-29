//! The hosted agent: an ACP client and all that guards it.

pub mod argv;
pub mod catalog;
pub mod desktop;
mod failure;
pub mod host;
pub mod isolation;
pub mod launch;
pub mod modes;
pub mod naming;
pub mod options;
pub mod permissions;
pub mod remote;
pub mod restrict;
pub mod rpc;
pub mod session_store;
pub mod transport;
