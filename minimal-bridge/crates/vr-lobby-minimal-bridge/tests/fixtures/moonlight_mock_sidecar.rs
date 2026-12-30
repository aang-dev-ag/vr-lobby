//! Stands in for `vr-lobby-moonlight` in the video tests: the same command line and IPC, with
//! made-up pictures. The host's name says how it behaves: `fail…` cannot be reached. What happens
//! is noted in `<config-dir>/mock.log`.

use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use vr_lobby_proto::ipc::{
    DaemonToSidecar, SidecarToDaemon, decode_daemon_to_sidecar, encode_sidecar_to_daemon,
    read_ipc_frame_async,
};

const SPS_PPS: &[u8] = &[
    0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0x8c, 0x8d, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80,
];

fn made_up() -> Vec<Vec<u8>> {
    let mut idr = SPS_PPS.to_vec();
    idr.extend_from_slice(&[0, 0, 0, 1, 0x65, 0x88]);
    // Longer than one packet, so that it is cut into several.
    idr.extend(std::iter::repeat_n(0x55, 3000));
    let mut pictures = vec![idr];
    for n in 1..30u8 {
        pictures.push(vec![0, 0, 0, 1, 0x41, 0x9a, n, 0x33]);
    }
    pictures
}

struct Log(PathBuf);

impl Log {
    fn note(&self, what: &str) {
        let _ = std::fs::create_dir_all(&self.0);
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.0.join("mock.log"))
        {
            let _ = writeln!(file, "{what}");
        }
    }
}

async fn stream<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    socket: S,
    size: (u32, u32, u32),
    audio: bool,
    log: Log,
) -> std::io::Result<()> {
    let (mut from, mut to) = tokio::io::split(socket);
    let (asked, mut commands) = tokio::sync::mpsc::channel(8);
    tokio::spawn(async move {
        while let Ok(Some(body)) = read_ipc_frame_async(&mut from).await {
            if let Ok(command) = decode_daemon_to_sidecar(&body)
                && asked.send(command).await.is_err()
            {
                break;
            }
        }
    });
    let encode = |m: &SidecarToDaemon| encode_sidecar_to_daemon(m).map_err(std::io::Error::other);
    let (width, height, fps) = size;
    to.write_all(&encode(&SidecarToDaemon::StreamStarted {
        width,
        height,
        fps,
        label: "mock".into(),
        pointer: true,
        keyboard: true,
        audio,
        touch: true,
        gamepad: true,
    })?)
    .await?;
    let pictures = made_up();
    let mut tick = tokio::time::interval(Duration::from_millis(1000 / u64::from(fps)));
    let (mut at, mut sent) = (0, 0u64);
    loop {
        tokio::select! {
            _ = tick.tick() => {
                let data = pictures[at % pictures.len()].clone();
                at += 1;
                sent += 1;
                to.write_all(&encode(&SidecarToDaemon::VideoAccessUnit {
                    pts_us: sent * 1_000_000 / u64::from(fps),
                    keyframe: false,
                    data,
                })?)
                .await?;
                if audio {
                    to.write_all(&encode(&SidecarToDaemon::AudioPacket {
                        pts_us: sent * 1_000_000 / u64::from(fps),
                        // An empty Opus frame.
                        data: vec![0xf8, 0xff, 0xfe],
                    })?)
                    .await?;
                }
            }
            command = commands.recv() => match command {
                Some(DaemonToSidecar::RequestKeyframe) => {
                    log.note("keyframe");
                    // The first picture is one.
                    at = 0;
                }
                Some(DaemonToSidecar::Pointer(input)) => log.note(&format!("pointer {input:?}")),
                Some(DaemonToSidecar::Keyboard(input)) => log.note(&format!("keyboard {input:?}")),
                Some(DaemonToSidecar::Touch(input)) => log.note(&format!(
                    "touch {:?} {} {},{}",
                    input.phase, input.id, input.x, input.y
                )),
                Some(DaemonToSidecar::Gamepad(state)) => {
                    log.note(&format!(
                        "gamepad {} connected={} buttons={}",
                        state.index, state.connected, state.buttons
                    ));
                    // As a game that answers a press with its motors.
                    if state.buttons != 0 {
                        to.write_all(&encode(&SidecarToDaemon::Rumble {
                            index: state.index,
                            low: 1,
                            high: 2,
                        })?)
                        .await?;
                    }
                }
                Some(DaemonToSidecar::Shutdown) => {
                    log.note("shutdown");
                    to.write_all(&encode(&SidecarToDaemon::StreamStopped)?).await?;
                    return Ok(());
                }
                None => return Ok(()),
            }
        }
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Only what is before `--` is an option.
    let end = args.iter().position(|a| a == "--").unwrap_or(args.len());
    let options = &args[..end];
    let value = |prefix: &str| options.iter().find_map(|a| a.strip_prefix(prefix));
    let number = |prefix: &str| value(prefix).and_then(|f| f.parse().ok()).unwrap_or(0);
    let log = Log(value("--config-dir=")
        .map(PathBuf::from)
        .unwrap_or_default());
    let host = args.get(end + 1).cloned().unwrap_or_default();
    if host.starts_with("fail") {
        eprintln!("Error: cannot reach {host}");
        return ExitCode::FAILURE;
    }
    if options.iter().any(|a| a == "apps") {
        println!("1\tDesktop\n881448767\tSteam Big Picture\nnot a line of it");
        return ExitCode::SUCCESS;
    }
    if options.iter().any(|a| a == "pair") {
        println!("Pair PIN: 4321\nEnter PIN 4321 on the host.");
        log.note(&format!("paired {host}"));
        return ExitCode::SUCCESS;
    }
    let Some(path) = value("--daemon-sock=") else {
        eprintln!("Error: the mock only streams and pairs");
        return ExitCode::FAILURE;
    };
    let size = (
        number("--width="),
        number("--height="),
        number("--fps=").max(1),
    );
    log.note(&format!(
        "start {host} app={} {}x{}@{} bitrate={}",
        value("--app=").unwrap_or_default(),
        size.0,
        size.1,
        size.2,
        number("--bitrate="),
    ));
    let flag = |name: &str| options.iter().any(|a| a == name);
    let extras: Vec<&str> = options
        .iter()
        .map(String::as_str)
        .filter(|a| a.starts_with("--codec=") || a.starts_with("--mute") || a.starts_with("--quit"))
        .collect();
    if !extras.is_empty() {
        log.note(&format!("with {}", extras.join(" ")));
    }
    let audio = flag("--audio");
    #[cfg(unix)]
    let socket = tokio::net::UnixStream::connect(path).await;
    #[cfg(windows)]
    let socket = tokio::net::windows::named_pipe::ClientOptions::new().open(path);
    let streamed = match socket {
        Ok(socket) => stream(socket, size, audio, log).await,
        Err(error) => Err(error),
    };
    match streamed {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Error: {error}");
            ExitCode::FAILURE
        }
    }
}
