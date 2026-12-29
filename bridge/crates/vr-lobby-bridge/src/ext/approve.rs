//! What the owner said about the scripts the gate holds back ([`super::trust`]), written down,
//! and `vr-lobby-bridge scripts …`, which shows it and takes it back.
//!
//! This is the only code that writes the approvals. Two things lead here. The question in the
//! lobby ([`super::ask`]) is the usual one: [`write_answer`] is called with the owner's answer to
//! exactly the question that was shown, and with nothing else. The command line is the other,
//! for when no lobby page is at hand: approving there asks for a word typed at a terminal, so a
//! program that merely starts the command approves nothing. No tool of an agent, no script and
//! no message of the other player leads here, and auto-approve, which is about the tools of a
//! hosted agent, has no part in it.

use std::io::{BufRead, IsTerminal, Write};

use anyhow::{Result, anyhow, bail};
use clap::Subcommand;

use super::trust::{Approvals, Blocked};
use crate::config_store::write_atomic;
use crate::overrides;
use crate::paths::Paths;

/// What the owner types to approve.
const WORD: &str = "approve";
/// A hash may be given by its beginning, of at least this many characters.
const MIN_PREFIX: usize = 8;

#[derive(Subcommand)]
pub enum ScriptsCommand {
    /// The scripts that wait for your approval: not sandboxed, and not from this PC.
    Blocked,
    /// Approve one of them, by its hash. Asks you to confirm at the terminal.
    Approve {
        /// The hash `scripts blocked` shows, or its beginning.
        hash: String,
    },
    /// The scripts you approved.
    Approved,
    /// The scripts you refused: they stay blocked and the lobby does not ask about them again.
    Refused,
    /// Take an approval or a refusal back, by its hash. The lobby then asks you again.
    Revoke { hash: String },
}

fn read(paths: &Paths) -> Result<Approvals> {
    let file = paths.approved_scripts();
    let text = overrides::read(&file).map_err(|why| anyhow!("{}: {why}", file.display()))?;
    text.map_or(Ok(Approvals::default()), |t| Approvals::parse(&t))
        .map_err(|why| anyhow!("{}: {why}", file.display()))
}

fn write(paths: &Paths, approvals: &Approvals) -> Result<()> {
    let file = paths.approved_scripts();
    if approvals.is_empty() {
        return match std::fs::remove_file(&file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        };
    }
    let text = approvals.to_toml().map_err(|why| anyhow!(why))?;
    Ok(write_atomic(&file, text.as_bytes())?)
}

/// The one of `blocked` that `hash` names, in full or by its beginning.
fn find<'a>(blocked: &'a [Blocked], hash: &str) -> Result<&'a Blocked> {
    let hash = hash.trim().to_ascii_lowercase();
    if hash.len() < MIN_PREFIX {
        bail!("give at least the first {MIN_PREFIX} characters of the hash");
    }
    let mut found = blocked.iter().filter(|b| b.hash.starts_with(&hash));
    match (found.next(), found.next()) {
        (Some(one), None) => Ok(one),
        // The same text in two places is one approval.
        (Some(one), Some(other)) if one.hash == other.hash && one.language == other.language => {
            Ok(one)
        }
        (Some(_), Some(_)) => bail!("several scripts begin with that; give more of the hash"),
        (None, _) => bail!(
            "no script with that hash waits for approval; `vr-lobby-bridge scripts blocked` \
             lists those that do"
        ),
    }
}

/// Approves the one of `blocked` that `hash` names, if `confirm` says yes to it. `blocked` is
/// what the gate held back just now, so the hash is that of the text as it is on disk.
pub fn approve(
    paths: &Paths,
    blocked: &[Blocked],
    hash: &str,
    confirm: impl FnOnce(&Blocked) -> bool,
) -> Result<Blocked> {
    let script = find(blocked, hash)?;
    if !confirm(script) {
        bail!("not approved; nothing was changed");
    }
    let mut approvals = read(paths)?;
    approvals.add(script);
    write(paths, &approvals)?;
    Ok(script.clone())
}

/// Writes down the owner's answer to the question about `asked`: run it, or do not. `blocked`
/// is what the gate holds back as the files are right now; a script that is no longer among
/// them as it was asked about (changed, moved, gone) is not decided, and the answer is void.
pub(super) fn write_answer(
    paths: &Paths,
    blocked: &[Blocked],
    asked: &Blocked,
    run: bool,
) -> Result<()> {
    let Some(script) = blocked.iter().find(|b| b.same_as(asked)) else {
        bail!("the script is not what it was when the question was asked");
    };
    let mut approvals = read(paths)?;
    if run {
        approvals.add(script);
    } else {
        approvals.refuse(script);
    }
    write(paths, &approvals)
}

/// Takes back the approvals and refusals of the hash that `hash` is or begins.
pub fn revoke(paths: &Paths, hash: &str) -> Result<usize> {
    let hash = hash.trim().to_ascii_lowercase();
    if hash.len() < MIN_PREFIX {
        bail!("give at least the first {MIN_PREFIX} characters of the hash");
    }
    let mut approvals = read(paths)?;
    let full: Vec<String> = approvals
        .approved
        .iter()
        .chain(&approvals.refused)
        .filter(|a| a.hash.starts_with(&hash))
        .map(|a| a.hash.clone())
        .collect();
    let taken = full.iter().map(|hash| approvals.remove(hash)).sum();
    write(paths, &approvals)?;
    Ok(taken)
}

/// Asks the owner, at the terminal. Anything but the word is a no; so is a missing terminal.
fn ask_at_terminal(script: &Blocked) -> bool {
    if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        eprintln!(
            "A script is approved at a terminal on this PC, by you: run this command yourself \
             in a terminal window."
        );
        return false;
    }
    println!("{script}\n");
    println!("Approve it only if you know what it does and trust whoever it came from.");
    println!("The approval is for this exact text; a changed script is asked about again.");
    print!("Type \"{WORD}\" to let it run, anything else to leave it blocked: ");
    let _ = std::io::stdout().flush();
    let mut answer = String::new();
    let read = std::io::stdin().lock().read_line(&mut answer);
    read.is_ok() && answer.trim() == WORD
}

pub fn run(paths: &Paths, command: ScriptsCommand) -> Result<()> {
    match command {
        ScriptsCommand::Blocked => {
            let loaded = super::load(paths, &super::pack::Setting::configured(paths));
            if loaded.blocked.is_empty() {
                println!("no script waits for approval");
            }
            for script in &loaded.blocked {
                println!("{script}\n");
                if script.refused {
                    println!(
                        "You refused it. To be asked again in the lobby: vr-lobby-bridge \
                         scripts revoke {}\n",
                        script.hash
                    );
                } else {
                    println!(
                        "The lobby asks you about it when its page is open. Without a page: \
                         vr-lobby-bridge scripts approve {}\n",
                        script.hash
                    );
                }
            }
        }
        ScriptsCommand::Approve { hash } => {
            let loaded = super::load(paths, &super::pack::Setting::configured(paths));
            let script = approve(paths, &loaded.blocked, &hash, ask_at_terminal)?;
            println!(
                "approved: {}. It runs from the next conversation, or when the configuration \
                 is reloaded.",
                script.name
            );
        }
        ScriptsCommand::Approved => {
            let approvals = read(paths)?;
            if approvals.approved.is_empty() {
                println!("no script is approved");
            }
            for approval in &approvals.approved {
                println!("{}  {}  {}", approval.hash, approval.runtime, approval.name);
            }
        }
        ScriptsCommand::Refused => {
            let approvals = read(paths)?;
            if approvals.refused.is_empty() {
                println!("no script is refused");
            }
            for refusal in &approvals.refused {
                println!("{}  {}  {}", refusal.hash, refusal.runtime, refusal.name);
            }
        }
        ScriptsCommand::Revoke { hash } => match revoke(paths, &hash)? {
            0 => bail!("no approval or refusal has that hash"),
            _ => println!(
                "taken back; the script is blocked, and the lobby asks you about it again \
                 once the files are read anew"
            ),
        },
    }
    Ok(())
}
