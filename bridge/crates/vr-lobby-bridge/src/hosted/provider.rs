//! What a hosted agent is made of: the providers of the configuration, how their programs are
//! started, and what an agent is told first.

use super::*;
use crate::acp::remote::{EndpointTarget, reach_endpoint, reach_url};
use crate::acp::transport::{KILL_GRACE, McpReach};

/// How the introduction begins, whatever the rest says: [`own_words`] knows it by this.
const OPENING: &str = "You are hosted in a VR lobby: a small room two people share.";

const FIRST_PROMPT: &str = "You help one of them, your player. This directory is your workspace.\nYou change the room itself with the tools of the MCP server vr-lobby (world_*, rules_*, lobby_*), and you build your player a panel in VR with its ui_* tools: call ui_get_guide before you first do. Always build from the lobby's reusable parts: a window (window_show; window_help lists the parts) for anything to read, watch or press, and world_build for usual objects. Make your own only where there is no part, make it usable again, and tell your player which part was missing. What your player types or says arrives as a prompt like this one, so do not call lobby_next_request. Your answer is shown to them in a headset: keep it to a sentence or two.\nOn each request, first, without thinking it over, call lobby_say with a quick reaction of a few words, such as \"Let me look into that.\", so that they know you heard. Never include links or URLs in lobby_say; put clickable links in your written answer instead. Then do the work, and give the result in your answer, not through lobby_say.\n";

pub const FIRST_PROMPT_END: &str = "The player's first request:";

/// The introduction of an agent that is a persona: what it was made to be comes with it.
pub(super) fn persona_prompt(running: &Running, own: Option<&str>) -> String {
    let persona = &running.persona;
    // What would end the introduction early is taken out of it.
    let instructions = persona.instructions.replace(FIRST_PROMPT_END, "");
    let usual = first_prompt(&[], own);
    let usual = usual.strip_suffix(FIRST_PROMPT_END).unwrap_or(&usual);
    format!(
        "{usual}The players made you a persona of their own, named \"{}\". The other player may talk to you too; what they say says so. Your instructions:\n{instructions}\n{FIRST_PROMPT_END}",
        persona.name
    )
}

/// The persona's own setup: the offered agent with the picked model, a folder of its own, none of
/// the player's project folders, and never deciding by itself.
pub fn as_persona(base: &HostedSetup, running: Arc<Running>) -> std::io::Result<HostedSetup> {
    let persona = &running.persona;
    let mut setup = base.clone();
    setup.desktop = None;
    let mut provider = running.provider.clone();
    // A version of its own, so that a change starts a new conversation.
    // Pages take provider ids of up to 32 characters.
    let id = &persona.id[..persona.id.len().min(20)];
    provider.id = format!("p-{id}-{}", &running.digest[..8]);
    provider.name = Some(persona.name.clone());
    provider.model.clone_from(&persona.agent.model);
    provider.models = None;
    provider.allow_auto_mode = false;
    setup.workspace = base.workspace.join("personas").join(&persona.id);
    create_private_dir(&setup.workspace)?;
    setup.workspace = absolute(&setup.workspace);
    setup.panels_dir = base.panels_dir.join(format!("persona-{}", persona.id));
    setup.projects = Vec::new();
    setup.default_provider = None;
    setup.providers = vec![provider];
    setup.persona = Some(running);
    Ok(setup)
}

/// The introduction, with the folders the player gave the agent beside its workspace. `own` is the
/// owner's `overrides/prompt.md`.
pub(super) fn first_prompt(projects: &[PathBuf], own: Option<&str>) -> String {
    // With the end mark inside it, what the player says could not be told from it.
    let body = own
        .filter(|text| !text.contains(FIRST_PROMPT_END))
        .unwrap_or(FIRST_PROMPT);
    let mut out = format!("{OPENING} {}\n", body.trim());
    if !projects.is_empty() {
        let what = if projects.len() == 1 {
            "a project folder of theirs"
        } else {
            "project folders of theirs"
        };
        let dirs: Vec<String> = projects.iter().map(|p| p.display().to_string()).collect();
        out.push_str(&format!(
            "Your player has also given you {what}: {}. You may read there freely. It is the only place you may change files, when your player asks for it, and each change is put to them first. Before you change anything there, read the CLAUDE.md or AGENTS.md nearest to it.\n",
            dirs.join(", ")
        ));
    }
    out.push_str(FIRST_PROMPT_END);
    out
}

/// What the player said, without what the bridge put around it.
pub(super) fn own_words(text: &str) -> &str {
    // The introduction may name the player's folders, so it is known by how it begins and ends.
    let begins = utf16_prefix(OPENING, 60);
    let mut said = text;
    if text.starts_with(begins)
        && let Some(end) = text.find(FIRST_PROMPT_END)
    {
        said = text[end + FIRST_PROMPT_END.len()..].trim_start_matches('\n');
    }
    let trimmed = said.trim_end();
    match trimmed.rfind("\n\n(From the lobby: ") {
        Some(at) if trimmed.ends_with(')') && !trimmed[at + 2..].contains('\n') => &said[..at],
        _ => said,
    }
}

/// What the hosted agent is made of.
#[derive(Clone)]
pub struct HostedSetup {
    /// The workspace, absolute.
    pub workspace: PathBuf,
    /// Folders of the player's the agent may also work in, absolute.
    pub projects: Vec<PathBuf>,
    /// Not empty.
    pub providers: Vec<ProviderSection>,
    pub default_provider: Option<String>,
    /// As `[node] auto_approve` is now.
    pub auto_approve: bool,
    /// After so long without a turn, a conversation in the background gives up its process.
    pub idle_after: Option<Duration>,
    /// Where the panels of the conversations are kept.
    pub panels_dir: PathBuf,
    /// The environment of an isolated OpenCode.
    pub opencode_root: PathBuf,
    /// Variables of this process that hold secrets, which no agent is given.
    pub strip_env: Vec<String>,
    /// The port of this bridge's `/mcp` on the loopback.
    pub mcp_port: u16,
    /// This program, for an agent that only takes MCP servers on stdin and stdout.
    pub shim: PathBuf,
    /// Where secrets named by `secret_ref` are looked up.
    pub paths: Paths,
    /// This node's `/mcp`, for the agents of endpoints; None where no tools are offered.
    pub tools: Option<axum::Router>,
    pub desktop: Option<Arc<dyn Desktop>>,
    pub timeouts: Timeouts,
    /// The persona this agent is, when it is one.
    pub persona: Option<Arc<Running>>,
}

pub(super) fn transport_of(provider: &ProviderSection) -> ProviderTransport {
    if provider.command.is_some() {
        ProviderTransport::Stdio
    } else if provider.endpoint.is_some() {
        ProviderTransport::Endpoint
    } else {
        ProviderTransport::Remote
    }
}

/// What tells one provider's sessions from another's.
pub(super) fn provider_key(provider: &ProviderSection) -> String {
    match &provider.command {
        Some(command) => command.clone(),
        None => format!(
            "{:?}:{}:{}",
            transport_of(provider),
            provider
                .endpoint
                .as_deref()
                .or(provider.url.as_deref())
                .unwrap_or_default(),
            provider.agent.as_deref().unwrap_or_default()
        ),
    }
}

/// The player's folders, which only an agent that runs here can be given.
pub(super) fn projects_of<'a>(provider: &ProviderSection, setup: &'a HostedSetup) -> &'a [PathBuf] {
    if provider.command.is_some() {
        &setup.projects
    } else {
        &[]
    }
}

pub(super) struct Prepared {
    argv: Vec<String>,
    env: IndexMap<String, String>,
    hint: Option<String>,
}

/// The program of a provider and the environment it gets.
pub(super) fn prepare(
    provider: &ProviderSection,
    setup: &HostedSetup,
) -> Result<Prepared, TransportError> {
    let Some(command) = &provider.command else {
        return Err(TransportError::spawn("this provider has no command"));
    };
    let resolved = resolve_agent(command).map_err(TransportError::spawn)?;
    let argv =
        split_command_line(&resolved.command).map_err(|e| TransportError::spawn(e.to_string()))?;
    let mut add = IndexMap::new();
    if !provider.allow_auto_mode {
        add.extend(resolved.ask_env.clone());
    }
    add.extend(provider.env.clone());
    let base = inherited();
    let env = match resolved.isolate {
        Some(Isolation::Opencode) => opencode_env(&setup.opencode_root, &base, &add, cfg!(windows))
            .map_err(|e| {
                TransportError::spawn(format!("OpenCode's own environment could not be made: {e}"))
            })?,
        None => plain_env(&base, &setup.strip_env, &add),
    };
    Ok(Prepared {
        argv,
        env,
        hint: resolved.install_hint,
    })
}

pub(super) fn connector(
    provider: ProviderSection,
    cwd: PathBuf,
    setup: Arc<HostedSetup>,
) -> Connect {
    if let (Some(url), Some(agent)) = (&provider.endpoint, &provider.agent) {
        let target = EndpointTarget {
            url: url.clone(),
            agent: agent.clone(),
            secret_ref: provider.secret_ref.clone(),
            allow_auto: provider.allow_auto_mode,
        };
        return Arc::new(move || {
            let (target, setup) = (target.clone(), setup.clone());
            Box::pin(
                async move { reach_endpoint(&target, &setup.paths, setup.tools.clone()).await },
            ) as BoxFuture<'static, _>
        });
    }
    if let Some(url) = provider.url.clone() {
        let secret_ref = provider.secret_ref.clone();
        return Arc::new(move || {
            let (url, secret_ref, setup) = (url.clone(), secret_ref.clone(), setup.clone());
            Box::pin(async move { reach_url(&url, secret_ref.as_deref(), &setup.paths).await })
                as BoxFuture<'static, _>
        });
    }
    Arc::new(move || {
        let prepared = prepare(&provider, &setup);
        let cwd = cwd.clone();
        Box::pin(async move {
            let prepared = prepared?;
            start(&Launch {
                argv: &prepared.argv,
                cwd: &cwd,
                env: &prepared.env,
                install_hint: prepared.hint.as_deref(),
                kill_grace: KILL_GRACE,
            })
        }) as BoxFuture<'static, _>
    })
}

/// What the bridge's configuration makes of a hosted agent; `None` without providers.
pub fn setup(
    config: &Config,
    paths: &Paths,
    mcp_port: u16,
) -> std::io::Result<Option<HostedSetup>> {
    if config.providers.is_empty() {
        return Ok(None);
    }
    let workspace = config.workspace(paths);
    create_private_dir(&workspace)?;
    let strip_env = config.secret_env_names();
    let minutes = config.node.slot_idle_timeout_min;
    let desktop = config
        .features
        .claude_desktop_handoff
        .then(ClaudeDesktop::new)
        .flatten()
        .map(|d| Arc::new(d) as Arc<dyn Desktop>);
    Ok(Some(HostedSetup {
        workspace: absolute(&workspace),
        projects: config
            .projects(paths)
            .into_iter()
            .filter(|dir| {
                let there = dir.is_dir();
                if !there {
                    tracing::warn!(folder = %dir.display(), "node.projects names a folder that is not there");
                }
                there
            })
            .map(|dir| absolute(&dir))
            .collect(),
        providers: config.providers.clone(),
        default_provider: config.default_provider.clone(),
        auto_approve: config.node.auto_approve,
        idle_after: (minutes > 0).then(|| Duration::from_secs(minutes * 60)),
        panels_dir: paths.panels(),
        opencode_root: paths.opencode_isolated(),
        strip_env,
        mcp_port,
        shim: std::env::current_exe()?,
        paths: paths.clone(),
        tools: None,
        desktop,
        timeouts: Timeouts::default(),
        persona: None,
    }))
}

/// With links resolved, as an agent compares its files with it. On Windows the path as given: the
/// resolved form starts with `\\?\`, which many programs do not take.
pub(super) fn absolute(path: &Path) -> PathBuf {
    let resolved = if cfg!(windows) {
        std::path::absolute(path)
    } else {
        std::fs::canonicalize(path)
    };
    resolved.unwrap_or_else(|_| path.to_owned())
}

/// Starts the provider `id` once, as `providers test` does, and ends it again. Gives what it said
/// of itself.
pub async fn test_provider(setup: HostedSetup, id: &str) -> Result<HostedAgent, HostError> {
    let provider = setup
        .providers
        .iter()
        .find(|p| p.id == id)
        .cloned()
        .ok_or_else(|| HostError {
            code: "not_found".into(),
            message: format!("There is no provider \"{id}\"."),
        })?;
    let setup = Arc::new(setup);
    let resolved = provider
        .command
        .as_deref()
        .and_then(|c| resolve_agent(c).ok());
    let config = HostConfig {
        connect: connector(provider.clone(), setup.workspace.clone(), setup.clone()),
        cwd: setup.workspace.clone(),
        project_dirs: projects_of(&provider, &setup).to_vec(),
        provider_id: Some(provider.id.clone()),
        name: provider.name.is_some().then(|| provider.display_name()),
        known_as: provider.display_name(),
        default_model: provider.model.clone(),
        default_effort: provider.effort.clone(),
        model_filter: provider.models.clone().unwrap_or_default(),
        modes: mode_rules(&provider),
        allow_auto_mode: provider.allow_auto_mode,
        auto_approve: None,
        own_tools: None,
        first_prompt: None,
        install_hint: resolved.and_then(|r| r.install_hint),
        session: None,
        mcp_servers: Box::new(|_, _| Vec::new()),
        panel: None,
        timeouts: setup.timeouts,
        counters: Arc::new(Counters::default()),
    };
    let host = Host::new(config, Box::new(|_| {}));
    let started = host.start().await;
    let said = host.status();
    host.close().await;
    started.map(|()| said)
}

pub(super) fn mode_rules(provider: &ProviderSection) -> ModeRules {
    ModeRules {
        mode: provider.mode.clone(),
        ask_mode: provider.ask_mode(),
        auto_modes: provider.all_auto_modes(),
    }
}

/// The room's tools, as the agent reaches them: over HTTP where it can, else through this program
/// on stdin and stdout, or the one on its own computer. An agent of an endpoint also gets the
/// servers configured there.
pub(super) fn mcp_servers(port: u16, shim: PathBuf, nonce: String, extras: bool) -> McpServers {
    Box::new(move |capabilities, peer| {
        let http = capabilities["mcpCapabilities"]["http"] == true;
        let here = McpReach::Here;
        let at = match peer.map_or(&here, |p| &p.mcp) {
            McpReach::Here => Some((
                format!("http://127.0.0.1:{port}{MCP_PATH}"),
                shim.display().to_string(),
            )),
            McpReach::Tunnel { url, shim } => Some((url.clone(), shim.clone())),
            McpReach::Nowhere => None,
        };
        let query = format!("acp={nonce}");
        let mut servers = Vec::new();
        if let Some((url, shim)) = at {
            servers.push(if http {
                serde_json::json!({
                    "type": "http",
                    "name": "vr-lobby",
                    "url": format!("{url}?{query}"),
                    "headers": [],
                })
            } else {
                serde_json::json!({
                    "name": "vr-lobby",
                    "command": shim,
                    "args": ["mcp-stdio", "--url", url],
                    "env": [{ "name": stdio_proxy::QUERY_ENV, "value": query }],
                })
            });
        }
        // A persona has the tools it was given and no others.
        for extra in peer
            .map(|p| p.extra_mcp.as_slice())
            .filter(|_| extras)
            .unwrap_or_default()
        {
            if extra["type"] == "http" && !http {
                tracing::warn!(
                    "the agent takes no MCP server over HTTP; extra_mcp \"{}\" is left out",
                    extra["name"].as_str().unwrap_or_default()
                );
                continue;
            }
            servers.push(extra.clone());
        }
        servers
    })
}
