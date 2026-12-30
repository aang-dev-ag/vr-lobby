//! Per-host pairing identity storage (client cert/key, pinned server cert, metadata).

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use moonlight_common::crypto::{Certificate, PrivateKey};
use pem::Pem;
use serde::{Deserialize, Serialize};

const CLIENT_CERT_FILE: &str = "client_cert.pem";
const CLIENT_KEY_FILE: &str = "client_key.pem";
const SERVER_CERT_FILE: &str = "server_cert.pem";
const META_FILE: &str = "meta.json";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostMeta {
    pub host: String,
    pub http_port: u16,
    pub unique_id: String,
    pub device_name: String,
}

#[derive(Clone, Debug)]
pub struct StoredIdentity {
    pub client_cert: Certificate,
    pub client_key: PrivateKey,
    pub server_cert: Certificate,
    pub meta: HostMeta,
}

pub fn default_config_dir() -> PathBuf {
    #[cfg(windows)]
    if let Ok(appdata) = std::env::var("APPDATA")
        && !appdata.is_empty()
    {
        return PathBuf::from(appdata).join("vr-lobby").join("moonlight");
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME")
        && !xdg.is_empty()
    {
        return PathBuf::from(xdg).join("vr-lobby").join("moonlight");
    }
    if let Ok(home) = std::env::var("HOME")
        && !home.is_empty()
    {
        return PathBuf::from(home)
            .join(".config")
            .join("vr-lobby")
            .join("moonlight");
    }
    PathBuf::from(".vr-lobby-moonlight")
}

pub fn sanitize_host_key(host: &str) -> String {
    host.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub fn host_dir(config_dir: &Path, host: &str) -> PathBuf {
    config_dir.join("hosts").join(sanitize_host_key(host))
}

pub fn load_identity(config_dir: &Path, host: &str) -> Result<Option<StoredIdentity>> {
    let dir = host_dir(config_dir, host);
    let cert_path = dir.join(CLIENT_CERT_FILE);
    let key_path = dir.join(CLIENT_KEY_FILE);
    let server_path = dir.join(SERVER_CERT_FILE);
    let meta_path = dir.join(META_FILE);

    if !cert_path.exists() || !key_path.exists() || !server_path.exists() {
        return Ok(None);
    }

    let client_cert = read_cert(&cert_path)?;
    let client_key = read_key(&key_path)?;
    let server_cert = read_cert(&server_path)?;
    let meta: HostMeta = if meta_path.exists() {
        let raw = fs::read_to_string(&meta_path)
            .with_context(|| format!("reading {}", meta_path.display()))?;
        serde_json::from_str(&raw).with_context(|| format!("parsing {}", meta_path.display()))?
    } else {
        HostMeta {
            host: host.to_string(),
            http_port: 47989,
            unique_id: moonlight_common::types::http::DEFAULT_UNIQUE_ID.to_string(),
            device_name: "vr-lobby-frame".to_string(),
        }
    };

    Ok(Some(StoredIdentity {
        client_cert,
        client_key,
        server_cert,
        meta,
    }))
}

pub fn save_identity(
    config_dir: &Path,
    host: &str,
    client_cert: &Certificate,
    client_key: &PrivateKey,
    server_cert: &Certificate,
    meta: &HostMeta,
) -> Result<PathBuf> {
    let dir = host_dir(config_dir, host);
    fs::create_dir_all(&dir).with_context(|| format!("creating {}", dir.display()))?;

    let cert_pem = pem::encode(&Pem::from(client_cert.clone()));
    let key_pem = pem::encode(&Pem::from(client_key.clone()));
    let server_pem = pem::encode(&Pem::from(server_cert.clone()));
    let meta_json = serde_json::to_string_pretty(meta)?;

    fs::write(dir.join(CLIENT_CERT_FILE), cert_pem)?;
    let key_path = dir.join(CLIENT_KEY_FILE);
    fs::write(&key_path, key_pem)?;
    restrict_private_key_perms(&key_path)?;
    fs::write(dir.join(SERVER_CERT_FILE), server_pem)?;
    fs::write(dir.join(META_FILE), meta_json)?;

    Ok(dir)
}

#[cfg(unix)]
fn restrict_private_key_perms(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mut perms = fs::metadata(path)?.permissions();
    perms.set_mode(0o600);
    fs::set_permissions(path, perms)
        .with_context(|| format!("setting 0600 permissions on {}", path.display()))
}

#[cfg(not(unix))]
fn restrict_private_key_perms(_path: &Path) -> Result<()> {
    Ok(())
}

fn read_cert(path: &Path) -> Result<Certificate> {
    let raw = fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    let parsed = pem::parse(&raw).with_context(|| format!("parsing PEM {}", path.display()))?;
    if parsed.tag() != "CERTIFICATE" {
        bail!(
            "expected CERTIFICATE PEM in {}, found {}",
            path.display(),
            parsed.tag()
        );
    }
    Certificate::try_from(parsed).map_err(|e| anyhow::anyhow!("{e}"))
}

fn read_key(path: &Path) -> Result<PrivateKey> {
    let raw = fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    let parsed = pem::parse(&raw).with_context(|| format!("parsing PEM {}", path.display()))?;
    if !parsed.tag().ends_with("PRIVATE KEY") {
        bail!(
            "expected PRIVATE KEY PEM in {}, found {}",
            path.display(),
            parsed.tag()
        );
    }
    PrivateKey::try_from(parsed).map_err(|e| anyhow::anyhow!("{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn sanitizes_host_keys_safely() {
        assert_eq!(sanitize_host_key("192.0.2.10"), "192.0.2.10");
        assert_eq!(sanitize_host_key("host-a.local"), "host-a.local");
        assert_eq!(sanitize_host_key("[2001:db8::1]"), "_2001_db8__1_");
        assert_eq!(sanitize_host_key("a/b\\c:47989"), "a_b_c_47989");
    }

    #[test]
    fn save_and_load_identity_roundtrips() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tmp = std::env::temp_dir().join(format!("vr-lobby-moonlight-id-{nanos}"));
        let client_cert = Certificate {
            der: vec![1, 2, 3, 4].into(),
        };
        let client_key = PrivateKey {
            der: vec![5, 6, 7, 8].into(),
        };
        let server_cert = Certificate {
            der: vec![9, 10, 11, 12].into(),
        };
        let meta = HostMeta {
            host: "192.0.2.10".into(),
            http_port: 47989,
            unique_id: "0123456789ABCDEF".into(),
            device_name: "vr-lobby-frame".into(),
        };

        save_identity(
            &tmp,
            "192.0.2.10",
            &client_cert,
            &client_key,
            &server_cert,
            &meta,
        )
        .unwrap();
        let loaded = load_identity(&tmp, "192.0.2.10").unwrap().unwrap();
        assert_eq!(loaded.client_cert.der, client_cert.der);
        assert_eq!(loaded.client_key.der, client_key.der);
        assert_eq!(loaded.server_cert.der, server_cert.der);
        assert_eq!(loaded.meta, meta);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(host_dir(&tmp, "192.0.2.10").join(CLIENT_KEY_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        let _ = fs::remove_dir_all(&tmp);
    }
}
