//! `vr-lobby-bridge update`: what the shared updater is told about this program.

use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result};
pub use vr_lobby_updater::{Check, Outcome};
use vr_lobby_updater::{Options, parse_public_key, remove_old};

use crate::VERSION;

const REPOSITORY: (&str, &str) = ("aang-dev-ag", "vr-lobby");
const TAG_PREFIX: &str = "bridge-v";
const ARCHIVE_PREFIX: &str = "vr-lobby-bridge";
/// The key releases are signed with, set by the release build. A build without it installs
/// nothing.
const PUBLIC_KEY: Option<&str> = option_env!("VR_LOBBY_RELEASE_PUBKEY");
const MAX_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;

/// The names of an executable of this system.
pub fn program_name(base: &str) -> String {
    format!("{base}{}", std::env::consts::EXE_SUFFIX)
}

fn required() -> Vec<String> {
    let mut files = vec![program_name("vr-lobby-bridge")];
    if cfg!(windows) {
        files.push(program_name("vr-lobby-bridge-tray"));
    }
    files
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

fn options() -> Result<Options> {
    let public_key = PUBLIC_KEY
        .filter(|k| !k.trim().is_empty())
        .map(parse_public_key)
        .transpose()?;
    let program = program_name("vr-lobby-bridge");
    Ok(Options {
        repository: (REPOSITORY.0.to_owned(), REPOSITORY.1.to_owned()),
        tag_prefix: TAG_PREFIX.to_owned(),
        archive_prefix: ARCHIVE_PREFIX.to_owned(),
        required: required(),
        optional: optional(),
        program,
        current_version: VERSION.to_owned(),
        install_dir: install_dir()?,
        api_base_url: None,
        public_key,
        timeout: Duration::from_secs(120),
        max_download_bytes: MAX_DOWNLOAD_BYTES,
    })
}

/// Whether this build carries the key that releases are checked against.
pub fn can_install() -> bool {
    PUBLIC_KEY.is_some_and(|k| !k.trim().is_empty())
}

/// Whether there is a newer release. Blocks.
pub fn check() -> Result<Check> {
    vr_lobby_updater::check(&options()?)
}

/// Installs a newer release over this program, and over the copy that starts at login. Blocks.
pub fn install() -> Result<Outcome> {
    let options = options()?;
    let outcome = vr_lobby_updater::install(&options)?;
    if matches!(outcome, Outcome::Installed { .. })
        && let Err(why) = crate::autostart::refresh(&options.install_dir)
    {
        tracing::warn!("the copy that starts at login was not updated: {why:#}");
        eprintln!("the copy that starts at login was not updated: {why:#}");
    }
    Ok(outcome)
}

/// Removes what an earlier update moved aside. A program that was still running then may still be
/// ending now, so it is tried again a few times, on a thread of its own.
pub fn clean_up() {
    let Ok(dir) = install_dir() else {
        return;
    };
    let names: Vec<String> = required().into_iter().chain(optional()).collect();
    std::thread::spawn(move || {
        for wait in [0, 2, 10] {
            std::thread::sleep(Duration::from_secs(wait));
            remove_old(&dir, &names);
        }
    });
}
