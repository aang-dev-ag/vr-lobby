//! The command line.

use std::io::{IsTerminal, Read};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use clap::{Parser, Subcommand};
use rmcp::ServiceExt;
use tokio::sync::Notify;
use vr_lobby_bridge_proto::MCP_PATH;

use crate::app::{Overrides, Service};
use crate::config::{Config, Role, SttProtocol, SttSection, template};
use crate::config_store::{self, NewProvider, write_atomic};
use crate::endpoint::discovery;
use crate::hosted;
use crate::hub::Reach;
use crate::mcp::{McpSession, stdio_proxy};
use crate::overrides;
use crate::paths::{Paths, default_config_dir};
use crate::run_example;
use crate::secrets::{self, KeyStore, OsKeyStore, Secret};
use crate::security;
#[cfg(not(windows))]
use crate::service;
use crate::stt::{self, SttRouter};
use crate::tray;
use crate::update;
use crate::video;
use crate::voice::{self, Speaker, TtsProtocol, TtsSection};
#[cfg(windows)]
use crate::{autostart, instance, platform};

#[derive(Parser)]
#[command(
    name = "vr-lobby-bridge",
    version = crate::VERSION,
    about = "The VR lobby's local bridge"
)]
pub struct Cli {
    /// Where config.toml, the token and the logs are.
    #[arg(long, global = true, env = crate::paths::CONFIG_DIR_ENV)]
    pub config_dir: Option<PathBuf>,
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand)]
pub enum Command {
    /// Run the VR node: /v2/page for the lobby page and /mcp for agents.
    Serve {
        /// Also speak MCP on stdin/stdout, for an agent that starts the bridge itself; the
        /// bridge stops when that agent leaves.
        #[arg(long)]
        stdio: bool,
        /// Instead of node.bind.
        #[arg(long)]
        bind: Option<String>,
        /// A lobby page that may connect, beside the configured ones. Repeat for several.
        #[arg(long = "origin")]
        origins: Vec<String>,
    },
    /// Run agents and write down speech for a VR node on another computer.
    Endpoint {
        /// Instead of endpoint.bind.
        #[arg(long)]
        bind: Option<String>,
    },
    /// Run the bridge with an icon in the tray or menu bar.
    Tray {
        /// Instead of `role` of config.toml.
        #[arg(long, value_parser = ["node", "endpoint"])]
        mode: Option<String>,
        /// Wait for the tray that runs to end, and take its place.
        #[arg(long, hide = true)]
        replace: bool,
    },
    /// Keep the bridge running: a user service (launchd or systemd), or the tray at login on
    /// Windows.
    #[command(subcommand)]
    Service(ServiceCommand),
    /// Pass MCP on between stdin/stdout and a running bridge.
    McpStdio {
        #[arg(long)]
        url: String,
    },
    /// Carry out Agent World example files against a running bridge.
    RunExample {
        #[arg(required = true)]
        files: Vec<PathBuf>,
        /// The bridge's /mcp; by default the one of this computer's configuration.
        #[arg(long)]
        url: Option<String>,
    },
    /// Try a speech backend with a recording.
    SttCheck(SttCheck),
    /// Try a text-to-speech backend with a sentence.
    TtsCheck(TtsCheck),
    /// Print the pairing link to this terminal (never to a log or a pipe).
    Pair {
        /// Make a new token: pages paired before have to be paired again.
        #[arg(long)]
        new_token: bool,
    },
    /// Seed, check, locate or edit config.toml.
    #[command(subcommand)]
    Config(ConfigCommand),
    /// Scripts of extensions that wait for your approval, and approving one.
    #[command(subcommand)]
    Scripts(crate::ext::approve::ScriptsCommand),
    /// The shared pack that is published with the lobby page: check a folder before it is.
    #[command(subcommand)]
    Pack(crate::ext::pack::check::PackCommand),
    /// Manage the ACP providers in config.toml.
    #[command(subcommand)]
    Providers(ProviderCommand),
    /// The video sources of config.toml, and their pairing with Sunshine or Apollo.
    #[command(subcommand)]
    Video(VideoCommand),
    /// Put a secret into the OS credential store.
    #[command(subcommand)]
    Secret(SecretCommand),
    /// Install the newest signed release over this program.
    Update {
        /// Only say whether there is one.
        #[arg(long)]
        check: bool,
    },
}

#[derive(clap::Args)]
pub struct SttCheck {
    /// A server (ws://, tcp://, http://), a command with {file}, or `config` for [stt] of
    /// config.toml.
    pub target: String,
    /// A WAV file of 16-bit mono PCM.
    pub wav: PathBuf,
    /// deepgram, openai-realtime, openai-batch, wyoming or cmd; by default told from the target.
    #[arg(long)]
    pub protocol: Option<String>,
    /// ga, beta or vllm, for openai-realtime.
    #[arg(long)]
    pub dialect: Option<String>,
    #[arg(long)]
    pub model: Option<String>,
    #[arg(long)]
    pub language: Option<String>,
    /// keyring:<name>, file:<path> or env:<VAR>.
    #[arg(long)]
    pub secret_ref: Option<String>,
    /// Send the recording at once, not as fast as it was spoken.
    #[arg(long)]
    pub fast: bool,
}

#[derive(clap::Args)]
pub struct TtsCheck {
    /// A server (tcp://, http://), a command with {file}, or `config` for [tts] of config.toml.
    pub target: String,
    /// What to say.
    pub text: String,
    /// openai, wyoming or cmd; by default told from the target.
    #[arg(long)]
    pub protocol: Option<String>,
    #[arg(long)]
    pub voice: Option<String>,
    #[arg(long)]
    pub model: Option<String>,
    /// keyring:<name>, file:<path> or env:<VAR>.
    #[arg(long)]
    pub secret_ref: Option<String>,
    /// Where the sound is written; without it, it is only described.
    #[arg(long)]
    pub out: Option<PathBuf>,
}

/// The `[stt]` that `stt-check` tries.
fn stt_section(paths: &Paths, check: &SttCheck) -> Result<SttSection> {
    if check.target == "config" {
        return Config::load(paths)?
            .stt
            .ok_or_else(|| anyhow!("config.toml has no [stt]"));
    }
    let named = |name: &str, value: &str| {
        anyhow!("--{name} \"{value}\" is not one of the choices; see --help")
    };
    let target = check.target.as_str();
    let guess = match target.split_once("://") {
        Some(("ws" | "wss", rest)) if rest.contains("/realtime") => "openai-realtime",
        Some(("ws" | "wss", _)) => "deepgram",
        Some(("tcp", _)) => "wyoming",
        Some(("http" | "https", _)) => "openai-batch",
        _ => "cmd",
    };
    let protocol = check.protocol.as_deref().unwrap_or(guess);
    let protocol: SttProtocol =
        serde_json::from_value(protocol.into()).map_err(|_| named("protocol", protocol))?;
    let dialect = match &check.dialect {
        Some(d) => serde_json::from_value(d.as_str().into()).map_err(|_| named("dialect", d))?,
        None => Default::default(),
    };
    let cmd = protocol == SttProtocol::Cmd;
    let section = SttSection {
        protocol,
        url: (!cmd).then(|| target.to_owned()),
        cmd: cmd.then(|| target.to_owned()),
        secret_ref: check.secret_ref.clone(),
        model: check.model.clone(),
        language: check.language.clone(),
        dialect,
        sample_rate: None,
        partials: None,
    };
    section.check()?;
    Ok(section)
}

/// The `[tts]` that `tts-check` tries, and the configuration's secrets to keep from a program.
fn tts_section(paths: &Paths, check: &TtsCheck) -> Result<(TtsSection, Vec<String>)> {
    if check.target == "config" {
        let config = Config::load(paths)?;
        let strip = config.secret_env_names();
        let mut section = config
            .tts
            .ok_or_else(|| anyhow!("config.toml has no [tts]"))?;
        if let Some(voice) = &check.voice {
            section.voice = Some(voice.clone());
        }
        return Ok((section, strip));
    }
    let target = check.target.as_str();
    let guess = match target.split_once("://") {
        Some(("tcp", _)) => "wyoming",
        Some(("http" | "https", _)) => "openai",
        _ => "cmd",
    };
    let protocol = check.protocol.as_deref().unwrap_or(guess);
    let protocol: TtsProtocol = serde_json::from_value(protocol.into())
        .map_err(|_| anyhow!("--protocol \"{protocol}\" is not one of the choices; see --help"))?;
    let cmd = protocol == TtsProtocol::Cmd;
    let section = TtsSection {
        protocol,
        url: (!cmd).then(|| target.to_owned()),
        cmd: cmd.then(|| target.to_owned()),
        secret_ref: check.secret_ref.clone(),
        model: check.model.clone(),
        voice: check.voice.clone(),
        voices: None,
    };
    section.check()?;
    Ok((section, Vec::new()))
}

/// One sentence through a backend, the way what an agent says goes.
fn tts_check(paths: &Paths, check: &TtsCheck) -> Result<()> {
    let (section, strip) = tts_section(paths, check)?;
    let speaker =
        Speaker::new(&section, strip, paths, &OsKeyStore).map_err(|e| anyhow!("voice: {e}"))?;
    println!("{}", speaker.about());
    let words = voice::spoken_text(&check.text);
    if words.is_empty() {
        bail!("there is nothing to say in that text");
    }
    let started = std::time::Instant::now();
    let sound = runtime()?
        .block_on(speaker.synthesize(&words, speaker.usual()))
        .map_err(|e| anyhow!(e))?;
    println!(
        "{} bytes of {} in {:.2}s",
        sound.audio.len(),
        sound.mime,
        started.elapsed().as_secs_f64()
    );
    if let Some(out) = &check.out {
        std::fs::write(out, &sound.audio)
            .with_context(|| format!("cannot write {}", out.display()))?;
    }
    Ok(())
}

fn stt_check(paths: &Paths, check: &SttCheck) -> Result<()> {
    let section = stt_section(paths, check)?;
    let router =
        SttRouter::new(&section, paths, &OsKeyStore).map_err(|e| anyhow!("speech: {e}"))?;
    let file = std::fs::read(&check.wav)
        .with_context(|| format!("cannot read {}", check.wav.display()))?;
    let pcm = stt::audio::read_wav(&file).map_err(|e| anyhow!("{}: {e}", check.wav.display()))?;
    println!("{}", router.about());
    runtime()?
        .block_on(stt::check(router, pcm, check.fast))
        .map_err(|e| anyhow!(e))
}

#[derive(Subcommand)]
pub enum ConfigCommand {
    Init {
        /// `node` (the VR computer) or `endpoint` (a computer that runs agents for it).
        #[arg(long, default_value = "node")]
        role: String,
    },
    Check,
    Path,
    Edit,
}

#[derive(Subcommand)]
pub enum VideoCommand {
    /// The sources of config.toml.
    List,
    /// Ask a source's host what it is.
    Info {
        id: String,
    },
    /// Pair with a source's host: enter the PIN that is shown in the host's web page.
    Pair {
        id: String,
    },
    /// The apps a source's host offers.
    Apps {
        id: String,
    },
    /// Have the running node start a source, watched or not.
    Start {
        id: String,
    },
    Stop {
        id: String,
    },
    /// What the running node's sources do.
    Status,
}

#[derive(Subcommand)]
pub enum ServiceCommand {
    Install,
    Uninstall,
    Status,
    Restart,
}

#[derive(Subcommand)]
pub enum ProviderCommand {
    List,
    /// Listen for endpoints on this network.
    Discover,
    Add {
        id: String,
        #[arg(long)]
        name: Option<String>,
        /// A catalog name or a launch command.
        #[arg(long)]
        command: Option<String>,
        /// ws://host:47820 of a vr-lobby-bridge endpoint.
        #[arg(long)]
        endpoint: Option<String>,
        /// A server that speaks ACP over HTTP or WebSocket.
        #[arg(long)]
        url: Option<String>,
        /// With --endpoint: the agent's id there.
        #[arg(long)]
        agent: Option<String>,
        /// keyring:<name>, file:<path> or env:<VAR>.
        #[arg(long)]
        secret_ref: Option<String>,
    },
    Remove {
        id: String,
    },
    /// Start a provider's agent once and report whether it is ready.
    Test {
        id: String,
    },
    Default {
        id: String,
    },
}

#[derive(Subcommand)]
pub enum SecretCommand {
    /// Read the value from this terminal (not shown) or from stdin.
    Set { name: String },
    /// Make a random one, store it and print it.
    New { name: String },
}

/// Starts a program that outlives this one. None of this command's pipes may stay open with it,
/// or whoever reads them waits until that program ends.
#[cfg(windows)]
fn start_to_stay(command: &mut std::process::Command) -> Result<()> {
    use std::process::Stdio;
    use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation};
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        // SAFETY: the handle is this process's own, or one the call refuses.
        unsafe { SetHandleInformation(GetStdHandle(which), HANDLE_FLAG_INHERIT, 0) };
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(())
}

/// `service` on Windows, where the tray started at login is what keeps the bridge running.
#[cfg(windows)]
fn windows_service(paths: &Paths, command: ServiceCommand) -> Result<String> {
    let running = instance::running(&paths.dir);
    Ok(match command {
        ServiceCommand::Install => {
            let role = Config::load(paths)?.role;
            autostart::enable(paths, Some(role))?;
            if !running {
                start_to_stay(
                    std::process::Command::new(autostart::installed_tray()?)
                        .arg("--config-dir")
                        .arg(std::path::absolute(&paths.dir)?),
                )?;
            }
            "installed: the tray runs, and starts when you log in".into()
        }
        ServiceCommand::Uninstall => {
            autostart::disable()?;
            if running {
                instance::send(&paths.dir, instance::Signal::Quit)?;
            }
            "uninstalled; the configuration and the programs stay".into()
        }
        ServiceCommand::Status => format!(
            "{}, {}",
            if autostart::is_enabled() {
                "installed"
            } else {
                "not installed"
            },
            if running { "running" } else { "not running" }
        ),
        ServiceCommand::Restart => {
            if !running {
                bail!("the tray does not run");
            }
            instance::send(&paths.dir, instance::Signal::Restart)?;
            "asked the tray to restart".into()
        }
    })
}

/// `vr-lobby-bridge-tray`: the `tray` command, without a console to complain on.
pub fn tray_main() -> ExitCode {
    let mut args = std::env::args_os();
    let program = args.next().unwrap_or_default();
    let cli = Cli::try_parse_from(
        std::iter::once(program)
            .chain(std::iter::once("tray".into()))
            .chain(args),
    );
    match cli.map_err(anyhow::Error::from).and_then(run) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("vr-lobby-bridge-tray: {error:#}");
            #[cfg(windows)]
            {
                platform::notify("VR lobby bridge", &format!("{error:#}"));
                // Time to read it: the box goes with the process.
                std::thread::sleep(Duration::from_secs(30));
            }
            ExitCode::FAILURE
        }
    }
}

pub fn main() -> ExitCode {
    let cli = Cli::parse();
    match run(cli) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("vr-lobby-bridge: {error:#}");
            ExitCode::FAILURE
        }
    }
}

fn paths(dir: Option<PathBuf>) -> Result<Paths> {
    dir.or_else(default_config_dir)
        .map(Paths::new)
        .ok_or_else(|| anyhow!("no home directory to keep the configuration in; give --config-dir"))
}

fn read_config_text(paths: &Paths) -> Result<String> {
    match std::fs::read_to_string(paths.config()) {
        Ok(text) => Ok(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(template(Role::Node)),
        Err(e) => Err(e).with_context(|| format!("cannot read {}", paths.config().display())),
    }
}

/// Writes `text` when it is a valid configuration.
fn save_config(paths: &Paths, text: &str) -> Result<()> {
    Config::parse(text)?;
    write_atomic(&paths.config(), text.as_bytes())?;
    Ok(())
}

fn run(cli: Cli) -> Result<()> {
    // Takes no configuration: it runs wherever an agent starts it.
    if let Command::McpStdio { url } = &cli.command {
        crate::logging::init_console();
        let query = std::env::var(stdio_proxy::QUERY_ENV).ok();
        let address = stdio_proxy::address(url, query.as_deref())?;
        return block_on_then_leave(stdio_proxy::run(address));
    }
    let paths = paths(cli.config_dir)?;
    if let Command::Tray { mode, replace } = &cli.command {
        let role = mode.as_deref().map(|m| {
            if m == "endpoint" {
                Role::Endpoint
            } else {
                Role::Node
            }
        });
        return tray::run(paths, role, *replace);
    }
    if let Command::Endpoint { bind } = &cli.command {
        let _logs = crate::logging::init_service(&paths);
        update::clean_up();
        return block_on_then_leave(endpoint_mode(paths.clone(), bind.clone()));
    }
    if let Command::Serve {
        stdio,
        bind,
        origins,
    } = cli.command
    {
        let _logs = crate::logging::init_service(&paths);
        update::clean_up();
        return block_on_then_leave(serve(paths, stdio, bind, origins));
    }
    crate::logging::init_console();
    match cli.command {
        Command::Serve { .. }
        | Command::McpStdio { .. }
        | Command::Endpoint { .. }
        | Command::Tray { .. } => {
            unreachable!("handled above")
        }
        Command::Service(command) => {
            #[cfg(windows)]
            let said = windows_service(&paths, command)?;
            #[cfg(not(windows))]
            let said = match command {
                ServiceCommand::Install => {
                    let run = match Config::load(&paths)?.role {
                        Role::Node => "serve",
                        Role::Endpoint => "endpoint",
                    };
                    service::install(&paths, run)?
                }
                ServiceCommand::Uninstall => service::uninstall()?,
                ServiceCommand::Status => service::status()?,
                ServiceCommand::Restart => service::restart()?,
            };
            println!("{said}");
            Ok(())
        }
        Command::RunExample { files, url } => {
            let url = match url {
                Some(url) => url,
                None => format!(
                    "http://127.0.0.1:{}{MCP_PATH}",
                    node_port(&Config::load(&paths)?)
                ),
            };
            runtime()?.block_on(async {
                let client = run_example::connect(&url).await?;
                for file in &files {
                    run_example::run(&client, file).await?;
                }
                client.cancel().await?;
                Ok(())
            })
        }
        Command::SttCheck(check) => stt_check(&paths, &check),
        Command::TtsCheck(check) => tts_check(&paths, &check),
        Command::Pair { new_token } => pair(&paths, new_token),
        Command::Config(command) => config(&paths, command),
        Command::Scripts(command) => crate::ext::approve::run(&paths, command),
        Command::Pack(command) => crate::ext::pack::check::run(command),
        Command::Providers(command) => providers(&paths, command),
        Command::Secret(command) => secret(command),
        Command::Video(command) => video_command(&paths, command),
        Command::Update { check } => update_command(check),
    }
}

/// For a command that reads stdin: tokio reads it on a thread that cannot be interrupted, and
/// the program must not wait for that thread when it is done.
fn block_on_then_leave(work: impl Future<Output = Result<()>>) -> Result<()> {
    let runtime = runtime()?;
    let result = runtime.block_on(work);
    runtime.shutdown_background();
    result
}

fn runtime() -> Result<tokio::runtime::Runtime> {
    Ok(tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?)
}

fn node_port(config: &Config) -> u16 {
    config
        .node
        .bind
        .rsplit_once(':')
        .and_then(|(_, p)| p.parse().ok())
        .unwrap_or(vr_lobby_bridge_proto::DEFAULT_NODE_PORT)
}

/// Resolves when the process is asked to stop.
pub(crate) async fn stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = terminate.recv() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

async fn serve(
    paths: Paths,
    stdio: bool,
    bind: Option<String>,
    origins: Vec<String>,
) -> Result<()> {
    let overrides = Overrides { bind, origins };
    let mut service = Service::start(paths, Some(Role::Node), overrides).await?;
    let reload_asked = service.reload_asked();
    tracing::info!("pair a lobby page with `vr-lobby-bridge pair`");
    if stdio {
        let hub = service.hub().ok_or_else(|| anyhow!("no VR node runs"))?;
        let agent = McpSession::new(hub, Reach::Stdio)
            .serve(rmcp::transport::stdio())
            .await
            .context("the agent on stdin did not start an MCP session")?;
        // The agent that started the bridge is gone when its end of the pipe closes.
        let ended = async {
            tokio::select! {
                _ = agent.waiting() => {}
                () = stop_signal() => {}
            }
        };
        reload_until(&mut service, &reload_asked, ended).await;
    } else {
        reload_until(&mut service, &reload_asked, stop_signal()).await;
    }
    tracing::info!("stopping");
    service.stop().await;
    Ok(())
}

/// Runs until `ended`, reading the configuration again whenever the page asks for it.
async fn reload_until(service: &mut Service, asked: &Notify, ended: impl Future<Output = ()>) {
    tokio::pin!(ended);
    loop {
        tokio::select! {
            () = &mut ended => return,
            () = asked.notified() => {
                if let Err(error) = service.reload().await {
                    tracing::warn!("config.toml was not taken: {error:#}");
                }
            }
        }
    }
}

async fn endpoint_mode(paths: Paths, bind: Option<String>) -> Result<()> {
    let overrides = Overrides {
        bind,
        ..Overrides::default()
    };
    let service = Service::start(paths, Some(Role::Endpoint), overrides).await?;
    stop_signal().await;
    tracing::info!("stopping");
    service.stop().await;
    Ok(())
}

fn pair(paths: &Paths, new_token: bool) -> Result<()> {
    if !std::io::stdout().is_terminal() {
        bail!("the pairing link is only printed to a terminal, so that it lands in no file or log");
    }
    let config = Config::load(paths)?;
    let token = security::load_token(paths, new_token)?;
    let port = node_port(&config);
    println!("Open one of these on this computer to pair the lobby page with the bridge:\n");
    for page in config.pages() {
        println!("  {}", security::pairing_link(&page.page, port, &token));
    }
    Ok(())
}

fn config(paths: &Paths, command: ConfigCommand) -> Result<()> {
    match command {
        ConfigCommand::Init { role } => {
            let role = match role.as_str() {
                "node" => Role::Node,
                "endpoint" => Role::Endpoint,
                other => bail!("--role is node or endpoint, not \"{other}\""),
            };
            if paths.config().exists() {
                bail!("{} is there already", paths.config().display());
            }
            save_config(paths, &template(role))?;
            println!("{}", paths.config().display());
        }
        ConfigCommand::Check => {
            let (mut used, mut wrong) = overrides::check(&paths.overrides());
            let pack = crate::ext::pack::Setting::configured(paths);
            let loaded = crate::ext::load(paths, &pack);
            used.extend(loaded.used.iter().cloned());
            wrong.extend(loaded.wrong.iter().cloned());
            if loaded.wrong.is_empty() && paths.overrides().join(overrides::TOOLS_FILE).exists() {
                used.push(format!("{}/{}", overrides::DIR, overrides::TOOLS_FILE));
            }
            // First, and also when something else is wrong: these are waiting for an answer.
            for blocked in &loaded.blocked {
                println!("needs your approval: {}", blocked.line());
            }
            let status = crate::ext::pack::Status::read(paths);
            for line in crate::ext::pack::report(&pack, loaded.pack.as_ref(), &status) {
                println!("{line}");
            }
            if !wrong.is_empty() {
                bail!("{}", wrong.join("\n"));
            }
            let config = Config::load(paths)?;
            for file in used {
                println!("in use: {file}");
            }
            for note in loaded.unsandboxed.iter().chain(&loaded.notes) {
                println!("note: {note}");
            }
            println!(
                "ok: {} providers, {} agents, {}",
                config.providers.len(),
                config.agents.len(),
                paths.config().display()
            );
        }
        ConfigCommand::Path => println!("{}", paths.config().display()),
        ConfigCommand::Edit => {
            if !paths.config().exists() {
                save_config(paths, &template(Role::Node))?;
            }
            crate::platform::open_in_editor(&paths.config(), std::io::stdin().is_terminal())?;
        }
    }
    Ok(())
}

fn providers(paths: &Paths, command: ProviderCommand) -> Result<()> {
    let edited = match command {
        ProviderCommand::List => {
            let config = Config::load(paths)?;
            let first = config.first_provider().map(|p| p.id.clone());
            for p in &config.providers {
                let target = p
                    .command
                    .clone()
                    .or_else(|| {
                        p.endpoint
                            .as_ref()
                            .map(|e| format!("{e} ({})", p.agent.as_deref().unwrap_or_default()))
                    })
                    .or_else(|| p.url.clone())
                    .unwrap_or_default();
                let mark = if Some(&p.id) == first.as_ref() {
                    "*"
                } else {
                    " "
                };
                println!("{mark} {:<20} {:<24} {target}", p.id, p.display_name());
            }
            if config.providers.is_empty() {
                println!(
                    "no providers; add one with `vr-lobby-bridge providers add <id> --command <agent>`"
                );
            }
            return Ok(());
        }
        ProviderCommand::Add {
            id,
            name,
            command,
            endpoint,
            url,
            agent,
            secret_ref,
        } => config_store::add_provider(
            &read_config_text(paths)?,
            &NewProvider {
                id: &id,
                name: name.as_deref(),
                command: command.as_deref(),
                endpoint: endpoint.as_deref(),
                url: url.as_deref(),
                agent: agent.as_deref(),
                secret_ref: secret_ref.as_deref(),
            },
        ),
        ProviderCommand::Test { id } => return test_provider(paths, &id),
        ProviderCommand::Discover => {
            let found =
                discovery::browse(Duration::from_secs(3)).map_err(|e| anyhow!("mDNS: {e}"))?;
            if found.is_empty() {
                println!("no endpoint was heard on this network");
            }
            for endpoint in found {
                let now: Vec<String> = endpoint.addresses.iter().map(ToString::to_string).collect();
                println!(
                    "{:<24} {}   (now {})",
                    endpoint.name,
                    endpoint.url,
                    now.join(", ")
                );
            }
            return Ok(());
        }
        ProviderCommand::Remove { id } => {
            config_store::remove_provider(&read_config_text(paths)?, &id)
        }
        ProviderCommand::Default { id } => {
            config_store::set_default_provider(&read_config_text(paths)?, &id)
        }
    };
    save_config(paths, &edited.map_err(|e| anyhow!(e))?)
}

fn test_provider(paths: &Paths, id: &str) -> Result<()> {
    let config = Config::load(paths)?;
    // No agent is given a way to the room's tools here, so the port does not matter.
    let setup =
        hosted::setup(&config, paths, 0)?.ok_or_else(|| anyhow!("config.toml has no providers"))?;
    let agent = runtime()?
        .block_on(hosted::test_provider(setup, id))
        .map_err(|e| anyhow!("{}: {}", e.code, e.message))?;
    println!("ready: {}", agent.name);
    if let Some(mode) = &agent.mode {
        println!("  mode:   {mode}");
    }
    for (what, selector) in [("model", &agent.model), ("effort", &agent.effort)] {
        if let Some(selector) = selector {
            println!(
                "  {what}: {} ({} to choose from)",
                selector.current,
                selector.options.len()
            );
        }
    }
    Ok(())
}

fn video_command(paths: &Paths, command: VideoCommand) -> Result<()> {
    let config = Config::load(paths)?;
    let host_of = |id: &str| {
        config
            .video
            .sources
            .iter()
            .find(|s| s.id == id)
            .map(|s| s.host.clone())
            .ok_or_else(|| anyhow!("config.toml has no video source \"{id}\""))
    };
    let (what, id) = match &command {
        VideoCommand::List => {
            for s in &config.video.sources {
                println!(
                    "{:<20} {:<28} {}x{}@{} \"{}\"",
                    s.id, s.host, s.width, s.height, s.fps, s.app
                );
            }
            if config.video.sources.is_empty() {
                println!("no sources; add a [[video.sources]] to config.toml");
            }
            return Ok(());
        }
        VideoCommand::Start { id } => return ask_node(&config, Some((id, "start"))),
        VideoCommand::Stop { id } => return ask_node(&config, Some((id, "stop"))),
        VideoCommand::Status => return ask_node(&config, None),
        VideoCommand::Info { id } => ("info", id),
        VideoCommand::Pair { id } => ("pair", id),
        VideoCommand::Apps { id } => ("apps", id),
    };
    let host = host_of(id)?;
    let program = video::sidecar::program();
    let identities = paths.dir.join("moonlight");
    let done = runtime()?.block_on(video::sidecar::run_in_terminal(
        &program,
        &identities,
        what,
        &host,
    ))?;
    if !done {
        bail!("{what} failed");
    }
    Ok(())
}

/// Starts or stops a source of the node that runs, and prints what its sources do.
fn ask_node(config: &Config, action: Option<(&str, &str)>) -> Result<()> {
    crate::init_tls();
    let base = format!("http://127.0.0.1:{}/v2/video", node_port(config));
    let listed: serde_json::Value = runtime()?.block_on(async {
        let client = reqwest::Client::new();
        let request = match action {
            Some((id, action)) => client.post(format!("{base}/{id}/{action}")),
            None => client.get(&base),
        };
        let answer = request
            .send()
            .await
            .context("no node answers on this computer")?;
        let ok = answer.status().is_success();
        let body: serde_json::Value = answer.json().await?;
        if !ok {
            bail!("{}", body["error"]["message"].as_str().unwrap_or("refused"));
        }
        Ok(body)
    })?;
    for source in listed.as_array().into_iter().flatten() {
        println!(
            "{:<20} {}",
            source["id"].as_str().unwrap_or_default(),
            source["state"].as_str().unwrap_or_default()
        );
    }
    Ok(())
}

fn update_command(check_only: bool) -> Result<()> {
    if check_only {
        match update::check()? {
            update::Check::UpToDate => println!("{} is the newest", crate::VERSION),
            update::Check::Available(version) => {
                println!("{version} is available; this is {}", crate::VERSION);
            }
        }
        return Ok(());
    }
    match update::install()? {
        update::Outcome::UpToDate => println!("{} is the newest", crate::VERSION),
        update::Outcome::Installed { version, files } => {
            println!("installed {version}:");
            for file in files {
                println!("  {}", file.display());
            }
            println!(
                "what runs is still {}: restart it (`vr-lobby-bridge service restart`, or Restart in the tray)",
                crate::VERSION
            );
        }
    }
    Ok(())
}

fn secret(command: SecretCommand) -> Result<()> {
    match command {
        SecretCommand::Set { name } => {
            let value = if std::io::stdin().is_terminal() {
                rpassword::prompt_password(format!("value of {name}: "))?
            } else {
                let mut value = String::new();
                std::io::stdin()
                    .take(64 * 1024)
                    .read_to_string(&mut value)?;
                value
            };
            let value = secrets::cleaned(&value);
            if value.is_empty() {
                bail!("nothing was given");
            }
            OsKeyStore
                .set(&name, &Secret::new(value))
                .map_err(|e| anyhow!(e))?;
            println!("stored; use it as secret_ref = \"keyring:{name}\"");
        }
        SecretCommand::New { name } => {
            if !std::io::stdout().is_terminal() {
                bail!("a new secret is only printed to a terminal");
            }
            let value = security::new_token()?;
            OsKeyStore.set(&name, &value).map_err(|e| anyhow!(e))?;
            println!("{}", value.expose());
        }
    }
    Ok(())
}
