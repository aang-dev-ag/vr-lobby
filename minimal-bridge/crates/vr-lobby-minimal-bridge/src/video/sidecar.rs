//! `vr-lobby-moonlight`, which is GPL-3.0 and therefore a program of its own: started here, heard
//! over IPC, and ended with the bridge. Never linked.

use std::collections::VecDeque;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Result, anyhow, ensure};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vr_lobby_minimal_bridge_proto::{VideoApp, VideoCodec};
use vr_lobby_proto::ipc::{
    DaemonToSidecar, SidecarToDaemon, decode_sidecar_to_daemon, encode_daemon_to_sidecar,
    read_ipc_frame_async,
};

use super::listener::Listener;
use crate::contracts::locked;
use crate::process::{self, Tree};

/// Instead of the configured sidecar, for development and tests.
pub const PROGRAM_ENV: &str = "VR_LOBBY_MINIMAL_BRIDGE_SIDECAR";
const PROGRAM: &str = "vr-lobby-moonlight";
/// How long a sidecar has to reach its host and connect.
const CONNECT: Duration = Duration::from_secs(40);
/// How long it has to leave the host's session in order.
const LEAVE: Duration = Duration::from_secs(3);
const ERROR_LINES: usize = 8;
const ERROR_CHARS: usize = 200;
const MAX_APP_BYTES: usize = 256;

/// The override of the environment, else the configured program, else the one `PATH` finds.
pub fn program(configured: Option<&str>) -> PathBuf {
    std::env::var_os(PROGRAM_ENV)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| configured.unwrap_or(PROGRAM).into())
}

/// The sidecar in the bridge's own folder, where `cargo bundle` puts it: what runs when the
/// configuration names none.
pub fn beside_the_bridge() -> Option<String> {
    let bridge = std::env::current_exe().ok()?;
    let file = format!("{PROGRAM}{}", std::env::consts::EXE_SUFFIX);
    let sidecar = bridge.with_file_name(file);
    sidecar
        .is_file()
        .then(|| sidecar.into_os_string().into_string().ok())?
}

/// What the page asks of one stream (`video.start`). Never configured.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamParams {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub app: String,
    /// Whether the host's sound is forwarded too.
    pub audio: bool,
    pub codec: VideoCodec,
    pub mute_host_audio: bool,
    pub quit_on_stop: bool,
}

impl StreamParams {
    pub fn validate(&self) -> Result<()> {
        ensure!((64..=7680).contains(&self.width), "width is 64 to 7680");
        ensure!((64..=4320).contains(&self.height), "height is 64 to 4320");
        ensure!((1..=240).contains(&self.fps), "fps is 1 to 240");
        ensure!(
            (100..=150_000).contains(&self.bitrate_kbps),
            "bitrate_kbps is 100 to 150000"
        );
        ensure!(
            !self.app.is_empty()
                && self.app.len() <= MAX_APP_BYTES
                && !self.app.chars().any(char::is_control),
            "app is a name of at most {MAX_APP_BYTES} bytes without control characters"
        );
        Ok(())
    }
}

/// `--name=value`, so that no value can be read as an option.
fn option(name: &str, value: impl AsRef<OsStr>) -> OsString {
    let mut argument = OsString::from(format!("--{name}="));
    argument.push(value);
    argument
}

/// The arguments of `stream`. The host comes after `--`.
pub fn stream_arguments(
    identities: &Path,
    params: &StreamParams,
    socket: &Path,
    host: &str,
) -> Vec<OsString> {
    let mut arguments = vec![
        option("config-dir", identities),
        "stream".into(),
        option("app", &params.app),
        option("width", params.width.to_string()),
        option("height", params.height.to_string()),
        option("fps", params.fps.to_string()),
        option("bitrate", params.bitrate_kbps.to_string()),
        option("daemon-sock", socket),
    ];
    match params.codec {
        VideoCodec::H264 => {}
        VideoCodec::H265 => arguments.push(option("codec", "h265")),
        VideoCodec::Av1 => arguments.push(option("codec", "av1")),
    }
    let flags = [
        (params.audio, "--audio"),
        (params.mute_host_audio, "--mute-host-audio"),
        (params.quit_on_stop, "--quit-app-on-exit"),
    ];
    arguments.extend(flags.iter().filter(|f| f.0).map(|f| f.1.into()));
    arguments.extend(["--".into(), host.into()]);
    arguments
}

/// The arguments of `pair`, `info` or `apps`.
pub fn terminal_arguments(identities: &Path, what: &str, host: &str) -> Vec<OsString> {
    vec![
        option("config-dir", identities),
        what.into(),
        "--".into(),
        host.into(),
    ]
}

/// What starting a sidecar takes, besides what the page asks.
#[derive(Debug, Clone)]
pub struct Launch {
    pub program: PathBuf,
    /// Where the sidecar keeps what it was paired with.
    pub identities: PathBuf,
    pub host: String,
    /// Variables that hold secrets of the bridge's: the sidecar gets none of them.
    pub stripped_env: Vec<String>,
}

/// Its last lines, for the reason it ended.
#[derive(Clone, Default)]
struct Complaints(Arc<Mutex<VecDeque<String>>>);

impl Complaints {
    fn add(&self, line: String) {
        let mut lines = locked(&self.0);
        if lines.len() == ERROR_LINES {
            lines.pop_front();
        }
        lines.push_back(line);
    }

    /// The last line that says what went wrong, as `anyhow` prints it.
    fn last(&self) -> Option<String> {
        let lines = locked(&self.0);
        lines
            .iter()
            .rev()
            .find(|l| l.starts_with("Error:") || l.contains("ERROR"))
            .or_else(|| lines.back())
            .map(|l| {
                l.chars()
                    .filter(|c| !c.is_control())
                    .take(ERROR_CHARS)
                    .collect()
            })
    }
}

fn listen(
    stderr: Option<impl AsyncRead + Unpin + Send + 'static>,
    complaints: Complaints,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let Some(stderr) = stderr else {
            return;
        };
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            tracing::debug!(target: "moonlight", "{line}");
            complaints.add(line);
        }
    })
}

/// How long listing the host's programs may take.
const LIST: Duration = Duration::from_secs(30);

/// What the host offers to show, as the sidecar's `apps` prints it: the number, a tab, the title.
pub async fn apps(launch: &Launch) -> Result<Vec<VideoApp>> {
    let mut command = Command::new(&launch.program);
    command
        .args(terminal_arguments(&launch.identities, "apps", &launch.host))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for name in &launch.stripped_env {
        command.env_remove(name);
    }
    process::prepare(&mut command);
    let output = tokio::time::timeout(LIST, command.output())
        .await
        .map_err(|_| anyhow!("the host did not answer"))??;
    if !output.status.success() {
        let complaints = Complaints::default();
        for line in String::from_utf8_lossy(&output.stderr).lines() {
            complaints.add(line.to_owned());
        }
        let reason = complaints.last();
        return Err(anyhow!(
            reason.unwrap_or_else(|| "it cannot be listed".into())
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let (id, title) = line.split_once('\t')?;
            Some(VideoApp {
                id: id.trim().parse().ok()?,
                title: title.trim().to_owned(),
            })
        })
        .collect())
}

/// Reading a frame cannot be given up halfway, so it has a task of its own.
fn read(
    from: impl AsyncRead + Unpin + Send + 'static,
) -> (mpsc::Receiver<SidecarToDaemon>, tokio::task::JoinHandle<()>) {
    let (frames, read) = mpsc::channel(32);
    let task = tokio::spawn(async move {
        let mut from = BufReader::new(from);
        loop {
            let body = match read_ipc_frame_async(&mut from).await {
                Ok(Some(body)) => body,
                Ok(None) => return,
                Err(error) => {
                    tracing::warn!(%error, "the video sidecar's frames cannot be read");
                    return;
                }
            };
            match decode_sidecar_to_daemon(&body) {
                Ok(frame) => {
                    if frames.send(frame).await.is_err() {
                        return;
                    }
                }
                // A tag of a later sidecar: audio, say.
                Err(error) => tracing::debug!(%error, "a frame of the video sidecar is skipped"),
            }
        }
    });
    (read, task)
}

async fn tell(to: &mut (impl AsyncWrite + Unpin), message: DaemonToSidecar) {
    let sent = match encode_daemon_to_sidecar(&message) {
        Ok(bytes) => to.write_all(&bytes).await.map_err(anyhow::Error::from),
        Err(error) => Err(error),
    };
    if let Err(error) = sent {
        tracing::debug!(%error, "the video sidecar cannot be told");
    }
}

async fn ended(child: &mut Child) -> String {
    match child.wait().await {
        Ok(status) => format!("the video sidecar ended ({status})"),
        Err(error) => format!("the video sidecar is gone: {error}"),
    }
}

/// What the running sidecar is told through.
pub struct Commands {
    pub keyframes: mpsc::Receiver<()>,
    /// The pointer and the keyboard, in the order they were used.
    pub input: mpsc::UnboundedReceiver<DaemonToSidecar>,
    pub stop: CancellationToken,
}

/// Runs one stream until `stop`, or until it ends by itself: then with the reason, if it failed.
/// `said` is given everything the sidecar says but its end, and must not block.
pub async fn run(
    launch: &Launch,
    params: &StreamParams,
    mut commands: Commands,
    mut said: impl FnMut(SidecarToDaemon),
) -> Result<()> {
    let listener = Listener::bind()?;
    let mut command = Command::new(&launch.program);
    command
        .args(stream_arguments(
            &launch.identities,
            params,
            &listener.path,
            &launch.host,
        ))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    for name in &launch.stripped_env {
        command.env_remove(name);
    }
    process::prepare(&mut command);
    let mut child = command.spawn().map_err(|e| {
        anyhow!(
            "the video sidecar {} cannot be started: {e}",
            launch.program.display()
        )
    })?;
    let tree = Tree::of(&child);
    let complaints = Complaints::default();
    let errors = listen(child.stderr.take(), complaints.clone());

    let socket = tokio::select! {
        accepted = listener.accept() => accepted?,
        reason = ended(&mut child) => {
            let _ = tokio::time::timeout(LEAVE, errors).await;
            return Err(anyhow!(complaints.last().unwrap_or(reason)));
        }
        () = commands.stop.cancelled() => return Ok(()),
        () = tokio::time::sleep(CONNECT) => return Err(anyhow!("the host did not answer")),
    };
    let (from, mut to) = tokio::io::split(socket);
    let (mut frames, reader) = read(from);
    let mut started = false;
    let result = loop {
        tokio::select! {
            frame = frames.recv() => match frame {
                Some(frame @ SidecarToDaemon::StreamStarted { .. }) => {
                    started = true;
                    said(frame);
                }
                Some(SidecarToDaemon::StreamStopped) => break Ok(()),
                Some(frame) => said(frame),
                // Closed: it is ending, and says why on the way.
                None => {
                    let _ = tokio::time::timeout(LEAVE, child.wait()).await;
                    let _ = tokio::time::timeout(LEAVE, errors).await;
                    break Err(anyhow!(
                        complaints.last().unwrap_or_else(|| "the stream ended".to_owned())
                    ));
                }
            },
            Some(()) = commands.keyframes.recv() => {
                // Many viewers may ask at once; the sidecar is asked once for them.
                while commands.keyframes.try_recv().is_ok() {}
                if started {
                    tell(&mut to, DaemonToSidecar::RequestKeyframe).await;
                }
            }
            Some(message) = commands.input.recv() => {
                if started {
                    tell(&mut to, message).await;
                }
            }
            () = commands.stop.cancelled() => {
                // What was used before the stop, letting go of the buttons above all.
                while let Ok(message) = commands.input.try_recv() {
                    tell(&mut to, message).await;
                }
                tell(&mut to, DaemonToSidecar::Shutdown).await;
                // Its pipe must stay open until it has left.
                let _ = tokio::time::timeout(LEAVE, async {
                    while frames.recv().await.is_some() {}
                    let _ = child.wait().await;
                })
                .await;
                break Ok(());
            }
        }
    };
    reader.abort();
    drop(tree);
    result
}
