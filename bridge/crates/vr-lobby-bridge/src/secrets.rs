//! Secrets are never in the configuration, an argument or a log: the configuration names where one
//! is (`keyring:<name>`, `file:<path>` or `env:<VARIABLE>`), and [`Secret`] does not print.

use std::fmt;
use std::str::FromStr;

use crate::paths::Paths;

/// The service name of the bridge's entries in the OS credential store.
pub const KEYRING_SERVICE: &str = "vr-lobby-bridge";

/// A token or key. Its `Debug` and `Display` do not show it; [`Secret::expose`] does.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// The value itself, to send or compare. Never log it.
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecretRef {
    Keyring(String),
    File(String),
    Env(String),
}

impl FromStr for SecretRef {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, String> {
        let shape = "must be keyring:<name>, file:<path> or env:<VARIABLE>; the secret itself does not belong in the configuration";
        let (kind, rest) = s.split_once(':').ok_or(shape)?;
        if rest.is_empty() {
            return Err(shape.into());
        }
        match kind {
            "keyring" => Ok(Self::Keyring(rest.into())),
            "file" => Ok(Self::File(rest.into())),
            "env"
                if rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                    && !rest.starts_with(|c: char| c.is_ascii_digit()) =>
            {
                Ok(Self::Env(rest.into()))
            }
            _ => Err(shape.into()),
        }
    }
}

/// The OS credential store: Credential Manager, Keychain or the Secret Service.
pub trait KeyStore {
    fn get(&self, name: &str) -> Result<Option<Secret>, String>;
    fn set(&self, name: &str, secret: &Secret) -> Result<(), String>;
}

pub struct OsKeyStore;

impl OsKeyStore {
    fn entry(name: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(KEYRING_SERVICE, name)
            .map_err(|e| format!("the credential store is not available: {e}"))
    }
}

impl KeyStore for OsKeyStore {
    fn get(&self, name: &str) -> Result<Option<Secret>, String> {
        match Self::entry(name)?.get_password() {
            Ok(value) => Ok(Some(Secret(value))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!(
                "cannot read \"{name}\" from the credential store: {e}"
            )),
        }
    }

    fn set(&self, name: &str, secret: &Secret) -> Result<(), String> {
        Self::entry(name)?
            .set_password(secret.expose())
            .map_err(|e| format!("cannot store \"{name}\" in the credential store: {e}"))
    }
}

/// The secret that `reference` names.
pub fn resolve(
    reference: &SecretRef,
    paths: &Paths,
    keys: &dyn KeyStore,
) -> Result<Secret, String> {
    let value = match reference {
        SecretRef::Keyring(name) => keys
            .get(name)?
            .ok_or_else(|| format!("the credential store has no \"{name}\"; store it with `vr-lobby-bridge secret set {name}`"))?
            .0,
        SecretRef::Env(name) => std::env::var(name).map_err(|_| format!("the variable {name} is not set"))?,
        SecretRef::File(path) => {
            let file = paths.resolve(path);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(&file)
                    .map_err(|e| format!("cannot read {}: {e}", file.display()))?
                    .permissions()
                    .mode();
                if mode & 0o077 != 0 {
                    return Err(format!("{} can be read by others: run `chmod 600` on it", file.display()));
                }
            }
            std::fs::read_to_string(&file).map_err(|e| format!("cannot read {}: {e}", file.display()))?
        }
    };
    let value = cleaned(&value);
    if value.is_empty() {
        return Err("the secret is empty".into());
    }
    Ok(Secret(value.into()))
}

/// A secret as it was typed, piped or saved. Windows PowerShell and Notepad put a byte order
/// mark in front, which is not white space.
pub fn cleaned(value: &str) -> &str {
    value.trim_start_matches('\u{feff}').trim()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    pub struct MemoryStore(pub Mutex<HashMap<String, Secret>>);

    impl KeyStore for MemoryStore {
        fn get(&self, name: &str) -> Result<Option<Secret>, String> {
            Ok(self.0.lock().unwrap().get(name).cloned())
        }
        fn set(&self, name: &str, secret: &Secret) -> Result<(), String> {
            self.0.lock().unwrap().insert(name.into(), secret.clone());
            Ok(())
        }
    }

    #[test]
    fn a_byte_order_mark_and_line_ends_are_not_part_of_a_secret() {
        assert_eq!(cleaned("\u{feff}abc\r\n"), "abc");
        assert_eq!(cleaned(" abc "), "abc");
    }

    #[test]
    fn references_are_resolved_and_values_do_not_print() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::new(dir.path());
        let keys = MemoryStore::default();
        keys.set("t", &Secret::new("s3cret")).unwrap();
        let from_keys = resolve(&"keyring:t".parse().unwrap(), &paths, &keys).unwrap();
        assert_eq!(from_keys.expose(), "s3cret");
        assert_eq!(
            format!("{from_keys:?} {from_keys}"),
            "[redacted] [redacted]"
        );
        assert!(resolve(&"keyring:none".parse().unwrap(), &paths, &keys).is_err());

        crate::config_store::write_atomic(&dir.path().join("k"), b"abc\n").unwrap();
        assert_eq!(
            resolve(&"file:k".parse().unwrap(), &paths, &keys)
                .unwrap()
                .expose(),
            "abc"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir.path().join("k"), std::fs::Permissions::from_mode(0o644))
                .unwrap();
            assert!(
                resolve(&"file:k".parse().unwrap(), &paths, &keys)
                    .unwrap_err()
                    .contains("chmod 600")
            );
        }
        assert!("sk-live-123".parse::<SecretRef>().is_err());
        assert!("env:9X".parse::<SecretRef>().is_err());
    }
}
