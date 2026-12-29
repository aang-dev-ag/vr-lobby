//! `url.open`: an `http:` or `https:` address in this computer's browser. No shell is involved.

use std::process::Stdio;

use tokio::process::Command;
use url::Url;

use super::web_url;
use crate::contracts::Refusal;

pub fn opener(url: &Url) -> Command {
    let mut command = if cfg!(target_os = "macos") {
        Command::new("/usr/bin/open")
    } else if cfg!(windows) {
        // By its full path, so that no program of this name in the current folder is taken.
        let windows = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let program = std::path::Path::new(&windows).join("System32\\rundll32.exe");
        let mut command = Command::new(program);
        command.arg("url.dll,FileProtocolHandler");
        command
    } else {
        Command::new("xdg-open")
    };
    command.arg(url.as_str());
    command
}

pub(super) fn open(url: &str, secret_vars: &[String]) -> Result<(), Refusal> {
    let url = web_url(url)
        .ok_or_else(|| Refusal::new("invalid", "only http and https addresses can be opened"))?;
    let mut command = opener(&url);
    for name in secret_vars {
        command.env_remove(name);
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| Refusal::new("failed", "the browser could not be started"))?;
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(())
}
