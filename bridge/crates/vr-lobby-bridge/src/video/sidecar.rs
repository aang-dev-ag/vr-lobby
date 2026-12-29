//! `vr-lobby-moonlight`, which is GPL-3.0 and therefore a program of its own: started here, heard
//! over a socket (a named pipe on Windows) that only this user can open, and ended with the bridge.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use vr_lobby_proto::ipc::{
    DaemonToSidecar, PointerInput, SidecarToDaemon, decode_sidecar_to_daemon,
    encode_daemon_to_sidecar, read_ipc_frame_async,
};

use crate::config::VideoSourceSection;
use crate::process;

/// Instead of the sidecar beside this program, for development and tests.
pub const PROGRAM_ENV: &str = "VR_LOBBY_BRIDGE_SIDECAR";
/// How long a sidecar has to reach its host and connect.
const CONNECT: Duration = Duration::from_secs(40);
/// How long it has to leave the host's session in order.
const LEAVE: Duration = Duration::from_secs(3);
const ERROR_LINES: usize = 8;

/// The sidecar: beside this program, else wherever `PATH` finds it.
pub fn program() -> PathBuf {
    if let Some(named) = std::env::var_os(PROGRAM_ENV).filter(|p| !p.is_empty()) {
        return named.into();
    }
    let name = crate::update::program_name("vr-lobby-moonlight");
    crate::update::install_dir()
        .ok()
        .map(|dir| dir.join(&name))
        .filter(|path| path.is_file())
        .unwrap_or_else(|| name.into())
}

#[cfg(unix)]
mod listener {
    use super::*;
    use tokio::net::{UnixListener, UnixStream};

    /// A socket in a folder of its own, mode 0700.
    pub struct Listener {
        _dir: tempfile::TempDir,
        pub path: PathBuf,
        socket: UnixListener,
    }

    impl Listener {
        pub fn bind(_identities: &Path) -> Result<Self> {
            // A socket's path is limited to about 100 bytes, so not under the configuration.
            let dir = tempfile::Builder::new().prefix("vrlb").tempdir()?;
            let path = dir.path().join("video.sock");
            let socket = UnixListener::bind(&path)
                .with_context(|| format!("cannot listen on {}", path.display()))?;
            Ok(Self {
                _dir: dir,
                path,
                socket,
            })
        }

        pub async fn accept(self) -> Result<UnixStream> {
            Ok(self.socket.accept().await?.0)
        }
    }
}

#[cfg(windows)]
mod listener {
    use super::*;
    use sha2::{Digest, Sha256};
    use tokio::net::windows::named_pipe::{NamedPipeServer, PipeMode, ServerOptions};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;

    /// A pipe that only its owner may open.
    pub struct Listener {
        pub path: PathBuf,
        pipe: NamedPipeServer,
    }

    impl Listener {
        pub fn bind(identities: &Path) -> Result<Self> {
            let mut random = [0u8; 8];
            getrandom::fill(&mut random).map_err(|e| anyhow!("{e}"))?;
            let mut hash = Sha256::new();
            hash.update(identities.as_os_str().as_encoded_bytes());
            hash.update(random);
            let digest: String = hash
                .finalize()
                .iter()
                .take(16)
                .map(|b| format!("{b:02x}"))
                .collect();
            let path = format!(r"\\.\pipe\vr-lobby-moonlight-{digest}");

            // Everything for the owner, nothing inherited, nobody else.
            let sddl: Vec<u16> = "D:P(A;;GA;;;OW)\0".encode_utf16().collect();
            let mut descriptor = std::ptr::null_mut();
            // SAFETY: the string is NUL-terminated; the descriptor is freed below.
            let made = unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    SDDL_REVISION_1,
                    &mut descriptor,
                    std::ptr::null_mut(),
                )
            };
            anyhow::ensure!(made != 0, std::io::Error::last_os_error());
            let mut attributes = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor,
                bInheritHandle: 0,
            };
            let mut options = ServerOptions::new();
            options
                .pipe_mode(PipeMode::Byte)
                .first_pipe_instance(true)
                .reject_remote_clients(true)
                .max_instances(1);
            // SAFETY: `attributes` and the descriptor it names are valid for the call.
            let pipe = unsafe {
                options.create_with_security_attributes_raw(&path, (&raw mut attributes).cast())
            };
            // SAFETY: allocated by the conversion above, and the pipe has its own copy.
            unsafe { LocalFree(descriptor) };
            let pipe = pipe.with_context(|| format!("cannot make {path}"))?;
            Ok(Self {
                path: path.into(),
                pipe,
            })
        }

        pub async fn accept(self) -> Result<NamedPipeServer> {
            self.pipe.connect().await?;
            Ok(self.pipe)
        }
    }
}

/// What a running sidecar says.
pub enum Said {
    Started {
        width: u32,
        height: u32,
        fps: u32,
        /// Whether the host takes our mouse.
        pointer: bool,
    },
    Video {
        pts_us: u64,
        keyframe: bool,
        data: Vec<u8>,
    },
    /// One Opus packet of the host's sound.
    Audio { pts_us: u64, data: Vec<u8> },
}

/// Its last lines, for the reason it ended.
#[derive(Clone, Default)]
struct Complaints(Arc<Mutex<VecDeque<String>>>);

impl Complaints {
    fn add(&self, line: String) {
        let mut lines = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if lines.len() == ERROR_LINES {
            lines.pop_front();
        }
        lines.push_back(line);
    }

    /// The last line that says what went wrong, as `anyhow` prints it.
    fn last(&self) -> Option<String> {
        let lines = self.0.lock().unwrap_or_else(|e| e.into_inner());
        lines
            .iter()
            .rev()
            .find(|l| l.starts_with("Error:") || l.contains("ERROR"))
            .or_else(|| lines.back())
            .map(|l| crate::text::clean_line(l, 200))
    }
}

fn command(program: &Path, identities: &Path) -> Command {
    let mut command = Command::new(program);
    command
        .arg("--config-dir")
        .arg(identities)
        .stdin(Stdio::null());
    command
}

/// The sidecar's `stream` of one source. Every value of the configuration is bound to its option,
/// so that none can be read as another.
fn stream_command(
    program: &Path,
    identities: &Path,
    source: &VideoSourceSection,
    socket: &Path,
) -> Command {
    let mut command = command(program, identities);
    let mut socket_argument = std::ffi::OsString::from("--daemon-sock=");
    socket_argument.push(socket);
    command
        .arg("stream")
        .arg(format!("--app={}", source.app))
        .arg(format!("--width={}", source.width))
        .arg(format!("--height={}", source.height))
        .arg(format!("--fps={}", source.fps))
        .arg(format!("--bitrate={}", source.bitrate_kbps))
        .arg(socket_argument);
    // Named only when they differ from what every sidecar does.
    if !source.audio {
        command.arg("--no-audio");
    }
    if source.mute_host {
        command.arg("--mute-host-audio");
    }
    command.arg("--").arg(&source.host);
    command
}

/// Runs `info`, `apps` or `pair` with this terminal: what it prints and asks is the user's.
pub async fn run_in_terminal(
    program: &Path,
    identities: &Path,
    what: &str,
    host: &str,
) -> Result<bool> {
    let status = command(program, identities)
        .args([what, "--", host])
        .stdin(Stdio::inherit())
        .status()
        .await
        .with_context(|| format!("cannot run {}", program.display()))?;
    Ok(status.success())
}

/// Pairs with a host. `pin` is told the number to enter there; the call ends when the host has it.
pub async fn pair(
    program: &Path,
    identities: &Path,
    host: &str,
    pin: impl FnOnce(String),
) -> Result<()> {
    let mut command = command(program, identities);
    command
        .args(["pair", "--", host])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    process::prepare(&mut command);
    let mut child = command
        .spawn()
        .with_context(|| format!("cannot run {}", program.display()))?;
    let tree = process::Tree::of(&child);
    let complaints = Complaints::default();
    let errors = listen(child.stderr.take(), complaints.clone());
    let mut lines = BufReader::new(child.stdout.take().context("no output")?).lines();
    let mut pin = Some(pin);
    while let Some(line) = lines.next_line().await? {
        if let Some(number) = line.strip_prefix("Pair PIN: ")
            && let Some(tell) = pin.take()
        {
            tell(crate::text::clean_line(number, 8));
        }
    }
    let status = child.wait().await?;
    let _ = errors.await;
    drop(tree);
    if !status.success() {
        return Err(anyhow!(
            complaints.last().unwrap_or_else(|| status.to_string())
        ));
    }
    Ok(())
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
                // A tag of a later sidecar.
                Err(error) => tracing::debug!(%error, "a frame of the video sidecar is skipped"),
            }
        }
    });
    (read, task)
}

async fn tell(to: &mut (impl AsyncWrite + Unpin), message: DaemonToSidecar) -> Result<()> {
    to.write_all(&encode_daemon_to_sidecar(&message)?).await?;
    Ok(())
}

async fn gone(child: &mut Child, complaints: &Complaints) -> anyhow::Error {
    match child.wait().await {
        Ok(status) => anyhow!(
            "{}",
            complaints
                .last()
                .unwrap_or_else(|| format!("the video sidecar ended ({status})"))
        ),
        Err(error) => anyhow!("the video sidecar is gone: {error}"),
    }
}

/// Runs the stream of `source` until `stop`, or until it ends by itself: then with the reason,
/// if it failed. `said` must not block.
pub async fn run(
    program: &Path,
    identities: &Path,
    source: &VideoSourceSection,
    mut keyframes: mpsc::Receiver<()>,
    mut pointer: mpsc::UnboundedReceiver<PointerInput>,
    stop: CancellationToken,
    mut said: impl FnMut(Said),
) -> Result<()> {
    let listener = listener::Listener::bind(identities)?;
    let mut command = stream_command(program, identities, source, &listener.path);
    command.stdout(Stdio::null()).stderr(Stdio::piped());
    process::prepare(&mut command);
    let mut child = command.spawn().map_err(|e| {
        anyhow!(
            "the video sidecar {} cannot be started: {e}",
            program.display()
        )
    })?;
    let tree = process::Tree::of(&child);
    let complaints = Complaints::default();
    let errors = listen(child.stderr.take(), complaints.clone());

    let socket = tokio::select! {
        accepted = listener.accept() => accepted?,
        reason = gone(&mut child, &complaints) => {
            let _ = errors.await;
            return Err(anyhow!("{}", complaints.last().unwrap_or_else(|| reason.to_string())));
        }
        () = stop.cancelled() => {
            tree.kill();
            return Ok(());
        }
        () = tokio::time::sleep(CONNECT) => {
            tree.kill();
            return Err(anyhow!("the host did not answer"));
        }
    };
    let (from, mut to) = tokio::io::split(socket);
    let (mut frames, reader) = read(from);
    let mut started = false;
    let result = loop {
        tokio::select! {
            frame = frames.recv() => match frame {
                Some(SidecarToDaemon::StreamStarted { width, height, fps, pointer, .. }) => {
                    started = true;
                    said(Said::Started { width, height, fps, pointer });
                }
                Some(SidecarToDaemon::VideoAccessUnit { pts_us, keyframe, data }) => {
                    said(Said::Video { pts_us, keyframe, data });
                }
                Some(SidecarToDaemon::AudioPacket { pts_us, data }) => {
                    said(Said::Audio { pts_us, data });
                }
                Some(SidecarToDaemon::StreamStopped) => break Ok(()),
                // Closed: it is ending, and says why on the way.
                None => {
                    let _ = tokio::time::timeout(LEAVE, child.wait()).await;
                    let _ = tokio::time::timeout(LEAVE, errors).await;
                    break Err(anyhow!(complaints.last().unwrap_or_else(|| {
                        "the stream ended".to_owned()
                    })));
                }
            },
            Some(()) = keyframes.recv() => {
                // Many viewers may ask at once; the sidecar is asked once for them.
                while keyframes.try_recv().is_ok() {}
                if started && let Err(error) = tell(&mut to, DaemonToSidecar::RequestKeyframe).await {
                    tracing::debug!(%error, "no keyframe can be asked for");
                }
            }
            Some(input) = pointer.recv() => {
                if started && let Err(error) = tell(&mut to, DaemonToSidecar::Pointer(input)).await {
                    tracing::debug!(%error, "the pointer cannot be sent");
                }
            }
            () = stop.cancelled() => {
                let _ = tell(&mut to, DaemonToSidecar::Shutdown).await;
                // Its pipe must stay open until it has left.
                let _ = tokio::time::timeout(LEAVE, async {
                    tokio::select! {
                        _ = child.wait() => {}
                        () = async { while frames.recv().await.is_some() {} } => {
                            let _ = child.wait().await;
                        }
                    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_value_of_the_configuration_can_pass_for_an_option() {
        let source = VideoSourceSection {
            id: "a".into(),
            label: None,
            kind: Default::default(),
            host: "--port=1".into(),
            width: 1920,
            height: 1080,
            fps: 60,
            bitrate_kbps: 20000,
            app: "--quit-app-on-exit".into(),
            control: true,
            audio: true,
            mute_host: false,
        };
        let command = stream_command(
            Path::new("sidecar"),
            Path::new("/ids"),
            &source,
            Path::new("/s"),
        );
        let args: Vec<_> = command
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            [
                "--config-dir",
                "/ids",
                "stream",
                "--app=--quit-app-on-exit",
                "--width=1920",
                "--height=1080",
                "--fps=60",
                "--bitrate=20000",
                "--daemon-sock=/s",
                "--",
                "--port=1",
            ]
        );
        assert_eq!(args_of(&source), args);

        let silent = VideoSourceSection {
            audio: false,
            mute_host: true,
            ..source
        };
        let args = args_of(&silent);
        let at = args.iter().position(|a| a == "--").unwrap();
        assert_eq!(args[at - 2..at], ["--no-audio", "--mute-host-audio"]);
    }

    fn args_of(source: &VideoSourceSection) -> Vec<String> {
        stream_command(
            Path::new("sidecar"),
            Path::new("/ids"),
            source,
            Path::new("/s"),
        )
        .as_std()
        .get_args()
        .map(|a| a.to_string_lossy().into_owned())
        .collect()
    }
}
