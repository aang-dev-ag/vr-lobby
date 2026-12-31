//! Reads and validates `config.toml` ([`crate::contracts::Config`]). The bridge never changes it;
//! `config init` writes a first one where there is none.

use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};

use anyhow::{Context, anyhow, ensure};
use url::Url;
use vr_lobby_minimal_bridge_proto::{
    EndpointManifest, ExecutableManifest, MCP_PATH, Manifest, McpIngressManifest,
    OptionalFeaturesManifest, VideoSourceManifest,
};

use crate::contracts::{
    CONFIG_SCHEMA_VERSION, Config, EndpointAuth, EndpointConfig, EndpointProtocol, SecretRef,
};
use crate::paths::{expand_tilde, strip_verbatim};
use crate::video::sidecar;

const MAX_ID_CHARS: usize = 64;

const STARTER: &str = r#"# vr-lobby-minimal-bridge: which features are on and what backs them.
schema_version = 1

[server]
bind = "127.0.0.1:47815"
origins = ["https://aang-dev-ag.github.io/vr-lobby/"]

# Set enabled = true so hosted agents can call the room's MCP tools.
[features.mcp_ingress]
enabled = false

# Sandboxed local Claude Code: isolated config/home folders and minimal OS environment.
# Needs Node.js 22+, an existing `cwd` folder, and a one-time login with CLAUDE_CONFIG_DIR set.
# [[features.executables]]
# id = "claude"
# kind = "stdio-lines"
# command = "npx -y @agentclientprotocol/claude-agent-acp"
# cwd = "~/vr-lobby-workspace"
# clean_env = true
# env_paths = { CLAUDE_CONFIG_DIR = "claude-isolated/config", HOME = "claude-isolated/home", USERPROFILE = "claude-isolated/home", APPDATA = "claude-isolated/appdata", LOCALAPPDATA = "claude-isolated/local-appdata", TMPDIR = "claude-isolated/tmp", TMP = "claude-isolated/tmp", TEMP = "claude-isolated/tmp", npm_config_cache = "claude-isolated/npm-cache" }

# [[features.endpoints]]
# id = "tts"
# protocol = "http"
# url = "http://127.0.0.1:8880/v1/audio/speech"
"#;

/// The folder a configuration file is in.
pub fn folder_of(path: &Path) -> anyhow::Result<PathBuf> {
    let absolute = std::path::absolute(path)?;
    let folder = absolute.parent();
    let folder = folder.context("the configuration has no folder")?;
    Ok(folder.to_path_buf())
}

/// Reads the file, checks it, and resolves `~` and the paths that are relative to its folder.
pub fn load(path: &Path) -> anyhow::Result<Config> {
    let text = fs::read_to_string(path)
        .with_context(|| format!("reading {} (see `config init`)", path.display()))?;
    let folder = folder_of(path)?;
    let mut config = parse(&text).with_context(|| format!("in {}", path.display()))?;
    resolve_paths(&mut config, &folder)?;
    validate(&config).with_context(|| format!("in {}", path.display()))?;
    Ok(config)
}

/// The errors leave out the line they are about: it may hold a secret written in the wrong place.
fn parse(text: &str) -> anyhow::Result<Config> {
    let at = |span: Option<std::ops::Range<usize>>| {
        let before = span.and_then(|span| text.get(..span.start));
        before.map_or(1, |before| before.matches('\n').count() + 1)
    };
    let document = toml::Deserializer::parse(text)
        .map_err(|error| anyhow!("line {}: {}", at(error.span()), error.message()))?;
    serde_path_to_error::deserialize(document).map_err(|error| {
        let key = error.path().to_string();
        let inner = error.into_inner();
        anyhow!("line {}, {key}: {}", at(inner.span()), inner.message())
    })
}

fn resolve_paths(config: &mut Config, folder: &Path) -> anyhow::Result<()> {
    let below = |path: &Path| -> anyhow::Result<PathBuf> { Ok(folder.join(expand_tilde(path)?)) };
    let text = |value: &str| -> anyhow::Result<String> {
        let expanded = expand_tilde(Path::new(value))?.into_os_string();
        expanded
            .into_string()
            .map_err(|_| anyhow!("a path is not text"))
    };
    let secret = |reference: &mut SecretRef| -> anyhow::Result<()> {
        if let SecretRef::File(path) = reference {
            *path = below(path)?;
        }
        Ok(())
    };
    for path in [&mut config.server.tls_cert, &mut config.server.tls_key]
        .into_iter()
        .flatten()
    {
        *path = below(path)?;
    }
    let features = &mut config.features;
    for executable in &mut features.executables {
        if let Some(cwd) = &mut executable.cwd {
            *cwd = text(cwd)?;
        }
        for entry in &mut executable.extra_path {
            *entry = text(entry)?;
        }
        executable.page_env_root = strip_verbatim(below(Path::new(""))?);
        for path in executable.env_paths.values_mut() {
            *path = strip_verbatim(below(path)?);
        }
        executable.env_secrets.values_mut().try_for_each(secret)?;
    }
    let endpoints = features.endpoints.iter_mut();
    endpoints
        .filter_map(|endpoint| endpoint.secret_ref.as_mut())
        .try_for_each(secret)?;
    let video = &mut features.video;
    match &mut video.executable {
        Some(program) => *program = text(program)?,
        None => video.executable = sidecar::beside_the_bridge(),
    }
    let identities = video.identities_dir.as_deref();
    video.identities_dir = Some(below(identities.unwrap_or(Path::new("moonlight")))?);
    // A root that is relative stays so, to be refused.
    for root in &mut features.file_read.roots {
        *root = expand_tilde(root)?;
    }
    Ok(())
}

fn unique_ids<'a>(what: &str, ids: impl Iterator<Item = &'a String>) -> anyhow::Result<()> {
    let mut seen = HashSet::new();
    for id in ids {
        // An id is a part of an address and of a log line.
        let plain = |c: char| c.is_ascii_alphanumeric() || "._-".contains(c);
        ensure!(
            !id.is_empty() && id.len() <= MAX_ID_CHARS && id.chars().all(plain),
            "an id of {what} is 1 to {MAX_ID_CHARS} characters of A-Z, a-z, 0-9, ., _ and -"
        );
        ensure!(seen.insert(id), "two of {what} have the id \"{id}\"");
    }
    Ok(())
}

/// The origin that a browser sends for a page at this address.
pub fn origin_of(address: &str) -> Option<String> {
    let url = Url::parse(address).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| url.origin().ascii_serialization())
}

fn check_endpoint(endpoint: &EndpointConfig) -> anyhow::Result<()> {
    let id = &endpoint.id;
    let url = Url::parse(&endpoint.url).map_err(|e| anyhow!("endpoint \"{id}\": url: {e}"))?;
    let schemes = endpoint.schemes();
    ensure!(
        schemes.contains(&url.scheme()) && url.host_str().is_some_and(|host| !host.is_empty()),
        "endpoint \"{id}\": its url is {}://host…",
        schemes.join(":// or ")
    );
    ensure!(
        url.username().is_empty() && url.password().is_none(),
        "endpoint \"{id}\": a secret is a secret_ref, not a part of the url"
    );
    let sockets = matches!(
        endpoint.protocol,
        EndpointProtocol::Tcp | EndpointProtocol::Udp
    );
    if sockets {
        ensure!(
            url.port().is_some() && matches!(url.path(), "" | "/") && url.query().is_none(),
            "endpoint \"{id}\": a {0} url is {0}://host:port",
            url.scheme()
        );
    }
    check_auth(endpoint)?;
    ensure!(
        (endpoint.auth == EndpointAuth::None) == endpoint.secret_ref.is_none(),
        "endpoint \"{id}\": auth and secret_ref come together"
    );
    Ok(())
}

/// That `auth` suits the endpoint's protocol and has what it needs.
fn check_auth(endpoint: &EndpointConfig) -> anyhow::Result<()> {
    use EndpointProtocol as Protocol;
    let (id, auth, protocol) = (&endpoint.id, endpoint.auth, endpoint.protocol);
    let (allowed, wrong): (&[Protocol], &str) = match auth {
        EndpointAuth::None => return Ok(()),
        EndpointAuth::Bearer | EndpointAuth::Token => (
            &[Protocol::Http, Protocol::Ws],
            "bearer and token are for http and ws",
        ),
        EndpointAuth::Header | EndpointAuth::Query => (
            &[Protocol::Http, Protocol::Ws],
            "header and query are for http and ws",
        ),
        EndpointAuth::WsSubprotocol => (&[Protocol::Ws], "ws-subprotocol is for ws"),
        EndpointAuth::Preamble => (&[Protocol::Tcp], "preamble is for tcp"),
    };
    ensure!(
        allowed.contains(&protocol),
        "endpoint \"{id}\": auth: {wrong}"
    );
    let named = endpoint.auth_name.as_deref();
    if auth == EndpointAuth::Header {
        let header = named.and_then(|name| http::HeaderName::try_from(name).ok());
        let taken = [
            "connection",
            "content-length",
            "host",
            "transfer-encoding",
            "upgrade",
        ];
        ensure!(
            header.is_some_and(|header| !taken.contains(&header.as_str())),
            "endpoint \"{id}\": auth = \"header\" needs auth_name, a header of its own"
        );
    }
    if auth == EndpointAuth::Query {
        ensure!(
            named.is_some_and(|name| !name.is_empty()),
            "endpoint \"{id}\": auth = \"query\" needs auth_name, the parameter"
        );
    }
    if auth == EndpointAuth::Preamble {
        ensure!(
            endpoint
                .preamble
                .as_deref()
                .is_some_and(|p| p.contains("{secret}")),
            "endpoint \"{id}\": auth = \"preamble\" needs preamble, with {{secret}} in it"
        );
    }
    Ok(())
}

fn validate(config: &Config) -> anyhow::Result<()> {
    ensure!(
        config.schema_version == CONFIG_SCHEMA_VERSION,
        "schema_version must be {CONFIG_SCHEMA_VERSION}"
    );
    let server = &config.server;
    ensure!(
        server.allow_no_origin || !server.origins.is_empty(),
        "server.origins is empty, so no page could connect"
    );
    for origin in &server.origins {
        ensure!(
            origin_of(origin).is_some(),
            "server.origins: \"{origin}\" is not an http or https address"
        );
    }
    ensure!(
        server.tls_cert.is_some() == server.tls_key.is_some(),
        "server.tls_cert and server.tls_key come together"
    );
    let features = &config.features;
    unique_ids("executables", features.executables.iter().map(|e| &e.id))?;
    unique_ids("endpoints", features.endpoints.iter().map(|e| &e.id))?;
    unique_ids(
        "video sources",
        features.video.sources.iter().map(|s| &s.id),
    )?;
    for executable in &features.executables {
        ensure!(
            !executable.command.trim().is_empty(),
            "executable \"{}\" has no command",
            executable.id
        );
        let plain = |ext: &str| {
            (1..=10).contains(&ext.len()) && ext.chars().all(|c| c.is_ascii_alphanumeric())
        };
        ensure!(
            executable.file_ext.as_deref().is_none_or(plain),
            "executable \"{}\": file_ext is 1 to 10 letters and digits",
            executable.id
        );
        for key in executable.env_paths.keys() {
            ensure!(
                !key.is_empty() && !key.contains(['=', '\0']),
                "executable \"{}\": invalid env_paths key \"{key}\"",
                executable.id
            );
        }
    }
    features.endpoints.iter().try_for_each(check_endpoint)?;
    let video = &features.video;
    let program = video.executable.as_deref();
    ensure!(
        !video.enabled || program.is_some_and(|program| !program.is_empty()),
        "features.video is enabled without an executable"
    );
    for source in &video.sources {
        ensure!(
            !source.host.is_empty() && !source.host.starts_with('-'),
            "video source \"{}\" has no usable host",
            source.id
        );
    }
    let files = &features.file_read;
    ensure!(
        !files.enabled || !files.roots.is_empty(),
        "features.file_read is enabled without roots"
    );
    ensure!(
        files.roots.iter().all(|root| root.is_absolute()),
        "features.file_read.roots are absolute paths"
    );
    Ok(())
}

/// Writes the first configuration. Never over one that is there.
pub fn init(path: &Path) -> anyhow::Result<()> {
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder)?;
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .with_context(|| format!("creating {}", path.display()))?;
    file.write_all(STARTER.as_bytes())?;
    Ok(())
}

/// Where this computer reaches the bridge that listens on `local`.
pub fn dialable(local: SocketAddr) -> SocketAddr {
    let ip = match local.ip() {
        IpAddr::V4(ip) if ip.is_unspecified() => Ipv4Addr::LOCALHOST.into(),
        IpAddr::V6(ip) if ip.is_unspecified() => Ipv6Addr::LOCALHOST.into(),
        ip => ip,
    };
    SocketAddr::new(ip, local.port())
}

/// What `welcome` tells the page. `local` is the address the server really listens on.
pub fn build_manifest(config: &Config, local: &SocketAddr, mcp_stdio: &Path) -> Manifest {
    let features = &config.features;
    let scheme = match config.server.tls_cert {
        Some(_) => "https",
        None => "http",
    };
    let executables = features.executables.iter().map(|e| ExecutableManifest {
        id: e.id.clone(),
        kind: e.kind,
        cwd: e.cwd.clone(),
        page_env: e.page_env,
        provides: e.provides.clone(),
    });
    let endpoints = features.endpoints.iter().map(|e| EndpointManifest {
        id: e.id.clone(),
        protocol: e.protocol,
        provides: e.provides.clone(),
    });
    let sources = features.video.sources.iter();
    let video = sources.filter(|_| features.video.enabled);
    Manifest {
        executables: executables.collect(),
        endpoints: endpoints.collect(),
        video: video
            .map(|s| VideoSourceManifest {
                id: s.id.clone(),
                control: s.control,
            })
            .collect(),
        mcp_ingress: features.mcp_ingress.enabled.then(|| McpIngressManifest {
            url: format!("{scheme}://{}{MCP_PATH}", dialable(*local)),
            mcp_stdio: mcp_stdio.to_string_lossy().into_owned(),
        }),
        features: OptionalFeaturesManifest {
            web_fetch: features.web_fetch.enabled,
            open_url: features.open_url.enabled,
            file_read: features.file_read.enabled,
        },
    }
}
