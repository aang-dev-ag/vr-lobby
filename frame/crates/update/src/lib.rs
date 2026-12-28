//! Self-update support for the vr-lobby Steam Frame client.
//!
//! Releases are published on GitHub with tags `frame-v<semver>` and assets:
//!
//! * `vr-lobby-frame-<target>.tar.gz` — the Steam Frame client files
//! * `SHA256SUMS` — SHA-256 sums for the archive
//! * `SHA256SUMS.sig` — optional Ed25519 signature over `SHA256SUMS`
//!
//! `self_update` handles release discovery and download; this crate adds URL
//! validation, optional Ed25519 signature verification, checksum verification,
//! symlink-safe archive extraction, staged-binary validation, and the transactional
//! multi-file install into `/home/steamos/Applications/vr-lobby`.

use std::collections::BTreeMap;
use std::fmt;
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::net::Ipv6Addr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use ed25519_dalek::{Signature, VerifyingKey};
use self_update::{ArchiveKind, Checksum, Compression, Extract, MoveAll, Release, ReleaseAsset};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256, Sha512};

pub const REPO_OWNER: &str = "aang-dev-ag";
pub const REPO_NAME: &str = "vr-lobby";
/// Monorepo tag prefix: releases are tagged `frame-v1.2.3` so the web client and
/// the Steam Frame client can release independently.
pub const RELEASE_TAG_PREFIX: &str = "frame-v";
pub const ARCHIVE_PREFIX: &str = "vr-lobby-frame";
pub const CHECKSUM_ASSET: &str = "SHA256SUMS";
pub const SIGNATURE_ASSET: &str = "SHA256SUMS.sig";

const MAX_SUMS_SIZE: u64 = 1024 * 1024;
const MAX_SIGNATURE_SIZE: u64 = 4096;

/// Files installed into `<install_dir>/bin/` from the archive.
pub const BINARIES: &[&str] = &[
    "vr-lobby-update",
    "vr-lobby-daemon",
    "vr-lobby-xr",
    "vr-lobby-moonlight",
];
/// Required binaries (the Moonlight sidecar is optional in case a release omits it).
pub const REQUIRED_BINARIES: &[&str] = &["vr-lobby-update", "vr-lobby-daemon", "vr-lobby-xr"];
/// Executable/script files installed at the root of `<install_dir>/`.
pub const ROOT_FILES: &[&str] = &[
    "vr-lobby.sh",
    "vr-lobby-daemon-run.sh",
    "register-steam-shortcut.py",
];
/// Required root files.
pub const REQUIRED_ROOT_FILES: &[&str] = &["vr-lobby.sh", "vr-lobby-daemon-run.sh"];

/// Version compiled into this build.
///
/// Release builds set `VR_LOBBY_FRAME_VERSION` from the `frame-v<semver>` tag; local
/// development builds fall back to the crate version.
pub fn current_version() -> &'static str {
    match option_env!("VR_LOBBY_FRAME_VERSION") {
        Some(v) if !v.is_empty() => v,
        _ => env!("CARGO_PKG_VERSION"),
    }
}

/// Target triple used to select the release asset.
pub fn target() -> &'static str {
    self_update::get_target()
}

/// Release asset name for this target triple.
pub fn archive_name() -> String {
    format!("{ARCHIVE_PREFIX}-{}.tar.gz", target())
}

/// Default install directory (`~/Applications/vr-lobby` on Steam Frame).
pub fn default_install_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("VR_LOBBY_INSTALL_DIR") {
        if !dir.is_empty() {
            return PathBuf::from(dir);
        }
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join("Applications").join("vr-lobby")
}

/// Decode an Ed25519 public key (32 raw bytes) from hex or standard base64.
pub fn parse_ed25519_key_hex_or_b64(s: &str) -> Result<[u8; 32]> {
    let bytes = decode_fixed_hex_or_b64::<32>(s, "Ed25519 public key")?;
    let key = VerifyingKey::from_bytes(&bytes)
        .map_err(|e| anyhow!("invalid Ed25519 public key: {e}"))?;
    if key.is_weak() {
        bail!("refusing weak (low-order) Ed25519 public key");
    }
    Ok(bytes)
}

/// Read the optional Ed25519 release public key compiled in via `VR_LOBBY_RELEASE_PUBKEY`.
pub fn compiled_release_public_key() -> Result<Option<[u8; 32]>> {
    match option_env!("VR_LOBBY_RELEASE_PUBKEY") {
        Some(raw) if !raw.trim().is_empty() => Ok(Some(parse_ed25519_key_hex_or_b64(raw)?)),
        _ => Ok(None),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ParsedUrl {
    scheme: String,
    host: String,
    port: u16,
}

fn parse_url(raw: &str) -> Result<ParsedUrl> {
    if raw.is_empty() {
        bail!("URL must not be empty");
    }
    if raw.chars().any(|c| c.is_whitespace() || c.is_control()) {
        bail!("URL contains whitespace or control characters: {raw:?}");
    }
    let (scheme_raw, rest) = raw
        .split_once("://")
        .with_context(|| format!("URL is missing scheme separator '://': {raw:?}"))?;
    let scheme = scheme_raw.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        bail!("unsupported URL scheme {scheme_raw:?} in {raw:?}");
    }
    let default_port = if scheme == "https" { 443 } else { 80 };

    let authority_end = rest.find(['/', '?', '#', '\\']).unwrap_or(rest.len());
    if rest[authority_end..].starts_with('\\') {
        bail!("URL contains backslash in authority delimiter: {raw:?}");
    }
    let authority = &rest[..authority_end];
    if authority.is_empty() {
        bail!("URL is missing host: {raw:?}");
    }
    if authority.contains('@') {
        bail!("URL must not contain userinfo ('@'): {raw:?}");
    }

    let (host_raw, port_raw) = if authority.starts_with('[') {
        let close = authority
            .find(']')
            .with_context(|| format!("unclosed IPv6 literal in URL {raw:?}"))?;
        let host = &authority[..=close];
        let inner = &host[1..close];
        if inner.parse::<Ipv6Addr>().is_err() {
            bail!("invalid IPv6 host {host:?} in URL {raw:?}");
        }
        let after = &authority[close + 1..];
        if after.is_empty() {
            (host, None)
        } else if let Some(p) = after.strip_prefix(':') {
            (host, Some(p))
        } else {
            bail!("invalid characters after IPv6 host in URL {raw:?}");
        }
    } else if let Some((host, port)) = authority.split_once(':') {
        if port.contains(':') {
            bail!("ambiguous ':' in URL host {authority:?}");
        }
        (host, Some(port))
    } else {
        (authority, None)
    };

    let host = host_raw.to_ascii_lowercase();
    if host.is_empty() {
        bail!("URL is missing host: {raw:?}");
    }
    if !host.starts_with('[')
        && (!host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
            || host.starts_with('.')
            || host.ends_with('.')
            || host.contains(".."))
    {
        bail!("invalid host {host_raw:?} in URL {raw:?}");
    }

    let port = match port_raw {
        None => default_port,
        Some("") => bail!("URL has empty port: {raw:?}"),
        Some(p) => {
            if !p.bytes().all(|b| b.is_ascii_digit()) {
                bail!("invalid port {p:?} in URL {raw:?}");
            }
            let parsed: u16 = p
                .parse()
                .with_context(|| format!("invalid port {p:?} in URL {raw:?}"))?;
            if parsed == 0 {
                bail!("invalid port 0 in URL {raw:?}");
            }
            parsed
        }
    };

    Ok(ParsedUrl { scheme, host, port })
}

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "[::1]")
}

fn is_github_host(host: &str) -> bool {
    if matches!(
        host,
        "api.github.com"
            | "github.com"
            | "objects.githubusercontent.com"
            | "release-assets.githubusercontent.com"
    ) {
        return true;
    }
    host.strip_suffix(".githubusercontent.com")
        .is_some_and(|prefix| !prefix.is_empty() && !prefix.starts_with('.') && !prefix.ends_with('.'))
}

/// Validate a custom GitHub API base URL override.
///
/// Allows `https://` for any valid host, and plain `http://` only for loopback hosts
/// (`127.0.0.1`, `localhost`, `[::1]`).
pub fn validate_api_base_url(url: &str) -> Result<()> {
    let parsed = parse_url(url)?;
    if parsed.scheme == "https" {
        return Ok(());
    }
    if parsed.scheme == "http" && is_loopback_host(&parsed.host) {
        return Ok(());
    }
    bail!(
        "refusing insecure non-loopback API base URL {url:?} (expected https:// or loopback http://)"
    );
}

/// Validate an asset download URL (archive, `SHA256SUMS`, or `SHA256SUMS.sig`).
///
/// By default only `https://` on port 443 to GitHub's release/API/CDN hosts is allowed.
/// When a custom `api_base_url` is configured, URLs matching its exact scheme, host, and
/// port are also permitted (after validating `api_base_url`).
pub fn validate_download_url(url: &str, api_base_url: Option<&str>) -> Result<()> {
    let parsed = parse_url(url)?;
    let is_default_github =
        parsed.scheme == "https" && parsed.port == 443 && is_github_host(&parsed.host);
    if is_default_github {
        return Ok(());
    }
    if let Some(base_url) = api_base_url {
        validate_api_base_url(base_url)?;
        let base = parse_url(base_url)?;
        if parsed == base {
            return Ok(());
        }
        bail!(
            "refusing download URL {url:?}: scheme/host/port does not match API base URL {base_url:?} or GitHub HTTPS allowlist"
        );
    }
    bail!("refusing untrusted download URL {url:?}: expected https:// on an allowed GitHub host");
}

/// Configuration for update checks and installs.
#[derive(Clone, Debug)]
pub struct UpdateOptions {
    /// Version of the currently installed client.
    pub current_version: String,
    /// Directory containing `bin/` and the launcher scripts.
    pub install_dir: PathBuf,
    /// Optional GitHub API base URL override (tests / enterprise mirrors).
    /// Must use `https://`, or `http://` only for loopback hosts.
    pub api_base_url: Option<String>,
    /// Ed25519 public key used to verify `SHA256SUMS.sig`.
    /// Defaults to `VR_LOBBY_RELEASE_PUBKEY` when compiled in.
    pub release_public_key: Option<[u8; 32]>,
    /// Allow executing the staged `vr-lobby-update --version` binary when the release
    /// was not cryptographically verified by a configured Ed25519 public key.
    pub allow_unsigned_exec: bool,
    /// Execute the staged `vr-lobby-update --version` before installing
    /// (only when signature-verified or `allow_unsigned_exec` is true).
    pub verify_staged_binary: bool,
    /// Restart an active `vr-lobby-daemon.service` after installing.
    pub restart_daemon: bool,
    /// Per-request timeout for API/download calls.
    pub timeout: Duration,
    /// Maximum archive download size.
    pub max_download_size: u64,
}

impl Default for UpdateOptions {
    fn default() -> Self {
        Self {
            current_version: current_version().to_string(),
            install_dir: default_install_dir(),
            api_base_url: None,
            release_public_key: compiled_release_public_key().ok().flatten(),
            allow_unsigned_exec: false,
            verify_staged_binary: true,
            restart_daemon: true,
            timeout: Duration::from_secs(60),
            max_download_size: 200 * 1024 * 1024,
        }
    }
}

/// Result of checking for an update.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum UpdateCheck {
    UpToDate {
        current: String,
    },
    Available {
        current: String,
        latest: String,
        notes: Option<String>,
        url: Option<String>,
    },
}

impl UpdateCheck {
    pub fn is_update_available(&self) -> bool {
        matches!(self, Self::Available { .. })
    }

    pub fn latest_version(&self) -> &str {
        match self {
            Self::UpToDate { current } => current,
            Self::Available { latest, .. } => latest,
        }
    }
}

/// Result of an install attempt.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum UpdateOutcome {
    UpToDate {
        current: String,
    },
    Updated {
        from: String,
        to: String,
        installed: Vec<PathBuf>,
        restarted_daemon: bool,
    },
}

impl fmt::Display for UpdateCheck {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UpToDate { current } => write!(f, "up to date (current {current})"),
            Self::Available {
                current, latest, ..
            } => write!(f, "update available: {latest} (current {current})"),
        }
    }
}

fn github_updater(opts: &UpdateOptions) -> Result<self_update::backends::github::Update> {
    let mut builder = self_update::backends::github::Update::configure();
    builder
        .repo_owner(REPO_OWNER)
        .repo_name(REPO_NAME)
        .bin_name(ARCHIVE_PREFIX)
        .tag_prefix(RELEASE_TAG_PREFIX)
        .target(target())
        .current_version(&opts.current_version)
        .show_output(false)
        .no_confirm(true)
        .timeout(opts.timeout)
        .retries(2);
    if let Some(url) = &opts.api_base_url {
        validate_api_base_url(url)?;
        builder.api_base_url(url);
    }
    builder
        .build()
        .context("configuring GitHub release updater")
}

fn release_to_check(release: &Release, current: &str) -> UpdateCheck {
    UpdateCheck::Available {
        current: current.to_string(),
        latest: release.version().to_string(),
        notes: release.body().map(str::to_string),
        url: release.release_notes_url().map(str::to_string),
    }
}

/// Check GitHub for a newer `frame-v*` release without downloading anything.
pub fn check_update(opts: &UpdateOptions) -> Result<UpdateCheck> {
    let updater = github_updater(opts)?;
    match updater.is_update_available()? {
        Some(release) => Ok(release_to_check(&release, &opts.current_version)),
        None => Ok(UpdateCheck::UpToDate {
            current: opts.current_version.clone(),
        }),
    }
}

/// Check for an update, and if one exists download, verify, extract, and install it.
pub fn install_update(opts: &UpdateOptions) -> Result<UpdateOutcome> {
    let updater = github_updater(opts)?;
    let Some(release) = updater.is_update_available()? else {
        return Ok(UpdateOutcome::UpToDate {
            current: opts.current_version.clone(),
        });
    };
    let from = opts.current_version.clone();
    let to = release.version().to_string();

    let asset = select_archive_asset(&release, &archive_name())?;
    let install_dir = &opts.install_dir;
    let parent = install_dir
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .with_context(|| format!("creating install parent {}", parent.display()))?;
    fs::create_dir_all(install_dir.join("bin"))
        .with_context(|| format!("creating {}", install_dir.join("bin").display()))?;

    // Staging, stash, and archive live beside the install directory so every
    // MoveAll rename stays on one filesystem.
    let work = tempfile::Builder::new()
        .prefix(".vr-lobby-update-")
        .tempdir_in(parent)
        .with_context(|| format!("creating staging dir in {}", parent.display()))?;
    let staging = work.path().join("staging");
    let stash = work.path().join("stash");
    fs::create_dir_all(&staging)?;
    fs::create_dir_all(&stash)?;

    let archive_path = work.path().join(archive_name());
    download_archive(&asset, &archive_path, opts)?;
    let signature_verified = verify_archive_checksum(&release, &asset, &archive_path, opts)?;

    Extract::from_source(&archive_path)
        .archive(ArchiveKind::Tar(Some(Compression::Gz)))
        .extract_into(&staging)
        .with_context(|| format!("extracting {}", asset.name()))?;
    ensure_no_symlinks_or_special(&staging)?;

    let plan = plan_install(&staging, install_dir)?;
    verify_staged(
        &staging,
        &to,
        opts.verify_staged_binary,
        signature_verified,
        opts.allow_unsigned_exec,
    )?;

    let mut moves = MoveAll::from_temp(&stash);
    for (src, dst) in &plan {
        moves.add(src, dst);
    }
    moves.commit().context("installing updated files")?;

    let restarted_daemon = if opts.restart_daemon {
        restart_daemon()
    } else {
        false
    };
    let installed = plan.into_iter().map(|(_, dst)| dst).collect();
    Ok(UpdateOutcome::Updated {
        from,
        to,
        installed,
        restarted_daemon,
    })
}

fn select_archive_asset(release: &Release, expected_name: &str) -> Result<ReleaseAsset> {
    release
        .assets()
        .iter()
        .find(|a| a.name() == expected_name)
        .cloned()
        .with_context(|| {
            format!(
                "release {} has no {expected_name} asset",
                release.version()
            )
        })
}

fn download_to_path(
    url: &str,
    dest: &Path,
    max_size: u64,
    label: &str,
    opts: &UpdateOptions,
) -> Result<()> {
    validate_download_url(url, opts.api_base_url.as_deref())?;
    let file = File::create(dest).with_context(|| format!("creating {}", dest.display()))?;
    let mut download = self_update::Download::from_url(url);
    download
        .show_download_progress(false)
        .timeout(opts.timeout)
        .max_download_size(max_size);
    download
        .download_to(file)
        .with_context(|| format!("downloading {label}"))?;
    Ok(())
}

fn download_archive(asset: &ReleaseAsset, dest: &Path, opts: &UpdateOptions) -> Result<()> {
    download_to_path(
        asset.download_url(),
        dest,
        opts.max_download_size,
        asset.name(),
        opts,
    )
}

fn read_capped(path: &Path, max_bytes: u64, label: &str) -> Result<Vec<u8>> {
    let file = File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let mut buf = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut buf)
        .with_context(|| format!("reading {}", path.display()))?;
    if buf.len() as u64 > max_bytes {
        bail!("{label} exceeds maximum allowed size of {max_bytes} bytes");
    }
    Ok(buf)
}

fn verify_archive_checksum(
    release: &Release,
    asset: &ReleaseAsset,
    archive_path: &Path,
    opts: &UpdateOptions,
) -> Result<bool> {
    let mut verified_checksum = false;
    let mut signature_verified = false;

    if let Some(pk_bytes) = opts.release_public_key {
        let verifying_key = VerifyingKey::from_bytes(&pk_bytes)
            .map_err(|e| anyhow!("invalid Ed25519 release public key: {e}"))?;
        if verifying_key.is_weak() {
            bail!("refusing weak (low-order) Ed25519 release public key");
        }
        let sums_asset = release
            .assets()
            .iter()
            .find(|a| a.name() == CHECKSUM_ASSET)
            .with_context(|| {
                format!(
                    "release {} is missing required {CHECKSUM_ASSET} asset for signature verification",
                    release.version()
                )
            })?;
        let sig_asset = release
            .assets()
            .iter()
            .find(|a| a.name() == SIGNATURE_ASSET)
            .with_context(|| {
                format!(
                    "release {} is missing required {SIGNATURE_ASSET} asset",
                    release.version()
                )
            })?;

        let sums_path = archive_path.with_file_name(CHECKSUM_ASSET);
        download_to_path(
            sums_asset.download_url(),
            &sums_path,
            MAX_SUMS_SIZE,
            CHECKSUM_ASSET,
            opts,
        )?;
        let sums_bytes = read_capped(&sums_path, MAX_SUMS_SIZE, CHECKSUM_ASSET)?;

        let sig_path = archive_path.with_file_name(SIGNATURE_ASSET);
        download_to_path(
            sig_asset.download_url(),
            &sig_path,
            MAX_SIGNATURE_SIZE,
            SIGNATURE_ASSET,
            opts,
        )?;
        let sig_raw = read_capped(&sig_path, MAX_SIGNATURE_SIZE, SIGNATURE_ASSET)?;
        let sig_text = std::str::from_utf8(&sig_raw)
            .with_context(|| format!("{SIGNATURE_ASSET} is not valid UTF-8"))?;
        let sig_bytes = decode_fixed_hex_or_b64::<64>(sig_text, SIGNATURE_ASSET)?;
        let signature = Signature::from_bytes(&sig_bytes);

        verifying_key
            .verify_strict(&sums_bytes, &signature)
            .map_err(|e| {
                anyhow!("{SIGNATURE_ASSET} verification failed for {CHECKSUM_ASSET}: {e}")
            })?;
        signature_verified = true;

        let sums = std::str::from_utf8(&sums_bytes)
            .with_context(|| format!("{CHECKSUM_ASSET} is not valid UTF-8"))?;
        let checksum = Checksum::from_sums_file(sums, asset.name())
            .with_context(|| format!("reading checksum for {}", asset.name()))?;
        verify_file_checksum(archive_path, &checksum)?;
        verified_checksum = true;

        if let Some(digest) = asset.digest() {
            let asset_checksum = Checksum::parse_digest(digest)
                .with_context(|| format!("parsing digest for {}", asset.name()))?;
            verify_file_checksum(archive_path, &asset_checksum)?;
        }
    } else {
        if let Some(digest) = asset.digest() {
            let checksum = Checksum::parse_digest(digest)
                .with_context(|| format!("parsing digest for {}", asset.name()))?;
            verify_file_checksum(archive_path, &checksum)?;
            verified_checksum = true;
        }

        if let Some(sums_asset) = release
            .assets()
            .iter()
            .find(|a| a.name() == CHECKSUM_ASSET)
        {
            let sums_path = archive_path.with_file_name(CHECKSUM_ASSET);
            download_to_path(
                sums_asset.download_url(),
                &sums_path,
                MAX_SUMS_SIZE,
                CHECKSUM_ASSET,
                opts,
            )?;
            let sums_bytes = read_capped(&sums_path, MAX_SUMS_SIZE, CHECKSUM_ASSET)?;
            let sums = std::str::from_utf8(&sums_bytes)
                .with_context(|| format!("{CHECKSUM_ASSET} is not valid UTF-8"))?;
            let checksum = Checksum::from_sums_file(sums, asset.name())
                .with_context(|| format!("reading checksum for {}", asset.name()))?;
            verify_file_checksum(archive_path, &checksum)?;
            verified_checksum = true;
        }
    }

    if !verified_checksum {
        bail!(
            "release {} provides neither an asset digest nor a {CHECKSUM_ASSET} asset",
            release.version()
        );
    }
    Ok(signature_verified)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_hex_exact<const N: usize>(s: &str) -> Option<[u8; N]> {
    if s.len() != N * 2 {
        return None;
    }
    let bytes = s.as_bytes();
    let mut out = [0u8; N];
    for (i, slot) in out.iter_mut().enumerate() {
        let hi = hex_nibble(bytes[i * 2])?;
        let lo = hex_nibble(bytes[i * 2 + 1])?;
        *slot = (hi << 4) | lo;
    }
    Some(out)
}

fn decode_fixed_hex_or_b64<const N: usize>(s: &str, label: &str) -> Result<[u8; N]> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        bail!("{label} must not be empty");
    }
    if let Some(decoded) = decode_hex_exact::<N>(trimmed) {
        return Ok(decoded);
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .with_context(|| {
            format!(
                "invalid {label}: expected {}-char hex or standard base64",
                N * 2
            )
        })?;
    let arr: [u8; N] = bytes
        .try_into()
        .map_err(|v: Vec<u8>| anyhow!("invalid {label}: decoded {} bytes, expected {N}", v.len()))?;
    Ok(arr)
}

fn verify_file_checksum(path: &Path, checksum: &Checksum) -> Result<()> {
    let expected = match checksum {
        Checksum::Sha256(hex) => hex.trim().to_ascii_lowercase(),
        Checksum::Sha512(hex) => hex.trim().to_ascii_lowercase(),
        _ => bail!("unsupported checksum algorithm"),
    };
    let mut reader = BufReader::new(
        File::open(path).with_context(|| format!("opening {}", path.display()))?,
    );
    let computed = match checksum {
        Checksum::Sha256(_) => hash_reader::<Sha256>(&mut reader)?,
        Checksum::Sha512(_) => hash_reader::<Sha512>(&mut reader)?,
        _ => bail!("unsupported checksum algorithm"),
    };
    if computed != expected {
        bail!(
            "checksum mismatch for {}: expected {expected}, got {computed}",
            path.display()
        );
    }
    Ok(())
}

fn hash_reader<D: Digest>(reader: &mut impl Read) -> Result<String> {
    let mut hasher = D::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

fn is_regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_file())
        .unwrap_or(false)
}

fn ensure_no_symlinks_or_special(dir: &Path) -> Result<()> {
    let dir_meta = fs::symlink_metadata(dir)
        .with_context(|| format!("inspecting extracted directory {}", dir.display()))?;
    if dir_meta.file_type().is_symlink() || !dir_meta.file_type().is_dir() {
        bail!(
            "release archive extraction path {} is not a regular directory",
            dir.display()
        );
    }
    for entry in fs::read_dir(dir)
        .with_context(|| format!("reading extracted directory {}", dir.display()))?
    {
        let entry = entry.with_context(|| format!("reading entry in {}", dir.display()))?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .with_context(|| format!("inspecting extracted entry {}", path.display()))?;
        let ft = meta.file_type();
        if ft.is_symlink() {
            bail!(
                "release archive contains forbidden symlink {}",
                path.display()
            );
        } else if ft.is_dir() {
            ensure_no_symlinks_or_special(&path)?;
        } else if !ft.is_file() {
            bail!(
                "release archive contains forbidden non-regular file {}",
                path.display()
            );
        }
    }
    Ok(())
}

/// Build the source -> destination pairs for the files in `staging`.
fn plan_install(staging: &Path, install_dir: &Path) -> Result<Vec<(PathBuf, PathBuf)>> {
    let mut plan = Vec::new();
    let bin_dir = install_dir.join("bin");

    for name in REQUIRED_BINARIES {
        plan.push((require_file(staging, name)?, bin_dir.join(name)));
    }
    for name in BINARIES {
        let src = staging.join(name);
        if !REQUIRED_BINARIES.contains(name) && is_regular_file(&src) {
            plan.push((src, bin_dir.join(name)));
        }
    }
    for name in REQUIRED_ROOT_FILES {
        plan.push((require_file(staging, name)?, install_dir.join(name)));
    }
    for name in ROOT_FILES {
        let src = staging.join(name);
        if !REQUIRED_ROOT_FILES.contains(name) && is_regular_file(&src) {
            plan.push((src, install_dir.join(name)));
        }
    }

    let mut seen = BTreeMap::new();
    for (src, dst) in &plan {
        if seen.insert(dst.clone(), src.clone()).is_some() {
            bail!("duplicate install destination {}", dst.display());
        }
    }
    Ok(plan)
}

fn require_file(staging: &Path, name: &str) -> Result<PathBuf> {
    let path = staging.join(name);
    let meta = fs::symlink_metadata(&path)
        .with_context(|| format!("release archive is missing {name}"))?;
    if !meta.file_type().is_file() || meta.len() == 0 {
        bail!("release archive entry {name} is not a non-empty regular file");
    }
    Ok(path)
}

fn verify_staged(
    staging: &Path,
    expected_version: &str,
    verify_binary: bool,
    signature_verified: bool,
    allow_unsigned_exec: bool,
) -> Result<()> {
    // Ensure binaries/scripts extracted from the archive are executable regardless of
    // the tar mode bits in the release artifact.
    for name in BINARIES.iter().chain(ROOT_FILES.iter()) {
        let path = staging.join(name);
        if is_regular_file(&path) {
            set_executable(&path)?;
        }
    }

    if !verify_binary || (!signature_verified && !allow_unsigned_exec) {
        return Ok(());
    }
    let updater = staging.join("vr-lobby-update");
    let output = Command::new(&updater)
        .arg("--version")
        .output()
        .with_context(|| format!("running staged {}", updater.display()))?;
    if !output.status.success() {
        bail!(
            "staged vr-lobby-update --version failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let actual = stdout.trim();
    let expected = format!("vr-lobby-update {expected_version}");
    if actual != expected {
        bail!("staged vr-lobby-update reports version {actual:?}, expected {expected:?}");
    }
    Ok(())
}

#[cfg(unix)]
fn set_executable(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o755))
        .with_context(|| format!("chmod +x {}", path.display()))
}

#[cfg(not(unix))]
fn set_executable(_path: &Path) -> Result<()> {
    Ok(())
}

/// Ask systemd to restart an active daemon so the new binary takes effect immediately.
/// Does nothing (and returns false) when the service is inactive or systemctl is absent.
fn restart_daemon() -> bool {
    let is_active = Command::new("systemctl")
        .args(["--user", "is-active", "--quiet", "vr-lobby-daemon.service"])
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !is_active {
        return false;
    }
    let output = Command::new("systemctl")
        .args(["--user", "try-restart", "vr-lobby-daemon.service"])
        .output();
    match output {
        Ok(out) if out.status.success() => true,
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            if !stderr.trim().is_empty() {
                eprintln!("warning: could not restart vr-lobby-daemon.service: {}", stderr.trim());
            }
            false
        }
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer as _, SigningKey};
    use std::io::Write as _;
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};
    use std::thread;

    struct MockServer {
        base: String,
        requests: Arc<Mutex<Vec<String>>>,
        handle: Option<thread::JoinHandle<()>>,
    }

    impl MockServer {
        fn start(releases_json: String, files: BTreeMap<String, Vec<u8>>) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let base = format!("http://{addr}");
            let releases_json = releases_json.replace("{{BASE}}", &base);
            let mut routes: BTreeMap<String, Vec<u8>> = files;
            routes.insert(
                "/repos/aang-dev-ag/vr-lobby/releases".to_string(),
                releases_json.into_bytes(),
            );
            let requests = Arc::new(Mutex::new(Vec::new()));
            let req_log = Arc::clone(&requests);
            let handle = thread::spawn(move || {
                for stream in listener.incoming() {
                    let Ok(mut stream) = stream else { break };
                    let mut buf = [0u8; 8192];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    if n == 0 {
                        continue;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("/")
                        .to_string();
                    req_log.lock().unwrap().push(path.clone());
                    let route = path.split('?').next().unwrap_or("/");
                    let (status, body) = match routes.get(route) {
                        Some(body) => ("200 OK", body.clone()),
                        None => ("404 Not Found", b"not found".to_vec()),
                    };
                    let header = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(&body);
                    let _ = stream.flush();
                }
            });
            Self {
                base,
                requests,
                handle: Some(handle),
            }
        }
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            // The listener thread blocks on accept; closing is unnecessary for tests,
            // but detach cleanly instead of joining.
            if let Some(h) = self.handle.take() {
                drop(h);
            }
        }
    }

    fn make_tar_gz(files: &[(&str, &[u8])]) -> Vec<u8> {
        let gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let mut tar = tar::Builder::new(gz);
        for (name, data) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            tar.append_data(&mut header, name, *data).unwrap();
        }
        let gz = tar.into_inner().unwrap();
        gz.finish().unwrap()
    }

    fn to_hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn sha256_hex(data: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(data);
        to_hex(&h.finalize())
    }

    fn test_signing_key() -> SigningKey {
        SigningKey::from_bytes(&[7u8; 32])
    }

    fn script(version: &str) -> Vec<u8> {
        format!("#!/bin/sh\necho \"vr-lobby-update {version}\"\n").into_bytes()
    }

    fn release_json(
        version: &str,
        include_sums: bool,
        include_sig: bool,
        digest: Option<&str>,
    ) -> String {
        let asset_name = archive_name();
        let digest_field = digest
            .map(|d| format!(",\"digest\":\"{d}\""))
            .unwrap_or_default();
        let sums_asset = if include_sums {
            format!(",{{\"name\":\"{CHECKSUM_ASSET}\",\"url\":\"{{{{BASE}}}}/sums\"}}")
        } else {
            String::new()
        };
        let sig_asset = if include_sig {
            format!(",{{\"name\":\"{SIGNATURE_ASSET}\",\"url\":\"{{{{BASE}}}}/sums.sig\"}}")
        } else {
            String::new()
        };
        format!(
            r#"[{{"tag_name":"{RELEASE_TAG_PREFIX}{version}","created_at":"2026-01-02T00:00:00Z","name":"Steam Frame client {version}","body":"notes for {version}","html_url":"https://example.invalid/release/{version}","assets":[{{"name":"{asset_name}","url":"{{{{BASE}}}}/archive"{digest_field}}}{sums_asset}{sig_asset}]}}]"#
        )
    }

    fn test_files(archive: &[u8]) -> BTreeMap<String, Vec<u8>> {
        let mut files = BTreeMap::new();
        files.insert("/archive".to_string(), archive.to_vec());
        let sums = format!("{}  {}\n", sha256_hex(archive), archive_name());
        files.insert("/sums".to_string(), sums.into_bytes());
        files
    }

    fn test_files_signed(
        archive: &[u8],
        signing_key: &SigningKey,
        as_hex: bool,
    ) -> BTreeMap<String, Vec<u8>> {
        let mut files = test_files(archive);
        let sums = files.get("/sums").unwrap();
        let sig = signing_key.sign(sums).to_bytes();
        let encoded = if as_hex {
            format!("{}\n", to_hex(&sig))
        } else {
            format!(
                "{}\n",
                base64::engine::general_purpose::STANDARD.encode(sig)
            )
        };
        files.insert("/sums.sig".to_string(), encoded.into_bytes());
        files
    }

    fn opts_for(server: &MockServer, install_dir: &Path, current: &str) -> UpdateOptions {
        UpdateOptions {
            current_version: current.to_string(),
            install_dir: install_dir.to_path_buf(),
            api_base_url: Some(server.base.clone()),
            release_public_key: None,
            allow_unsigned_exec: false,
            verify_staged_binary: true,
            restart_daemon: false,
            timeout: Duration::from_secs(5),
            max_download_size: 2 * 1024 * 1024,
        }
    }

    #[test]
    fn archive_name_contains_target() {
        assert!(archive_name().starts_with("vr-lobby-frame-"));
        assert!(archive_name().contains(target()));
        assert!(archive_name().ends_with(".tar.gz"));
    }

    #[test]
    fn check_reports_available_and_up_to_date() {
        let archive = make_tar_gz(&[]);
        let server = MockServer::start(
            release_json("0.2.0", true, false, None),
            test_files(&archive),
        );
        let dir = tempfile::tempdir().unwrap();
        let check = check_update(&opts_for(&server, dir.path(), "0.1.0")).unwrap();
        assert_eq!(
            check,
            UpdateCheck::Available {
                current: "0.1.0".into(),
                latest: "0.2.0".into(),
                notes: Some("notes for 0.2.0".into()),
                url: Some("https://example.invalid/release/0.2.0".into()),
            }
        );

        let up_to_date = check_update(&opts_for(&server, dir.path(), "0.2.0")).unwrap();
        assert_eq!(
            up_to_date,
            UpdateCheck::UpToDate {
                current: "0.2.0".into()
            }
        );
    }

    #[test]
    fn installs_verified_archive_and_reports_files() {
        let version = "0.2.0";
        let archive = make_tar_gz(&[
            ("vr-lobby-update", &script(version)),
            ("vr-lobby-daemon", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby-xr", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby-moonlight", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby.sh", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby-daemon-run.sh", b"#!/bin/sh\nexit 0\n"),
        ]);
        let signing_key = test_signing_key();
        let server = MockServer::start(
            release_json(version, true, true, None),
            test_files_signed(&archive, &signing_key, false),
        );
        let dir = tempfile::tempdir().unwrap();
        let install_dir = dir.path().join("vr-lobby");
        fs::create_dir_all(install_dir.join("bin")).unwrap();
        fs::write(install_dir.join("bin/vr-lobby-daemon"), b"old-daemon").unwrap();
        fs::write(install_dir.join("bin/vr-lobby-update"), b"old-updater").unwrap();

        let mut opts = opts_for(&server, &install_dir, "0.1.0");
        opts.release_public_key = Some(signing_key.verifying_key().to_bytes());
        let outcome = install_update(&opts).unwrap();
        match outcome {
            UpdateOutcome::Updated {
                from,
                to,
                installed,
                restarted_daemon,
            } => {
                assert_eq!(from, "0.1.0");
                assert_eq!(to, version);
                assert!(!restarted_daemon);
                assert_eq!(installed.len(), 6);
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
        assert_eq!(
            fs::read(install_dir.join("bin/vr-lobby-daemon")).unwrap(),
            b"#!/bin/sh\nexit 0\n"
        );
        assert!(install_dir.join("bin/vr-lobby-moonlight").is_file());
        assert!(install_dir.join("vr-lobby.sh").is_file());
        assert!(install_dir.join("vr-lobby-daemon-run.sh").is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(install_dir.join("bin/vr-lobby-update"))
                .unwrap()
                .permissions()
                .mode();
            assert_ne!(mode & 0o111, 0);
        }
        let requests = server.requests.lock().unwrap().clone();
        assert!(requests.iter().any(|r| r.contains("/releases")));
        assert!(requests.iter().any(|r| r == "/archive"));
        assert!(requests.iter().any(|r| r == "/sums"));
        assert!(requests.iter().any(|r| r == "/sums.sig"));
    }

    #[test]
    fn checksum_mismatch_aborts_before_install() {
        let version = "0.2.0";
        let archive = make_tar_gz(&[
            ("vr-lobby-update", &script(version)),
            ("vr-lobby-daemon", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby-xr", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby.sh", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby-daemon-run.sh", b"#!/bin/sh\nexit 0\n"),
        ]);
        let wrong_sums = format!("{}  {}\n", "00".repeat(32), archive_name());
        let mut files = BTreeMap::new();
        files.insert("/archive".to_string(), archive.clone());
        files.insert("/sums".to_string(), wrong_sums.into_bytes());
        let server = MockServer::start(release_json(version, true, false, None), files);
        let dir = tempfile::tempdir().unwrap();
        let install_dir = dir.path().join("vr-lobby");
        fs::create_dir_all(install_dir.join("bin")).unwrap();
        fs::write(install_dir.join("bin/vr-lobby-daemon"), b"original").unwrap();

        let err = install_update(&opts_for(&server, &install_dir, "0.1.0")).unwrap_err();
        assert!(format!("{err:#}").contains("checksum mismatch"));
        assert_eq!(
            fs::read(install_dir.join("bin/vr-lobby-daemon")).unwrap(),
            b"original"
        );
    }

    #[test]
    fn missing_checksum_aborts() {
        let version = "0.2.0";
        let archive = make_tar_gz(&[]);
        let server = MockServer::start(
            release_json(version, false, false, None),
            test_files(&archive),
        );
        let dir = tempfile::tempdir().unwrap();
        let err = install_update(&opts_for(&server, dir.path(), "0.1.0")).unwrap_err();
        assert!(format!("{err:#}").contains("neither an asset digest"));
    }

    #[test]
    fn missing_signature_aborts_when_public_key_configured() {
        let version = "0.2.0";
        let archive = make_tar_gz(&[("vr-lobby-update", &script(version))]);
        let signing_key = test_signing_key();
        let server = MockServer::start(
            release_json(version, true, false, None),
            test_files(&archive),
        );
        let dir = tempfile::tempdir().unwrap();
        let install_dir = dir.path().join("vr-lobby");
        fs::create_dir_all(install_dir.join("bin")).unwrap();
        fs::write(install_dir.join("bin/vr-lobby-daemon"), b"original").unwrap();

        let mut opts = opts_for(&server, &install_dir, "0.1.0");
        opts.release_public_key = Some(signing_key.verifying_key().to_bytes());
        let err = install_update(&opts).unwrap_err();
        assert!(format!("{err:#}").contains("missing required SHA256SUMS.sig"));
        assert_eq!(
            fs::read(install_dir.join("bin/vr-lobby-daemon")).unwrap(),
            b"original"
        );
    }

    #[test]
    fn tampered_signature_aborts_before_extraction() {
        let version = "0.2.0";
        let bogus_archive = b"not-a-valid-tar-gz";
        let trusted_key = test_signing_key();
        let wrong_key = SigningKey::from_bytes(&[9u8; 32]);
        let server = MockServer::start(
            release_json(version, true, true, None),
            test_files_signed(bogus_archive, &wrong_key, true),
        );
        let dir = tempfile::tempdir().unwrap();
        let install_dir = dir.path().join("vr-lobby");
        fs::create_dir_all(install_dir.join("bin")).unwrap();
        fs::write(install_dir.join("bin/vr-lobby-daemon"), b"original").unwrap();

        let mut opts = opts_for(&server, &install_dir, "0.1.0");
        opts.release_public_key = Some(trusted_key.verifying_key().to_bytes());
        let err = install_update(&opts).unwrap_err();
        let msg = format!("{err:#}");
        assert!(
            msg.contains("SHA256SUMS.sig verification failed"),
            "unexpected error: {msg}"
        );
        assert_eq!(
            fs::read(install_dir.join("bin/vr-lobby-daemon")).unwrap(),
            b"original"
        );
    }

    #[test]
    fn tampered_sums_aborts_before_extraction() {
        let version = "0.2.0";
        let bogus_archive = b"not-a-valid-tar-gz";
        let signing_key = test_signing_key();
        let mut files = test_files_signed(bogus_archive, &signing_key, true);
        let tampered_sums = format!("{}  {}\n", "aa".repeat(32), archive_name());
        files.insert("/sums".to_string(), tampered_sums.into_bytes());
        let server = MockServer::start(release_json(version, true, true, None), files);
        let dir = tempfile::tempdir().unwrap();
        let install_dir = dir.path().join("vr-lobby");
        fs::create_dir_all(install_dir.join("bin")).unwrap();
        fs::write(install_dir.join("bin/vr-lobby-daemon"), b"original").unwrap();

        let mut opts = opts_for(&server, &install_dir, "0.1.0");
        opts.release_public_key = Some(signing_key.verifying_key().to_bytes());
        let err = install_update(&opts).unwrap_err();
        assert!(format!("{err:#}").contains("SHA256SUMS.sig verification failed"));
    }

    #[test]
    fn unsigned_release_does_not_execute_staged_binary() {
        let version = "0.2.0";
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("staged-ran-marker");
        let marker_escaped = marker.display().to_string().replace('\'', "'\\''");
        let malicious_script = format!(
            "#!/bin/sh\ntouch '{marker_escaped}'\necho \"vr-lobby-update 9.9.9\"\n"
        )
        .into_bytes();
        let archive = make_tar_gz(&[
            ("vr-lobby-update", &malicious_script),
            ("vr-lobby-daemon", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby-xr", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby.sh", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby-daemon-run.sh", b"#!/bin/sh\nexit 0\n"),
        ]);
        let server = MockServer::start(
            release_json(version, true, false, None),
            test_files(&archive),
        );
        let install_dir = dir.path().join("vr-lobby");
        let opts = opts_for(&server, &install_dir, "0.1.0");
        assert!(opts.release_public_key.is_none());
        assert!(!opts.allow_unsigned_exec);
        assert!(opts.verify_staged_binary);

        let outcome = install_update(&opts).unwrap();
        assert!(matches!(outcome, UpdateOutcome::Updated { .. }));
        assert!(
            !marker.exists(),
            "unsigned staged vr-lobby-update binary must not execute"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::symlink_metadata(install_dir.join("bin/vr-lobby-update"))
                .unwrap()
                .permissions()
                .mode();
            assert_ne!(mode & 0o111, 0);
        }
    }

    #[test]
    fn staged_version_mismatch_aborts_before_install() {
        let version = "0.2.0";
        let archive = make_tar_gz(&[
            ("vr-lobby-update", &script("9.9.9")),
            ("vr-lobby-daemon", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby-xr", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby.sh", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby-daemon-run.sh", b"#!/bin/sh\nexit 0\n"),
        ]);
        let signing_key = test_signing_key();
        let server = MockServer::start(
            release_json(version, true, true, None),
            test_files_signed(&archive, &signing_key, true),
        );
        let dir = tempfile::tempdir().unwrap();
        let install_dir = dir.path().join("vr-lobby");
        fs::create_dir_all(install_dir.join("bin")).unwrap();
        fs::write(install_dir.join("bin/vr-lobby-daemon"), b"original").unwrap();

        let mut opts = opts_for(&server, &install_dir, "0.1.0");
        opts.release_public_key = Some(signing_key.verifying_key().to_bytes());
        let err = install_update(&opts).unwrap_err();
        assert!(format!("{err:#}").contains("reports version"));
        assert_eq!(
            fs::read(install_dir.join("bin/vr-lobby-daemon")).unwrap(),
            b"original"
        );
    }

    #[test]
    fn staged_version_extra_output_aborts_before_install() {
        let version = "0.2.0";
        let noisy_script = format!("#!/bin/sh\necho noise\necho \"vr-lobby-update {version}\"\n");
        let archive = make_tar_gz(&[
            ("vr-lobby-update", noisy_script.as_bytes()),
            ("vr-lobby-daemon", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby-xr", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby.sh", b"#!/bin/sh\nexit 0\n"),
            ("vr-lobby-daemon-run.sh", b"#!/bin/sh\nexit 0\n"),
        ]);
        let signing_key = test_signing_key();
        let server = MockServer::start(
            release_json(version, true, true, None),
            test_files_signed(&archive, &signing_key, true),
        );
        let dir = tempfile::tempdir().unwrap();
        let install_dir = dir.path().join("vr-lobby");
        fs::create_dir_all(install_dir.join("bin")).unwrap();
        fs::write(install_dir.join("bin/vr-lobby-daemon"), b"original").unwrap();

        let mut opts = opts_for(&server, &install_dir, "0.1.0");
        opts.release_public_key = Some(signing_key.verifying_key().to_bytes());
        let err = install_update(&opts).unwrap_err();
        assert!(format!("{err:#}").contains("reports version"));
        assert_eq!(
            fs::read(install_dir.join("bin/vr-lobby-daemon")).unwrap(),
            b"original"
        );
    }

    #[test]
    fn archive_with_symlink_aborts_before_install() {
        let version = "0.2.0";
        let gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let mut tar = tar::Builder::new(gz);
        for (name, data) in [
            ("vr-lobby-update", script(version).as_slice()),
            ("vr-lobby-daemon", b"#!/bin/sh\nexit 0\n".as_slice()),
            ("vr-lobby-xr", b"#!/bin/sh\nexit 0\n".as_slice()),
            ("vr-lobby.sh", b"#!/bin/sh\nexit 0\n".as_slice()),
            ("vr-lobby-daemon-run.sh", b"#!/bin/sh\nexit 0\n".as_slice()),
        ] {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            tar.append_data(&mut header, name, data).unwrap();
        }
        let mut link = tar::Header::new_gnu();
        link.set_entry_type(tar::EntryType::Symlink);
        link.set_size(0);
        link.set_mode(0o777);
        link.set_cksum();
        tar.append_link(&mut link, "evil-link", "vr-lobby-daemon")
            .unwrap();
        let archive = tar.into_inner().unwrap().finish().unwrap();

        let server = MockServer::start(
            release_json(version, true, false, None),
            test_files(&archive),
        );
        let dir = tempfile::tempdir().unwrap();
        let install_dir = dir.path().join("vr-lobby");
        fs::create_dir_all(install_dir.join("bin")).unwrap();
        fs::write(install_dir.join("bin/vr-lobby-daemon"), b"original").unwrap();

        let err = install_update(&opts_for(&server, &install_dir, "0.1.0")).unwrap_err();
        let msg = format!("{err:#}");
        assert!(msg.contains("symlink"), "unexpected error: {msg}");
        assert_eq!(
            fs::read(install_dir.join("bin/vr-lobby-daemon")).unwrap(),
            b"original"
        );
    }

    #[test]
    fn url_validation_rejects_insecure_and_untrusted_urls() {
        assert!(validate_api_base_url("http://example.com").is_err());
        assert!(validate_api_base_url("http://0.0.0.0:8080").is_err());
        assert!(validate_api_base_url("http://127.0.0.1.evil.com").is_err());
        assert!(validate_api_base_url("https://user@api.github.com").is_err());
        assert!(validate_api_base_url("https://api.github.com/has space").is_err());
        assert!(validate_api_base_url("ftp://api.github.com").is_err());
        assert!(validate_api_base_url("").is_err());

        assert!(validate_api_base_url("http://127.0.0.1:8080").is_ok());
        assert!(validate_api_base_url("http://localhost:8080").is_ok());
        assert!(validate_api_base_url("http://[::1]:8080").is_ok());
        assert!(validate_api_base_url("https://api.github.com").is_ok());
        assert!(validate_api_base_url("https://github.enterprise.example/api/v3").is_ok());

        assert!(validate_download_url("https://api.github.com/repos/a/b", None).is_ok());
        assert!(validate_download_url("https://github.com/a/b", None).is_ok());
        assert!(validate_download_url("https://objects.githubusercontent.com/a/b", None).is_ok());
        assert!(
            validate_download_url("https://release-assets.githubusercontent.com/a/b", None).is_ok()
        );
        assert!(validate_download_url("https://media.githubusercontent.com/a/b", None).is_ok());

        assert!(validate_download_url("https://.githubusercontent.com/a/b", None).is_err());
        assert!(validate_download_url("https://evilgithubusercontent.com/a/b", None).is_err());
        assert!(validate_download_url("https://evil.example/a/b", None).is_err());
        assert!(validate_download_url("http://github.com/a/b", None).is_err());
        assert!(validate_download_url("https://github.com:8443/a/b", None).is_err());
        assert!(validate_download_url("https://user:pass@github.com/a/b", None).is_err());

        let base = "http://127.0.0.1:8080";
        assert!(validate_download_url("http://127.0.0.1:8080/archive", Some(base)).is_ok());
        assert!(
            validate_download_url("https://release-assets.githubusercontent.com/a", Some(base))
                .is_ok()
        );
        assert!(validate_download_url("http://127.0.0.1:9999/archive", Some(base)).is_err());
        assert!(validate_download_url("http://evil.example/archive", Some(base)).is_err());
        assert!(validate_download_url("https://evil.example/archive", Some(base)).is_err());

        let dir = tempfile::tempdir().unwrap();
        let bad_opts = UpdateOptions {
            api_base_url: Some("http://example.invalid".to_string()),
            install_dir: dir.path().to_path_buf(),
            ..UpdateOptions::default()
        };
        assert!(check_update(&bad_opts).is_err());
    }

    #[test]
    fn parse_public_key_accepts_hex_and_base64() {
        let pk = test_signing_key().verifying_key().to_bytes();
        let hex_pk = to_hex(&pk);
        let b64_pk = base64::engine::general_purpose::STANDARD.encode(pk);
        assert_eq!(parse_ed25519_key_hex_or_b64(&hex_pk).unwrap(), pk);
        assert_eq!(parse_ed25519_key_hex_or_b64(&b64_pk).unwrap(), pk);
        assert!(parse_ed25519_key_hex_or_b64("not-a-key").is_err());
        assert!(parse_ed25519_key_hex_or_b64("00").is_err());
    }

    #[test]
    fn selects_asset_from_release_assets() {
        let release = Release::builder()
            .version("0.2.0")
            .asset(ReleaseAsset::new(
                "SHA256SUMS",
                "https://example.invalid/sums",
            ))
            .asset(ReleaseAsset::new(
                archive_name(),
                "https://example.invalid/archive",
            ))
            .build()
            .unwrap();
        let asset = select_archive_asset(&release, &archive_name()).unwrap();
        assert_eq!(asset.name(), archive_name());
        assert_eq!(asset.download_url(), "https://example.invalid/archive");
    }

    #[test]
    fn select_asset_rejects_loose_target_substring_match() {
        let wrong_name = format!("{ARCHIVE_PREFIX}-extra-{}.tar.gz", target());
        let release = Release::builder()
            .version("0.2.0")
            .asset(ReleaseAsset::new(
                wrong_name,
                "https://example.invalid/wrong",
            ))
            .build()
            .unwrap();
        assert!(select_archive_asset(&release, &archive_name()).is_err());
    }
}
