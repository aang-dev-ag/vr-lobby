//! The command line: `serve`, `pair`, `config`, `secret`, `mcp-stdio` and `video`.

use std::io::{BufRead, IsTerminal};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{bail, ensure};
use clap::{Parser, Subcommand};
use vr_lobby_minimal_bridge_proto::WS_PATH;

use crate::config::{self, dialable};
use crate::contracts::{BridgeState, Config, Secret, SecretRef, StreamRegistry, VideoWsRegistry};
use crate::secrets::{self, HostSecrets};
use crate::video::VideoCommand;
use crate::{http, mcp, paths, tls, video};

/// A release build is told its version; the updater asks the program for it.
const VERSION: &str = match option_env!("VR_LOBBY_MINIMAL_BRIDGE_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

/// Forwards to the lobby page only what a web browser cannot do itself.
#[derive(Debug, Parser)]
#[command(version = VERSION)]
struct Cli {
    /// The configuration, instead of the one in the bridge's folder.
    #[arg(long, global = true, env = "VR_LOBBY_MINIMAL_BRIDGE_CONFIG")]
    config: Option<PathBuf>,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Run the bridge (the default).
    Serve {
        /// Stop when standard input ends: how the tray stops it, on every system.
        #[arg(long)]
        exit_with_stdin: bool,
    },
    /// Print the link that pairs the lobby page with this bridge.
    Pair {
        /// The name the page dials, where it is not this computer.
        #[arg(long)]
        host: Option<String>,
    },
    #[command(subcommand)]
    Config(ConfigCommand),
    #[command(subcommand)]
    Secret(SecretCommand),
    /// MCP over stdio, for an agent that speaks nothing else.
    McpStdio {
        #[arg(long)]
        url: String,
    },
    /// Moonlight pairing and what a source offers.
    #[command(subcommand)]
    Video(VideoCommand),
}

#[derive(Debug, Clone, Copy, Subcommand)]
enum ConfigCommand {
    /// Write a first configuration.
    Init,
    /// Read the configuration and say what is wrong with it.
    Check,
    /// Where the configuration is.
    Path,
}

#[derive(Debug, Subcommand)]
enum SecretCommand {
    /// Store a secret you type: keyring:<name> or file:<path>; the pairing token without one.
    Set { target: Option<String> },
    /// Store a new random secret; a new pairing token without a target.
    New { target: Option<String> },
}

fn state(config: Config) -> BridgeState {
    BridgeState {
        secrets: Arc::new(HostSecrets::for_config(&config)),
        config: Arc::new(config),
        streams: Arc::new(StreamRegistry::default()),
        video_sockets: Arc::new(VideoWsRegistry::default()),
    }
}

/// A token is shown to a person, never written to a log or a pipe.
fn require_terminal() -> anyhow::Result<()> {
    ensure!(
        std::io::stdout().is_terminal(),
        "the pairing token is printed to a terminal only"
    );
    Ok(())
}

fn pair(path: &Path, host: Option<String>) -> anyhow::Result<()> {
    require_terminal()?;
    let config = config::load(path)?;
    let token = secrets::pairing_token(&config::folder_of(path)?)?;
    let bind = config.server.bind;
    let scheme = if config.server.tls_cert.is_some() {
        "wss"
    } else {
        "ws"
    };
    let authority = match host {
        Some(host) => format!("{host}:{}", bind.port()),
        None => dialable(bind).to_string(),
    };
    let address = format!("{scheme}://{authority}{WS_PATH}?token={}", token.expose());
    match config.server.origins.first() {
        Some(page) => {
            let encoded: String =
                url::form_urlencoded::byte_serialize(address.as_bytes()).collect();
            println!("{page}#agent={encoded}");
        }
        None => println!("{address}"),
    }
    Ok(())
}

fn typed_secret() -> anyhow::Result<Secret> {
    let stdin = std::io::stdin();
    let value = if stdin.is_terminal() {
        rpassword::prompt_password("Secret: ")?
    } else {
        let mut line = String::new();
        stdin.lock().read_line(&mut line)?;
        line.trim_end_matches(['\r', '\n']).to_owned()
    };
    Ok(Secret::new(value))
}

fn secret_target(target: &str) -> anyhow::Result<SecretRef> {
    Ok(match target.parse()? {
        SecretRef::File(path) => SecretRef::File(paths::expand_tilde(&path)?),
        other => other,
    })
}

fn secret(path: &Path, command: SecretCommand) -> anyhow::Result<()> {
    let (target, value) = match command {
        SecretCommand::Set { target } => (target, typed_secret()?),
        SecretCommand::New { target } => (target, secrets::new_token()?),
    };
    match target {
        Some(target) => secrets::store(&secret_target(&target)?, &value)?,
        None => secrets::store_pairing_token(&config::folder_of(path)?, &value)?,
    }
    eprintln!("Stored.");
    Ok(())
}

fn config_command(path: &Path, command: ConfigCommand) -> anyhow::Result<()> {
    match command {
        ConfigCommand::Init => {
            config::init(path)?;
            println!("Wrote {}", path.display());
        }
        ConfigCommand::Check => {
            let config = config::load(path)?;
            tls::acceptor(&config.server)?;
            println!("{} is valid", path.display());
        }
        ConfigCommand::Path => println!("{}", path.display()),
    }
    Ok(())
}

fn serve(path: &Path, exit_with_stdin: bool) -> anyhow::Result<()> {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .init();
    let config = config::load(path)?;
    let token = secrets::pairing_token(&config::folder_of(path)?)?;
    http::serve(state(config), token, exit_with_stdin)
}

pub fn run() -> anyhow::Result<()> {
    let cli = Cli::parse();
    tls::ensure_crypto_provider();
    let command = cli.command.unwrap_or(Command::Serve {
        exit_with_stdin: false,
    });
    // It needs no configuration, and may run where there is none.
    if let Command::McpStdio { url } = &command {
        return mcp::stdio_proxy::run(url);
    }
    let path = match cli.config {
        Some(path) => path,
        None => paths::config_file()?,
    };
    match command {
        Command::Serve { exit_with_stdin } => serve(&path, exit_with_stdin),
        Command::Pair { host } => pair(&path, host),
        Command::Config(command) => config_command(&path, command),
        Command::Secret(command) => secret(&path, command),
        Command::Video(command) => video::run_command(&state(config::load(&path)?), command),
        Command::McpStdio { .. } => bail!("handled above"),
    }
}
