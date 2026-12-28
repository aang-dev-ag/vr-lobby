//! A whole update against a stand-in release server. The programs are shell scripts, so this runs
//! where those do.
#![cfg(unix)]

use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::time::Duration;

use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};
use vr_lobby_updater::{Check, Options, Outcome, check, install, target};

fn script(version: &str) -> Vec<u8> {
    format!("#!/bin/sh\necho \"tool {version}\"\n").into_bytes()
}

fn archive(files: &[(&str, &[u8])]) -> Vec<u8> {
    let gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    let mut tar = tar::Builder::new(gz);
    for (name, data) in files {
        let mut header = tar::Header::new_gnu();
        header.set_size(data.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        tar.append_data(&mut header, name, *data).unwrap();
    }
    tar.into_inner().unwrap().finish().unwrap()
}

fn key() -> SigningKey {
    SigningKey::from_bytes(&[7; 32])
}

struct Release {
    version: &'static str,
    archive: Vec<u8>,
    /// Signed in place of the true sums.
    signed_by: SigningKey,
    served: Option<Vec<u8>>,
}

impl Release {
    fn of(version: &'static str, program: Vec<u8>) -> Self {
        Self {
            version,
            archive: archive(&[("tool", &program), ("extra", b"#!/bin/sh\n")]),
            signed_by: key(),
            served: None,
        }
    }

    /// Serves it, and gives the base address.
    fn serve(self) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let name = format!("tool-{}.tar.gz", target());
        let sum: String = Sha256::digest(&self.archive)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let sums = format!("{sum}  {name}\n").into_bytes();
        let signature = base64::engine::general_purpose::STANDARD
            .encode(self.signed_by.sign(&sums).to_bytes())
            .into_bytes();
        let version = self.version;
        let releases = format!(
            r#"[{{"tag_name":"bridge-v{version}","created_at":"2026-01-02T00:00:00Z","name":"{version}","assets":[{{"name":"{name}","url":"{base}/archive"}},{{"name":"SHA256SUMS","url":"{base}/sums"}},{{"name":"SHA256SUMS.sig","url":"{base}/sig"}}]}}]"#
        );
        let routes = BTreeMap::from([
            ("/repos/o/r/releases".to_owned(), releases.into_bytes()),
            ("/archive".to_owned(), self.served.unwrap_or(self.archive)),
            ("/sums".to_owned(), sums),
            ("/sig".to_owned(), signature),
        ]);
        let described = format!(r#"{{"url":"{base}","name":"{}"}}"#, "x".repeat(1600)).into_bytes();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let mut request = [0; 8192];
                let read = stream.read(&mut request).unwrap_or(0);
                let request = String::from_utf8_lossy(&request[..read]);
                let path = request.split_whitespace().nth(1).unwrap_or("/");
                let path = path.split('?').next().unwrap_or("/");
                // As GitHub does: an asset's address describes the asset, unless the file
                // itself is asked for.
                let wants_file = request
                    .to_ascii_lowercase()
                    .contains("accept: application/octet-stream");
                let is_asset = !path.starts_with("/repos/");
                let (status, body) = match routes.get(path) {
                    Some(_) if is_asset && !wants_file => ("200 OK", described.as_slice()),
                    Some(body) => ("200 OK", body.as_slice()),
                    None => ("404 Not Found", &b""[..]),
                };
                let head = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(body);
            }
        });
        base
    }
}

fn options(base: String, dir: &Path) -> Options {
    Options {
        repository: ("o".into(), "r".into()),
        tag_prefix: "bridge-v".into(),
        archive_prefix: "tool".into(),
        required: vec!["tool".into()],
        optional: vec!["extra".into(), "not-shipped".into()],
        program: "tool".into(),
        current_version: "1.0.0".into(),
        install_dir: dir.into(),
        api_base_url: Some(base),
        public_key: Some(key().verifying_key().to_bytes()),
        timeout: Duration::from_secs(10),
        max_download_bytes: 1024 * 1024,
    }
}

/// An installed version 1.0.0.
fn installed() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("tool"), script("1.0.0")).unwrap();
    dir
}

fn untouched(dir: &Path) {
    assert_eq!(fs::read(dir.join("tool")).unwrap(), script("1.0.0"));
    assert_eq!(fs::read_dir(dir).unwrap().count(), 1, "something was left");
}

#[test]
fn a_signed_release_replaces_what_is_installed() {
    let base = Release::of("1.1.0", script("1.1.0")).serve();
    let dir = installed();
    let options = options(base, dir.path());
    assert_eq!(check(&options).unwrap(), Check::Available("1.1.0".into()));
    untouched(dir.path());
    let Outcome::Installed { version, files } = install(&options).unwrap() else {
        panic!("nothing was installed");
    };
    assert_eq!(version, "1.1.0");
    assert_eq!(files.len(), 2);
    assert_eq!(fs::read(dir.path().join("tool")).unwrap(), script("1.1.0"));
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[test]
fn an_older_release_is_not_installed() {
    let base = Release::of("0.9.0", script("0.9.0")).serve();
    let dir = installed();
    let options = options(base, dir.path());
    assert_eq!(check(&options).unwrap(), Check::UpToDate);
    assert_eq!(install(&options).unwrap(), Outcome::UpToDate);
    untouched(dir.path());
}

#[test]
fn what_is_not_signed_or_not_whole_is_refused() {
    let dir = installed();
    let why = |release: Release, change: fn(&mut Options)| {
        let mut options = options(release.serve(), dir.path());
        change(&mut options);
        let error = format!("{:#}", install(&options).unwrap_err());
        untouched(dir.path());
        error
    };
    let mut forged = Release::of("1.1.0", script("1.1.0"));
    forged.signed_by = SigningKey::from_bytes(&[8; 32]);
    assert!(why(forged, |_| {}).contains("not signed"));
    let mut swapped = Release::of("1.1.0", script("1.1.0"));
    swapped.served = Some(archive(&[("tool", &script("1.1.0"))]));
    assert!(why(swapped, |_| {}).contains("checksum"));
    let unkeyed = why(Release::of("1.1.0", script("1.1.0")), |o| {
        o.public_key = None
    });
    assert!(unkeyed.contains("no release key"), "{unkeyed}");
    let other = why(Release::of("1.1.0", script("1.0.5")), |_| {});
    assert!(other.contains("says it is version 1.0.5"), "{other}");
    let missing = why(Release::of("1.1.0", script("1.1.0")), |o| {
        o.required.push("tray".into());
    });
    assert!(missing.contains("no file tray"), "{missing}");
}

#[test]
fn a_program_that_does_not_start_in_place_is_taken_back() {
    // It answers only from the staging folder, whose path has `.update-` in it.
    let fussy = b"#!/bin/sh\ncase \"$0\" in */.update-*) echo \"tool 1.1.0\";; *) exit 1;; esac\n";
    let base = Release::of("1.1.0", fussy.to_vec()).serve();
    let dir = installed();
    let error = format!("{:#}", install(&options(base, dir.path())).unwrap_err());
    assert!(error.contains("the old one is back"), "{error}");
    untouched(dir.path());
}
