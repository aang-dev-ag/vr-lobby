//! One `exec.run`: a temporary folder for `{file}`, the program with its input, and what it left,
//! all within a time and size limit.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::time::timeout;
use vr_lobby_minimal_bridge_proto::BridgeFrame;

use super::{Refusal, argv, launch};
use crate::contracts::{ExecutableConfig, SecretResolver};
use crate::paths::private_temp;
use crate::process::Tree;

const DEFAULT_TIMEOUT_MS: u32 = 60_000;
const MAX_TIMEOUT_MS: u32 = 600_000;
/// Of stdout and the file together: with base64 it still fits in one frame.
const MAX_OUTPUT_BYTES: usize = 5 * 1024 * 1024 + 512 * 1024;
const MAX_STDERR_BYTES: usize = 16 * 1024;
/// How long output is still read after the program ended.
const DRAIN: Duration = Duration::from_secs(1);
/// Programs go by the ending; where none is configured it is that of sound.
const FILE_EXT: &str = "wav";

/// The fields of an `exec.run`.
pub struct Request {
    pub placeholders: BTreeMap<String, String>,
    pub stdin_b64: Option<String>,
    pub input_file_b64: Option<String>,
    pub timeout_ms: Option<u32>,
}

/// What a run that was carried out left.
#[derive(Default)]
struct Outcome {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    file: Option<Vec<u8>>,
    error: Option<String>,
}

/// A request that is wrong is refused; a run that goes wrong is answered with `ok: false`. `started`
/// is given the process tree, so that it can be ended from outside.
pub async fn run(
    req_id: u32,
    exe: &ExecutableConfig,
    request: Request,
    secrets: Arc<dyn SecretResolver>,
    started: impl FnOnce(Arc<Tree>),
) -> Result<BridgeFrame, Refusal> {
    let outcome = carry_out(exe, request, secrets, started).await?;
    let encode = |bytes: Vec<u8>| (!bytes.is_empty()).then(|| BASE64.encode(bytes));
    Ok(BridgeFrame::ExecResult {
        req_id,
        ok: outcome.error.is_none(),
        stdout_b64: encode(outcome.stdout),
        output_file_b64: outcome.file.map(|bytes| BASE64.encode(bytes)),
        stderr: (!outcome.stderr.is_empty())
            .then(|| String::from_utf8_lossy(&outcome.stderr).into_owned()),
        error: outcome.error,
    })
}

fn decode(field: &str, value: Option<String>) -> Result<Option<Vec<u8>>, Refusal> {
    let bytes = value.map(|text| BASE64.decode(text));
    bytes
        .transpose()
        .map_err(|_| Refusal::new("invalid", format!("{field} is not base64")))
}

async fn write_private(path: &PathBuf, bytes: &[u8]) -> std::io::Result<()> {
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(path).await?;
    file.write_all(bytes).await?;
    file.flush().await
}

async fn carry_out(
    exe: &ExecutableConfig,
    request: Request,
    secrets: Arc<dyn SecretResolver>,
    started: impl FnOnce(Arc<Tree>),
) -> Result<Outcome, Refusal> {
    let input = decode("input_file_b64", request.input_file_b64)?;
    let stdin = decode("stdin_b64", request.stdin_b64)?;
    let split = argv::split(&exe.command).map_err(|e| Refusal::new("failed", e.to_string()))?;
    let uses_file = argv::names_file(&split);
    if input.is_some() && !uses_file {
        return Err(Refusal::new(
            "invalid",
            "the command of this executable has no {file}",
        ));
    }
    let io =
        |e: std::io::Error| Refusal::new("failed", format!("cannot keep the temporary file: {e}"));
    // Removed with all it holds when this returns, or is dropped.
    let folder = private_temp("vr-lobby-exec-", None).map_err(io)?;
    let extension = exe.file_ext.as_deref().unwrap_or(FILE_EXT);
    let path = folder.path().join(format!("file.{extension}"));
    let filled = argv::expand(
        &split,
        &exe.allowed_placeholders,
        &request.placeholders,
        &path.to_string_lossy(),
    )
    .map_err(|e| Refusal::new("invalid", e.to_string()))?;
    if let Some(input) = &input {
        write_private(&path, input).await.map_err(io)?;
    }
    let cwd = launch::resolve_cwd(exe, None)?;
    let owned = exe.clone();
    let command = tokio::task::spawn_blocking(move || {
        launch::command(&owned, &filled, cwd.as_deref(), secrets.as_ref())
    })
    .await
    .map_err(|_| Refusal::new("failed", "the program could not be prepared"))??;
    let limit = request.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
    let limit = Duration::from_millis(limit.min(MAX_TIMEOUT_MS).into());
    let mut outcome = execute(command, stdin, limit, started).await?;
    if uses_file && outcome.error.is_none() {
        collect_file(&path, input.as_deref(), &mut outcome).await;
    }
    Ok(outcome)
}

/// Takes the file the run left, unless it is only the input, unchanged.
async fn collect_file(path: &PathBuf, input: Option<&[u8]>, outcome: &mut Outcome) {
    let Ok(file) = tokio::fs::File::open(path).await else {
        return;
    };
    let mut bytes = Vec::new();
    let room = MAX_OUTPUT_BYTES - outcome.stdout.len();
    // The input may be larger than an answer: it must be read whole to be known again.
    let most = room.max(input.map_or(0, <[u8]>::len));
    let read = file.take(most as u64 + 1).read_to_end(&mut bytes).await;
    if input == Some(bytes.as_slice()) {
        return;
    }
    if read.is_err() {
        outcome.error = Some("the file the command wrote cannot be read".to_owned());
    } else if bytes.len() > room {
        outcome.error = Some("the command wrote more than an answer can hold".to_owned());
    } else {
        outcome.file = Some(bytes);
    }
}

/// Reads to the end, keeping the last `max` bytes. `true` if some were dropped.
async fn keep_tail(mut pipe: impl AsyncRead + Unpin, kept: &mut Vec<u8>, max: usize) -> bool {
    let mut chunk = [0; 8192];
    let mut dropped = false;
    while let Ok(n @ 1..) = pipe.read(&mut chunk).await {
        kept.extend_from_slice(&chunk[..n]);
        let over = kept.len().saturating_sub(max);
        dropped |= over > 0;
        kept.drain(..over);
    }
    dropped
}

async fn execute(
    mut command: Command,
    stdin: Option<Vec<u8>>,
    limit: Duration,
    started: impl FnOnce(Arc<Tree>),
) -> Result<Outcome, Refusal> {
    command.stdin(match stdin {
        Some(_) => std::process::Stdio::piped(),
        None => std::process::Stdio::null(),
    });
    let mut child = command.spawn().map_err(launch::spawn_error)?;
    let tree = Arc::new(Tree::of(&child));
    started(tree.clone());
    let input = child.stdin.take();
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return Err(Refusal::new("failed", "the program has no pipes"));
    };
    let mut outcome = Outcome::default();
    let mut overflowed = false;
    let feed = async {
        // A program that does not read its input is judged by how it ends.
        if let (Some(mut pipe), Some(bytes)) = (input, stdin) {
            let _ = pipe.write_all(&bytes).await;
        }
    };
    // Their borrows end with the block.
    let status = {
        let pipes = async {
            let (too_much, _, ()) = tokio::join!(
                keep_tail(stdout, &mut outcome.stdout, MAX_OUTPUT_BYTES),
                keep_tail(stderr, &mut outcome.stderr, MAX_STDERR_BYTES),
                feed,
            );
            overflowed = too_much;
        };
        let ended = async {
            let status = timeout(limit, child.wait()).await;
            // Whatever it left behind would hold the pipes open.
            tree.finish();
            status
        };
        tokio::pin!(pipes, ended);
        tokio::select! {
            status = &mut ended => {
                let _ = timeout(DRAIN, &mut pipes).await;
                status
            }
            () = &mut pipes => ended.await,
        }
    };
    outcome.error = match status {
        Ok(Ok(status)) if !status.success() => Some(format!("the command ended with {status}")),
        Ok(Ok(_)) if overflowed => {
            Some("the command wrote more than an answer can hold".to_owned())
        }
        Ok(Ok(_)) => None,
        Ok(Err(e)) => Some(format!("the command was lost: {e}")),
        Err(_) => {
            let _ = child.kill().await;
            Some(format!(
                "the command took longer than {} ms",
                limit.as_millis()
            ))
        }
    };
    Ok(outcome)
}
