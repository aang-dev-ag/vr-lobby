//! Resolves [`SecretRef`]s from the keyring, a file or the environment, and keeps the pairing
//! token. No value is ever logged or put into an error.

use std::collections::BTreeSet;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use anyhow::{Context, anyhow, bail, ensure};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;

use crate::contracts::{Config, Secret, SecretRef, SecretResolver};

/// Under which the keyring holds the secrets.
const KEYRING_SERVICE: &str = "vr-lobby-minimal-bridge";
const MAX_SECRET_BYTES: u64 = 64 * 1024;
const MIN_TOKEN_CHARS: usize = 32;

#[derive(Debug, Default)]
pub struct HostSecrets {
    env_names: Vec<String>,
}

impl HostSecrets {
    /// Knows every `env:` variable that the configuration names.
    pub fn for_config(config: &Config) -> Self {
        let endpoints = config.features.endpoints.iter();
        let executables = config.features.executables.iter();
        let names: BTreeSet<String> = endpoints
            .filter_map(|endpoint| endpoint.secret_ref.as_ref())
            .chain(executables.flat_map(|executable| executable.env_secrets.values()))
            .filter_map(|reference| match reference {
                SecretRef::Env(name) => Some(name.clone()),
                _ => None,
            })
            .collect();
        Self {
            env_names: names.into_iter().collect(),
        }
    }
}

impl SecretResolver for HostSecrets {
    fn env_secret_names(&self) -> Vec<String> {
        self.env_names.clone()
    }

    fn resolve(&self, reference: &SecretRef) -> anyhow::Result<Secret> {
        let value = match reference {
            SecretRef::Keyring(name) => keyring_entry(name)?
                .get_password()
                .with_context(|| format!("reading keyring:{name}"))?,
            SecretRef::File(path) => read_file(path)?,
            SecretRef::Env(name) => {
                std::env::var(name).map_err(|_| anyhow!("env:{name} is not set, or not text"))?
            }
        };
        ensure!(!value.is_empty(), "a configured secret is empty");
        Ok(Secret::new(value))
    }
}

fn read_file(path: &Path) -> anyhow::Result<String> {
    let shown = path.display();
    let file = fs::File::open(path).with_context(|| format!("opening file:{shown}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = file.metadata()?.permissions().mode();
        ensure!(
            mode & 0o077 == 0,
            "file:{shown} can be read by others: run `chmod 600` on it"
        );
    }
    let mut text = String::new();
    file.take(MAX_SECRET_BYTES)
        .read_to_string(&mut text)
        .with_context(|| format!("reading file:{shown}"))?;
    text.truncate(text.trim_end_matches(['\r', '\n']).len());
    Ok(text)
}

/// Writes through a new file that only this user can read.
fn write_private(path: &Path, value: &str, replace: bool) -> anyhow::Result<()> {
    let folder = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(folder)?;
    let mut file = tempfile::NamedTempFile::new_in(folder)?;
    writeln!(file, "{value}")?;
    if replace {
        file.persist(path)?;
    } else {
        file.persist_noclobber(path)?;
    }
    Ok(())
}

/// Registers the platform's store with `keyring-core`, once.
fn register_keyring() -> anyhow::Result<()> {
    static REGISTERED: OnceLock<Result<(), String>> = OnceLock::new();
    let outcome = REGISTERED.get_or_init(|| {
        #[cfg(target_os = "macos")]
        let store = apple_native_keyring_store::keychain::Store::new();
        // The kernel keyring: what is stored there is gone after a reboot.
        #[cfg(target_os = "linux")]
        let store = linux_keyutils_keyring_store::Store::new();
        #[cfg(windows)]
        let store = windows_native_keyring_store::Store::new();
        let store = store.map_err(|error| error.to_string())?;
        keyring_core::set_default_store(store);
        Ok(())
    });
    outcome
        .clone()
        .map_err(|error| anyhow!("the keyring is not available: {error}"))
}

fn keyring_entry(name: &str) -> anyhow::Result<keyring_core::Entry> {
    register_keyring()?;
    Ok(keyring_core::Entry::new(KEYRING_SERVICE, name)?)
}

/// Writes a secret where a reference says it is. An `env:` one cannot be written.
pub fn store(reference: &SecretRef, value: &Secret) -> anyhow::Result<()> {
    ensure!(!value.expose().is_empty(), "the secret is empty");
    match reference {
        SecretRef::Keyring(name) => keyring_entry(name)?
            .set_password(value.expose())
            .with_context(|| format!("writing keyring:{name}")),
        SecretRef::File(path) => write_private(path, value.expose(), true),
        SecretRef::Env(name) => bail!("env:{name} is set by whoever starts the bridge"),
    }
}

/// 32 random bytes in base64url.
pub fn new_token() -> anyhow::Result<Secret> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)?;
    Ok(Secret::new(URL_SAFE_NO_PAD.encode(bytes)))
}

/// The pairing token's file, beside the configuration.
pub fn token_file(config_dir: &Path) -> PathBuf {
    config_dir.join("token")
}

/// It goes into a URL and a WebSocket subprotocol, so only base64url will do.
fn check_token(token: &str) -> anyhow::Result<()> {
    let url_safe = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
    ensure!(
        token.len() >= MIN_TOKEN_CHARS && token.chars().all(url_safe),
        "a pairing token is at least {MIN_TOKEN_CHARS} characters of A-Z, a-z, 0-9, - and _"
    );
    Ok(())
}

pub fn store_pairing_token(config_dir: &Path, token: &Secret) -> anyhow::Result<()> {
    check_token(token.expose())?;
    write_private(&token_file(config_dir), token.expose(), true)
}

/// Makes the token on first use.
pub fn pairing_token(config_dir: &Path) -> anyhow::Result<Secret> {
    let path = token_file(config_dir);
    if !path.exists() {
        // Losing the race to another process is fine: its token is read below.
        let written = write_private(&path, new_token()?.expose(), false);
        if !path.exists() {
            written?;
        }
    }
    let token = read_file(&path)?;
    check_token(&token)?;
    Ok(Secret::new(token))
}
