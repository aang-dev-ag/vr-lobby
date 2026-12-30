//! The running bridge, node or endpoint, as `serve`, `endpoint` and the tray run it: started from
//! the configuration, and reloaded from it without restarting what did not change.

use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::{Context, Result, anyhow, bail};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;
use tokio_rustls::TlsAcceptor;
use vr_lobby_bridge_proto::MCP_PATH;
use vr_lobby_bridge_proto::video::StreamState;

use crate::config::{Config, Role};
use crate::endpoint::agents::Agents;
use crate::endpoint::{self, Endpoint, EndpointOptions, discovery, resolver};
use crate::hosted;
use crate::hosted::Stage;
use crate::http::{self, Node, NodeOptions};
use crate::hub::Hub;
use crate::paths::Paths;
use crate::persona::Personas;
use crate::secrets::{self, OsKeyStore, Secret, SecretRef};
use crate::security;
use crate::stt::SttRouter;
use crate::tls;
use crate::video::{self, Forwarder, VideoOptions};
use crate::voice::Speaker;

/// What the command line says instead of the configuration.
#[derive(Debug, Clone, Default)]
pub struct Overrides {
    pub bind: Option<String>,
    /// Lobby pages that may connect, beside the configured ones.
    pub origins: Vec<String>,
}

/// What a reload did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reloaded {
    Unchanged,
    /// Took effect; connections stayed.
    Applied,
    /// The listening address, token or certificate changed: clients connect again.
    Restarted,
}

/// What the tray shows, the worst first.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord)]
pub enum Badge {
    #[default]
    Idle,
    Paired,
    /// Video is being forwarded.
    Video,
    Working,
    WaitingPermission,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Status {
    pub badge: Badge,
    pub text: String,
}

/// What a listener is bound with: any change of it means listening anew.
#[derive(Clone, PartialEq, Eq)]
struct Listen {
    bind: SocketAddr,
    /// Of the token and the certificate files.
    keys: [u8; 32],
}

fn listen_key(bind: SocketAddr, token: &Secret, files: &[Vec<u8>]) -> Listen {
    let mut hash = Sha256::new();
    for part in std::iter::once(token.expose().as_bytes()).chain(files.iter().map(Vec::as_slice)) {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part);
    }
    Listen {
        bind,
        keys: hash.finalize().into(),
    }
}

/// The certificate of `[node]` or `[endpoint]`, and its files' bytes.
fn certificate(
    paths: &Paths,
    cert: &str,
    key: &str,
) -> Result<(Option<TlsAcceptor>, Vec<Vec<u8>>)> {
    if cert.is_empty() {
        return Ok((None, Vec::new()));
    }
    let (cert, key) = (paths.resolve(cert), paths.resolve(key));
    let files = [&cert, &key]
        .into_iter()
        .map(|f| std::fs::read(f).with_context(|| format!("cannot read {}", f.display())))
        .collect::<Result<Vec<_>>>()?;
    let acceptor = tls::acceptor(&cert, &key).map_err(|e| anyhow!(e))?;
    Ok((Some(acceptor), files))
}

/// The speech backend of `[stt]`, if there is one.
fn speech(config: &Config, paths: &Paths) -> Result<Option<Arc<SttRouter>>> {
    let Some(section) = &config.stt else {
        return Ok(None);
    };
    let stt = SttRouter::new(section, paths, &OsKeyStore).map_err(|e| anyhow!("speech: {e}"))?;
    tracing::info!("{}", stt.about());
    Ok(Some(stt))
}

/// The voice of `[tts]`, if there is one.
fn speaker(config: &Config, paths: &Paths) -> Result<Option<Arc<Speaker>>> {
    let Some(section) = &config.tts else {
        return Ok(None);
    };
    let speaker = Speaker::new(section, config.secret_env_names(), paths, &OsKeyStore)
        .map_err(|e| anyhow!("voice: {e}"))?;
    tracing::info!("{}", speaker.about());
    Ok(Some(speaker))
}

/// A node's settings, all of them checked.
struct NodePlan {
    listen: Listen,
    options: NodeOptions,
    speaker: Option<Arc<Speaker>>,
}

async fn node_plan(paths: &Paths, config: &Config, overrides: &Overrides) -> Result<NodePlan> {
    let bind = overrides.bind.as_deref().unwrap_or(&config.node.bind);
    let bind = tokio::net::lookup_host(bind)
        .await
        .ok()
        .and_then(|mut found| found.next())
        .ok_or_else(|| {
            anyhow!("\"{bind}\" is not an address to listen on, like 127.0.0.1:47810")
        })?;
    if !bind.ip().is_loopback() && !config.node.allow_native_client {
        bail!(
            "{bind} is reachable from other computers, which only node.allow_native_client is for; bind 127.0.0.1 otherwise"
        );
    }
    let mut origins: Vec<String> = config.pages().into_iter().map(|p| p.origin).collect();
    for origin in &overrides.origins {
        let page = security::parse_page(origin).map_err(|why| anyhow!("--origin {why}"))?;
        origins.push(page.origin);
    }
    let token = security::load_token(paths, false)?;
    let (tls, files) = certificate(paths, &config.node.tls_cert, &config.node.tls_key)?;
    Ok(NodePlan {
        speaker: speaker(config, paths)?,
        listen: listen_key(bind, &token, &files),
        options: NodeOptions {
            bind,
            token,
            origins,
            allow_native_client: config.node.allow_native_client,
            stt: speech(config, paths)?,
            tls,
            video: config.features.video_forwarder.then(|| VideoOptions {
                sources: config.video.sources.clone(),
                program: video::sidecar::program(),
                identities: paths.dir.join("moonlight"),
            }),
        },
    })
}

/// What of the configuration the hosted agent is made from: it is started anew only when this
/// changes, as that ends its conversations' processes.
fn hosted_inputs(config: &Config) -> impl PartialEq + '_ {
    // Which variables hold secrets: no agent may be given them.
    let mut secrets = config.secret_env_names();
    secrets.sort_unstable();
    (
        secrets,
        config.providers.is_empty(),
        &config.default_provider,
        &config.node.projects,
        &config.node.workspace,
        config.node.slot_idle_timeout_min,
        config.features.claude_desktop_handoff,
        config.stt.as_ref().and_then(|s| s.secret_ref.as_ref()),
        config.tts.as_ref().and_then(|t| t.secret_ref.as_ref()),
        &config.endpoint.secret_ref,
    )
}

struct NodeRun {
    node: Node,
    stage: Arc<Stage>,
    listen: Listen,
}

/// The workspace and configured project folders that local link reader panels may read.
fn link_roots(config: &Config, paths: &Paths) -> Vec<std::path::PathBuf> {
    std::iter::once(config.workspace(paths))
        .chain(config.projects(paths))
        .filter(|dir| dir.is_dir())
        .map(|dir| std::fs::canonicalize(&dir).unwrap_or(dir))
        .collect()
}

async fn start_node(
    paths: &Paths,
    config: &Config,
    overrides: &Overrides,
    reload_asked: &Arc<Notify>,
) -> Result<NodeRun> {
    let NodePlan {
        listen,
        options,
        speaker,
    } = node_plan(paths, config, overrides).await?;
    let bind = options.bind;
    let hub = Arc::new(Hub::default());
    hub.behaviors.keep_in(paths.dir.join("behaviors"));
    // Before the files are first read: what they hold back is asked about in the lobby.
    crate::ext::ask::watch(&hub);
    hub.ext
        .set_pack(crate::ext::pack::Setting::of(&config.pack));
    // The pack that is kept on this computer, if any: the site is asked later, by a task of
    // its own, so that neither the start nor a page waits for the network.
    hub.ext.keep_in(paths.clone());
    crate::ext::pack::fetch::say_at_start(&hub);
    hub.voices.set_speaker(speaker);
    hub.settings.keep_in(paths.clone(), reload_asked.clone());
    hub.set_link_roots(link_roots(config, paths));
    let node = http::start(hub, options).await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::AddrInUse {
            anyhow!(
                "{bind} is taken, probably by a bridge that is already running. Agents can share that one at http://127.0.0.1:{}{MCP_PATH}, or choose another address with --bind",
                bind.port()
            )
        } else {
            anyhow!("cannot listen on {bind}: {e}")
        }
    })?;
    tracing::info!(
        "lobby bridge for agents: http://127.0.0.1:{}{MCP_PATH}",
        node.addr.port()
    );
    let stage = Stage::new(node.hub.clone(), node.tunnelled_tools());
    Personas::configure(&node.hub, config, paths);
    let setup = match hosted::setup(config, paths, node.addr.port()) {
        Ok(setup) => setup,
        Err(error) => {
            tracing::error!(%error, "the hosted agent cannot be set up; the room's tools still work");
            None
        }
    };
    stage.set_base(setup, false).await;
    Ok(NodeRun {
        node,
        stage,
        listen,
    })
}

async fn reload_node(
    run: &mut NodeRun,
    paths: &Paths,
    old: &Config,
    new: &Config,
    plan: NodePlan,
) -> Result<Reloaded> {
    let mut changed_hosted = hosted_inputs(old) != hosted_inputs(new);
    // A change to providers that are not in use leaves the conversations be.
    if !changed_hosted && old.providers != new.providers {
        changed_hosted = !run.stage.update_providers(&new.providers);
    }
    // Before anything is changed, as it can fail.
    let setup = if changed_hosted {
        hosted::setup(new, paths, run.node.addr.port()).context("the hosted agent")?
    } else {
        None
    };
    let options = plan.options;
    run.node.reconfigure(
        options.origins,
        options.allow_native_client,
        options.stt,
        new.video.sources.clone(),
    );
    run.node.hub.voices.set_speaker(plan.speaker);
    crate::voice::tell(&run.node.hub);
    run.node.hub.set_link_roots(link_roots(new, paths));
    run.stage.set_auto_approve(new.node.auto_approve);
    // The owner's files are read with the configuration.
    run.node
        .hub
        .ext
        .set_pack(crate::ext::pack::Setting::of(&new.pack));
    run.node.hub.ext.reload();
    run.node.hub.pack.nudge();
    // A persona that runs ends with any change of what it is made of.
    let changed_offers = old.offers != new.offers
        || old.tts != new.tts
        || (!new.offers.is_empty() && old.providers != new.providers);
    if changed_hosted || changed_offers {
        Personas::configure(&run.node.hub, new, paths);
    }
    if changed_hosted {
        run.stage.set_base(setup, true).await;
    }
    Ok(Reloaded::Applied)
}

/// An endpoint's settings, all of them checked.
struct EndpointPlan {
    listen: Listen,
    options: EndpointOptions,
}

async fn endpoint_plan(
    paths: &Paths,
    config: &Config,
    overrides: &Overrides,
) -> Result<EndpointPlan> {
    let section = &config.endpoint;
    let bind = resolver::resolve_bind(overrides.bind.as_deref().unwrap_or(&section.bind))
        .await
        .map_err(|e| anyhow!("endpoint.bind: {e}"))?;
    let reference: SecretRef = section
        .secret_ref
        .parse()
        .map_err(|e: String| anyhow!("endpoint.secret_ref: {e}"))?;
    let token = secrets::resolve(&reference, paths, &OsKeyStore).map_err(|e| {
        anyhow!("endpoint.secret_ref: {e}. An endpoint serves nobody without a token; `vr-lobby-bridge secret new endpoint_token` makes and stores one")
    })?;
    if config.agents.is_empty() {
        tracing::warn!("config.toml has no [[agents]]: this endpoint only handles speech");
    }
    let agents = Agents {
        list: config.agents.clone(),
        paths: paths.clone(),
        extra_path: section
            .extra_path
            .iter()
            .map(|p| paths.resolve(p))
            .collect(),
        strip_env: config.secret_env_names(),
    };
    let (tls, files) = certificate(paths, &section.tls_cert, &section.tls_key)?;
    Ok(EndpointPlan {
        listen: listen_key(bind, &token, &files),
        options: EndpointOptions {
            bind,
            token,
            name: section.name.clone(),
            agents,
            stt: speech(config, paths)?,
            tts: speaker(config, paths)?,
            tls,
            shim: std::env::current_exe()?,
        },
    })
}

struct EndpointRun {
    endpoint: Endpoint,
    advertised: Option<discovery::Advertised>,
    listen: Listen,
    secure: bool,
}

fn advertise(config: &Config, addr: SocketAddr, secure: bool) -> Option<discovery::Advertised> {
    (config.endpoint.mdns && !addr.ip().is_loopback())
        .then(|| discovery::advertise(&config.endpoint.name, addr, secure))
        .and_then(|advertised| {
            advertised
                .inspect_err(|error| tracing::warn!(%error, "mDNS is not available"))
                .ok()
        })
}

async fn start_endpoint(
    paths: &Paths,
    config: &Config,
    overrides: &Overrides,
) -> Result<EndpointRun> {
    let EndpointPlan { listen, options } = endpoint_plan(paths, config, overrides).await?;
    let (bind, secure) = (options.bind, options.tls.is_some());
    let endpoint = endpoint::start(options)
        .await
        .map_err(|e| anyhow!("cannot listen on {bind}: {e}"))?;
    let scheme = if secure { "wss" } else { "ws" };
    tracing::info!("endpoint listening on {scheme}://{}", endpoint.addr);
    if !secure && !endpoint.addr.ip().is_loopback() {
        tracing::warn!(
            "without endpoint.tls_cert the token and what is said cross the network unencrypted; use it on a network you trust, or a Tailscale address"
        );
    }
    let advertised = advertise(config, endpoint.addr, secure);
    Ok(EndpointRun {
        endpoint,
        advertised,
        listen,
        secure,
    })
}

fn reload_endpoint(
    run: &mut EndpointRun,
    old: &Config,
    new: &Config,
    plan: EndpointPlan,
) -> Reloaded {
    let served = |c: &Config| {
        (
            c.endpoint.clone(),
            c.agents.clone(),
            c.stt.clone(),
            c.tts.clone(),
        )
    };
    if served(old) == served(new) {
        return Reloaded::Unchanged;
    }
    let options = plan.options;
    run.endpoint
        .reconfigure(options.name, options.agents, options.stt, options.tts);
    if (&old.endpoint.name, old.endpoint.mdns) != (&new.endpoint.name, new.endpoint.mdns) {
        // The old record goes first: it may have the same name.
        run.advertised = None;
        run.advertised = advertise(new, run.endpoint.addr, run.secure);
    }
    Reloaded::Applied
}

enum Run {
    Node(NodeRun),
    Endpoint(EndpointRun),
}

impl Run {
    async fn start(
        role: Role,
        paths: &Paths,
        config: &Config,
        overrides: &Overrides,
        reload_asked: &Arc<Notify>,
    ) -> Result<Self> {
        Ok(match role {
            Role::Node => Self::Node(start_node(paths, config, overrides, reload_asked).await?),
            Role::Endpoint => Self::Endpoint(start_endpoint(paths, config, overrides).await?),
        })
    }

    async fn stop(self) {
        match self {
            Self::Node(run) => {
                run.node.hub.voices.set_speaker(None);
                run.node.hub.ext.shut();
                run.stage.close().await;
                run.node.shutdown().await;
            }
            Self::Endpoint(run) => {
                drop(run.advertised);
                run.endpoint.shutdown().await;
            }
        }
    }
}

pub struct Service {
    paths: Paths,
    /// The role that was asked for; else the configuration's.
    role: Option<Role>,
    overrides: Overrides,
    /// The configuration that runs.
    config: Config,
    /// None when a restart failed and the old settings could not be brought back.
    run: Option<Run>,
    /// The page asked for the configuration to be read again: whoever holds this calls
    /// [`Service::reload`].
    reload_asked: Arc<Notify>,
}

impl Service {
    pub async fn start(paths: Paths, role: Option<Role>, overrides: Overrides) -> Result<Self> {
        let config = Config::load(&paths)?;
        let reload_asked = Arc::new(Notify::new());
        let role_now = role.unwrap_or(config.role);
        let run = Run::start(role_now, &paths, &config, &overrides, &reload_asked).await?;
        Ok(Self {
            paths,
            role,
            overrides,
            config,
            run: Some(run),
            reload_asked,
        })
    }

    pub fn reload_asked(&self) -> Arc<Notify> {
        self.reload_asked.clone()
    }

    pub fn role(&self) -> Role {
        self.role.unwrap_or(self.config.role)
    }

    pub fn config(&self) -> &Config {
        &self.config
    }

    pub fn paths(&self) -> &Paths {
        &self.paths
    }

    /// Where it listens.
    pub fn addr(&self) -> Option<SocketAddr> {
        match self.run.as_ref()? {
            Run::Node(run) => Some(run.node.addr),
            Run::Endpoint(run) => Some(run.endpoint.addr),
        }
    }

    /// The hub of a node.
    pub fn hub(&self) -> Option<Arc<Hub>> {
        match self.run.as_ref()? {
            Run::Node(run) => Some(run.node.hub.clone()),
            Run::Endpoint(_) => None,
        }
    }

    /// The `ws://…` another computer's node configures for this endpoint. It holds no token.
    pub fn endpoint_url(&self) -> Option<String> {
        let Run::Endpoint(run) = self.run.as_ref()? else {
            return None;
        };
        let addr = run.endpoint.addr;
        let host = if addr.ip().is_unspecified() {
            format!("{}.local", discovery::host_name())
        } else {
            addr.ip().to_string()
        };
        let host = if host.contains(':') {
            format!("[{host}]")
        } else {
            host
        };
        let scheme = if run.secure { "wss" } else { "ws" };
        Some(format!("{scheme}://{host}:{}", addr.port()))
    }

    /// The video sources of a node.
    pub fn video(&self) -> Option<Arc<Forwarder>> {
        match self.run.as_ref()? {
            Run::Node(run) => run.node.video().cloned(),
            Run::Endpoint(_) => None,
        }
    }

    /// What a restart would interrupt now, if anything.
    pub fn in_use(&self) -> Option<&'static str> {
        match self.run.as_ref()? {
            Run::Node(run) => {
                let (working, waiting) = run.stage.activity();
                if run.node.hub.page.connected() {
                    Some("a lobby page is connected")
                } else if working > 0 || waiting {
                    Some("the hosted agent is at work")
                } else if run.node.video().is_some_and(|v| {
                    v.list()
                        .iter()
                        .any(|s| matches!(s.state, StreamState::Live | StreamState::Starting))
                }) {
                    Some("a screen is being streamed")
                } else {
                    None
                }
            }
            Run::Endpoint(run) => {
                (run.endpoint.running_agents() > 0).then_some("an agent is running")
            }
        }
    }

    pub fn status(&self) -> Status {
        let Some(run) = &self.run else {
            return Status {
                badge: Badge::Error,
                text: "not running; see the logs".into(),
            };
        };
        match run {
            Run::Node(run) => {
                let paired = run.node.hub.page.connected();
                let (working, waiting) = run.stage.activity();
                let live = run.node.video().map_or(0, |v| {
                    v.list()
                        .iter()
                        .filter(|s| s.state == StreamState::Live)
                        .count()
                });
                let badge = match (waiting, working, live, paired) {
                    (true, _, _, _) => Badge::WaitingPermission,
                    (_, 1.., _, _) => Badge::Working,
                    (_, _, 1.., _) => Badge::Video,
                    (_, _, _, true) => Badge::Paired,
                    _ => Badge::Idle,
                };
                let page = if paired { "paired" } else { "no page" };
                let mut text = format!("VR node · {} · {page}", run.node.addr);
                if waiting {
                    text.push_str(" · waiting for permission");
                } else if working > 0 {
                    text.push_str(&format!(" · {working} working"));
                }
                if live > 0 {
                    text.push_str(&format!(" · {live} streaming"));
                }
                Status { badge, text }
            }
            Run::Endpoint(run) => {
                let running = run.endpoint.running_agents();
                let badge = if running > 0 {
                    Badge::Working
                } else {
                    Badge::Idle
                };
                let text = format!(
                    "Endpoint · {} · {running} agent{} running",
                    run.endpoint.addr,
                    if running == 1 { "" } else { "s" }
                );
                Status { badge, text }
            }
        }
    }

    /// Reads the configuration again. What cannot be taken is refused as a whole, and the bridge
    /// runs on as it was.
    pub async fn reload(&mut self) -> Result<Reloaded> {
        let reloaded = self.take_config().await;
        if let Some(hub) = self.hub() {
            let problem = reloaded.as_ref().err().map(|e| format!("{e:#}"));
            hub.settings.show(&hub.page, problem);
        }
        reloaded
    }

    async fn take_config(&mut self) -> Result<Reloaded> {
        let new = Config::load(&self.paths)?;
        let role = self.role.unwrap_or(new.role);
        enum Planned {
            Node(NodePlan),
            Endpoint(EndpointPlan),
        }
        let planned = match role {
            Role::Node => Planned::Node(node_plan(&self.paths, &new, &self.overrides).await?),
            Role::Endpoint => {
                Planned::Endpoint(endpoint_plan(&self.paths, &new, &self.overrides).await?)
            }
        };
        let listen = match &planned {
            Planned::Node(plan) => plan.listen.clone(),
            Planned::Endpoint(plan) => plan.listen.clone(),
        };
        let reloaded = match (&mut self.run, planned) {
            (Some(Run::Node(run)), Planned::Node(plan)) if run.listen == listen => {
                if new == self.config {
                    // A secret or a file that the speech backend uses may have changed.
                    let options = plan.options;
                    run.node.reconfigure(
                        options.origins,
                        options.allow_native_client,
                        options.stt,
                        new.video.sources.clone(),
                    );
                    run.node.hub.voices.set_speaker(plan.speaker);
                    crate::voice::tell(&run.node.hub);
                    // The switch in the lobby changes the file without this being read again.
                    run.stage.set_auto_approve(new.node.auto_approve);
                    run.node.hub.ext.reload();
                    Reloaded::Unchanged
                } else {
                    reload_node(run, &self.paths, &self.config, &new, plan).await?
                }
            }
            (Some(Run::Endpoint(run)), Planned::Endpoint(plan)) if run.listen == listen => {
                reload_endpoint(run, &self.config, &new, plan)
            }
            _ => return self.restart_with(role, new).await,
        };
        self.config = new;
        Ok(reloaded)
    }

    /// Stops and starts with `new`; when that fails, brings the old settings back.
    async fn restart_with(&mut self, role: Role, new: Config) -> Result<Reloaded> {
        let old_role = self.role();
        if let Some(run) = self.run.take() {
            run.stop().await;
        }
        match Run::start(role, &self.paths, &new, &self.overrides, &self.reload_asked).await {
            Ok(run) => {
                self.run = Some(run);
                self.config = new;
                Ok(Reloaded::Restarted)
            }
            Err(error) => {
                match Run::start(
                    old_role,
                    &self.paths,
                    &self.config,
                    &self.overrides,
                    &self.reload_asked,
                )
                .await
                {
                    Ok(run) => self.run = Some(run),
                    Err(again) => {
                        tracing::error!(error = %again, "the settings from before cannot be started either");
                    }
                }
                Err(error)
            }
        }
    }

    pub async fn stop(self) {
        if let Some(run) = self.run {
            run.stop().await;
        }
    }
}
