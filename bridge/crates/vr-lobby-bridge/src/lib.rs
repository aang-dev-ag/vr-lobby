//! The lobby bridge (docs/RUST-LOBBY-BRIDGE-PLAN.md).

pub mod acp;
pub mod app;
pub mod assets;
pub mod autostart;
pub mod behaviors;
pub mod cli;
pub mod config;
pub mod config_store;
pub mod endpoint;
pub mod ext;
pub mod host_commands;
pub mod hosted;
pub mod http;
pub mod hub;
pub mod instance;
pub mod link;
mod link_html;
pub mod logging;
pub mod mcp;
pub mod overrides;
pub mod page_link;
pub mod paths;
pub mod persona;
pub mod pictures;
pub mod platform;
pub mod process;
pub mod queues;
pub mod run_example;
pub mod secrets;
pub mod security;
pub mod service;
pub mod settings;
pub mod stt;
pub mod swap;
pub mod text;
pub mod tls;
pub mod tray;
pub mod tunnel;
pub mod ui;
pub mod update;
pub mod video;
pub mod voice;

/// The version of this build; a release build sets it to its tag's.
pub const VERSION: &str = match option_env!("VR_LOBBY_BRIDGE_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

/// Sets the cryptography TLS is done with, for every client made after this.
pub fn init_tls() {
    // ring, and not aws-lc-rs which rustls prefers for its post-quantum key exchange: it builds
    // without CMake or NASM and carries no OpenSSL license. Revisit when rustls drops it.
    #[allow(deprecated)]
    let provider = rustls::crypto::ring::default_provider();
    // An error means that it is set already.
    let _ = provider.install_default();
}

/// How every HTTP client of the bridge starts.
pub(crate) fn http_client() -> reqwest::ClientBuilder {
    init_tls();
    reqwest::Client::builder()
}
