use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::Result;
use clap::{Parser, Subcommand};
use vr_lobby_update::{
    check_update, compiled_release_public_key, current_version, default_install_dir,
    install_update, parse_ed25519_key_hex_or_b64, validate_api_base_url, UpdateCheck,
    UpdateOptions, UpdateOutcome,
};

#[derive(Parser, Debug)]
#[command(
    name = "vr-lobby-update",
    version = current_version(),
    about = "Check for and install Steam Frame client updates from GitHub releases"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand, Debug)]
enum Command {
    /// Check GitHub for a newer release without installing it
    Check {
        /// Print machine-readable JSON
        #[arg(long)]
        json: bool,
        /// GitHub API base URL override
        #[arg(long, hide = true)]
        api_base_url: Option<String>,
    },
    /// Download, verify, and install the latest release
    Install {
        /// Install into this directory instead of ~/Applications/vr-lobby
        #[arg(long)]
        install_dir: Option<PathBuf>,
        /// Do not restart an active vr-lobby-daemon service after installing
        #[arg(long)]
        no_restart: bool,
        /// Skip running the staged updater's --version check before installing
        #[arg(long)]
        no_verify: bool,
        /// Ed25519 release public key (hex or base64) used to verify SHA256SUMS.sig
        #[arg(long, value_name = "HEX_OR_B64")]
        public_key: Option<String>,
        /// Allow executing the staged vr-lobby-update binary for unsigned releases
        #[arg(long)]
        allow_unsigned_exec: bool,
        /// Print machine-readable JSON
        #[arg(long)]
        json: bool,
        /// GitHub API base URL override (https:// or loopback http:// only)
        #[arg(long, hide = true)]
        api_base_url: Option<String>,
    },
    /// Print the installed version
    Version {
        /// Print machine-readable JSON
        #[arg(long)]
        json: bool,
    },
}

fn options(install_dir: Option<PathBuf>, api_base_url: Option<String>) -> Result<UpdateOptions> {
    if let Some(url) = &api_base_url {
        validate_api_base_url(url)?;
    }
    Ok(UpdateOptions {
        install_dir: install_dir.unwrap_or_else(default_install_dir),
        api_base_url,
        ..UpdateOptions::default()
    })
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("vr-lobby-update: {err:#}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Command::Check { json, api_base_url } => {
            let opts = options(None, api_base_url)?;
            let check = check_update(&opts)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&check)?);
            } else {
                match &check {
                    UpdateCheck::UpToDate { current } => {
                        println!("vr-lobby-update: up to date (current {current})");
                    }
                    UpdateCheck::Available {
                        current,
                        latest,
                        notes,
                        url,
                    } => {
                        println!(
                            "vr-lobby-update: update available: {latest} (current {current})"
                        );
                        if let Some(url) = url {
                            println!("release: {url}");
                        }
                        if let Some(notes) = notes {
                            if !notes.trim().is_empty() {
                                println!("notes:\n{}", notes.trim());
                            }
                        }
                    }
                }
            }
            Ok(())
        }
        Command::Install {
            install_dir,
            no_restart,
            no_verify,
            public_key,
            allow_unsigned_exec,
            json,
            api_base_url,
        } => {
            let mut opts = options(install_dir, api_base_url)?;
            opts.restart_daemon = !no_restart;
            opts.verify_staged_binary = !no_verify;
            opts.release_public_key = match public_key {
                Some(raw) => Some(parse_ed25519_key_hex_or_b64(&raw)?),
                None => compiled_release_public_key()?,
            };
            opts.allow_unsigned_exec = allow_unsigned_exec;
            let outcome = install_update(&opts)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&outcome)?);
            } else {
                match &outcome {
                    UpdateOutcome::UpToDate { current } => {
                        println!("vr-lobby-update: up to date (current {current})");
                    }
                    UpdateOutcome::Updated {
                        from,
                        to,
                        installed,
                        restarted_daemon,
                    } => {
                        println!(
                            "vr-lobby-update: updated {from} -> {to} ({} files in {})",
                            installed.len(),
                            opts.install_dir.display()
                        );
                        if *restarted_daemon {
                            println!("vr-lobby-update: restarted vr-lobby-daemon.service");
                        } else {
                            println!(
                                "vr-lobby-update: restart vr-lobby-daemon and vr-lobby-xr to use the new version"
                            );
                        }
                    }
                }
            }
            Ok(())
        }
        Command::Version { json } => {
            if json {
                println!(
                    "{}",
                    serde_json::json!({
                        "version": current_version(),
                        "target": vr_lobby_update::target(),
                    })
                );
            } else {
                println!("vr-lobby-update {}", current_version());
            }
            Ok(())
        }
    }
}
