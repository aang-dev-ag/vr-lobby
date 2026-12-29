//! `vr-lobby-bridge pack check <dir>`: whether a folder of the repository (`pack/`) is a pack
//! that the bridge would take, before it is published. The same code as the bridge runs on a
//! pack it has fetched ([`super::validate`]), so that what passes here is not refused there.

use std::path::{Path, PathBuf};

use anyhow::{Result, anyhow};
use clap::Subcommand;

use super::{Fetched, HEADER, INDEX, Index, MAX_FILE_BYTES, MAX_INDEX_BYTES};
use crate::ext::script;

/// Beside the pack in the repository, for whoever reads the folder. Not published.
pub const README: &str = "README.md";

#[derive(Subcommand)]
pub enum PackCommand {
    /// Check a folder that is to be published as the shared pack (the repository's `pack/`).
    Check {
        /// The folder: `extensions.toml` and the folders it names.
        dir: PathBuf,
        /// The SHA256SUMS made for it: checked to list exactly these files.
        #[arg(long)]
        index: Option<PathBuf>,
    },
}

/// The index of `files` as the publisher writes it: the header, then the files by name.
pub fn index_of(files: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut lines: Vec<String> = files
        .iter()
        .map(|(path, data)| format!("{}  {path}", super::sha256(data)))
        .collect();
    lines.sort_by(|a, b| a[66..].cmp(&b[66..]));
    let lines: String = lines.iter().map(|line| format!("{line}\n")).collect();
    format!("{HEADER}\n{lines}").into_bytes()
}

/// What the pack in `dir` gives, and what of it is for a later bridge. `Err`: it would not be
/// used, and why.
pub fn check_dir(dir: &Path, index: Option<&Path>) -> Result<(Vec<String>, Vec<String>), String> {
    let mut names = Vec::new();
    super::files_below(dir, "", 0, &mut names)?;
    names.retain(|name| name != README);
    let mut files = Vec::new();
    for name in names {
        let data = super::read_capped(&dir.join(&name), MAX_FILE_BYTES)?;
        files.push((name, data));
    }
    let listed = match index {
        Some(file) => super::read_capped(file, MAX_INDEX_BYTES)?,
        None => index_of(&files),
    };
    let fetched = Fetched {
        index: listed,
        signature: String::new(),
        files,
    };
    let index = Index::parse(&fetched.index)?;
    fetched.holds(&index)?;
    super::validate(dir, &index, &script::runtime)
}

pub fn run(command: PackCommand) -> Result<()> {
    let PackCommand::Check { dir, index } = command;
    let (used, later) = check_dir(&dir, index.as_deref()).map_err(|why| {
        anyhow!(
            "{} is not a pack the bridge would use: {}",
            dir.display(),
            why.replace("; ", "\n")
        )
    })?;
    for line in used {
        println!("in use: {line}");
    }
    for line in later {
        println!("note: {line}");
    }
    println!(
        "ok: {} would be used as it is ({INDEX} not signed here)",
        dir.display()
    );
    Ok(())
}
