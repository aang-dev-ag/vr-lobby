//! What the shared updater (bridge/crates/updater) is told about the Minimal Bridge's releases.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result};
use vr_lobby_updater::{FILES, Options, Outcome, listed_files, parse_public_key, remove_old};

use crate::bridge::{Paths, program_name};

/// The public half of the key releases are signed with (repository variable
/// `VR_LOBBY_RELEASE_PUBKEY`). Here so that a bridge built from source can update too.
const PUBLIC_KEY: &str = "1Hvo8WcPV/JFG3hTsya4zjEmZDKOzV9ch5ucPydlP+8=";
const MAX_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;

fn required() -> Vec<String> {
    vec![
        program_name("vr-lobby-minimal-bridge"),
        program_name("vr-lobby-minimal-bridge-tray"),
    ]
}

fn optional() -> Vec<String> {
    vec![
        program_name("vr-lobby-moonlight"),
        "LICENSE.moonlight".to_owned(),
    ]
}

/// The folder this program was started from.
pub fn install_dir() -> Result<PathBuf> {
    let program = std::env::current_exe().context("where this program is")?;
    let program = std::fs::canonicalize(&program).unwrap_or(program);
    Ok(program
        .parent()
        .context("this program is in no folder")?
        .to_owned())
}

/// Installs a newer release, if there is one. Blocks, and returns its version.
pub fn install(paths: &Paths) -> Result<Option<String>> {
    let options = Options {
        repository: ("aang-dev-ag".to_owned(), "vr-lobby".to_owned()),
        tag_prefix: "minimal-bridge-v".to_owned(),
        archive_prefix: "vr-lobby-minimal-bridge".to_owned(),
        required: required(),
        optional: optional(),
        program: program_name("vr-lobby-minimal-bridge"),
        current_version: paths.version()?,
        install_dir: install_dir()?,
        api_base_url: None,
        public_key: Some(parse_public_key(PUBLIC_KEY)?),
        timeout: Duration::from_secs(120),
        max_download_bytes: MAX_DOWNLOAD_BYTES,
    };
    Ok(match vr_lobby_updater::install(&options)? {
        Outcome::UpToDate => None,
        Outcome::Installed { version, .. } => Some(version),
    })
}

/// Removes what an earlier update moved aside, a few times: it may still be ending.
pub fn clean_up(dir: &Path) {
    let dir = dir.to_owned();
    // With those a release added that this program was not built to know.
    let names: Vec<String> = required()
        .into_iter()
        .chain(optional())
        .chain(listed_files(&dir))
        .chain([FILES.to_owned()])
        .collect();
    std::thread::spawn(move || {
        for wait in [0, 2, 10] {
            std::thread::sleep(Duration::from_secs(wait));
            remove_old(&dir, &names);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_release_key_is_a_key() {
        assert!(parse_public_key(PUBLIC_KEY).is_ok());
    }
}
