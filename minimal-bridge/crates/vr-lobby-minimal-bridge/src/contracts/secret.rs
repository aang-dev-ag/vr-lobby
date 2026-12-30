//! Secrets: named in the configuration, resolved on this machine, never sent to the page or logged.

use std::fmt;
use std::path::PathBuf;
use std::str::FromStr;

use serde::Deserialize;

/// A resolved secret. It prints as `[redacted]`.
#[derive(Clone)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// The value itself, to put where it is used and nowhere else.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[redacted]")
    }
}

impl fmt::Display for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[redacted]")
    }
}

/// Where a secret is: `keyring:<name>`, `file:<path>` or `env:<VAR>`. Never the secret itself.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Deserialize)]
#[serde(try_from = "String")]
pub enum SecretRef {
    Keyring(String),
    File(PathBuf),
    Env(String),
}

/// Does not repeat what was given: it may be a secret written where its name belongs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("a secret is named as keyring:<name>, file:<path> or env:<VAR>, never written inline")]
pub struct SecretRefError;

impl FromStr for SecretRef {
    type Err = SecretRefError;

    fn from_str(text: &str) -> Result<Self, SecretRefError> {
        match text.split_once(':') {
            Some(("keyring", name)) if !name.is_empty() => Ok(Self::Keyring(name.to_owned())),
            Some(("file", path)) if !path.is_empty() => Ok(Self::File(PathBuf::from(path))),
            Some(("env", var)) if !var.is_empty() && !var.contains('=') => {
                Ok(Self::Env(var.to_owned()))
            }
            _ => Err(SecretRefError),
        }
    }
}

impl TryFrom<String> for SecretRef {
    type Error = SecretRefError;

    fn try_from(text: String) -> Result<Self, SecretRefError> {
        text.parse()
    }
}

pub trait SecretResolver: Send + Sync {
    /// The variables that `env:` references of the configuration name. They are stripped from
    /// every spawned program that does not map them in `env_secrets`.
    fn env_secret_names(&self) -> Vec<String>;

    fn resolve(&self, reference: &SecretRef) -> anyhow::Result<Secret>;
}
