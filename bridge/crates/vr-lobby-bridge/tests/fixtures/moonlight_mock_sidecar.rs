//! Stands in for `vr-lobby-moonlight` in tests: the same command line and IPC, pictures that are
//! either made up or read from the file `VR_LOBBY_MOCK_H264` names, and sound likewise
//! (`VR_LOBBY_MOCK_OPUS`: Opus packets of 5 ms, each after its length as u16, big endian). The
//! host's name says how it behaves: `fail…` cannot be reached. What happens is noted in
//! `<config-dir>/mock.log`.

use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use vr_lobby_bridge::video::h264::split_access_units;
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

fn pictures() -> Vec<Vec<u8>> {
    std::env::var_os("VR_LOBBY_MOCK_H264")
        .and_then(|file| std::fs::read(file).ok())
        .map(|stream| split_access_units(&stream))
        .filter(|p| !p.is_empty())
        .unwrap_or_else(made_up)
}

/// How long one packet of sound lasts, as a Sunshine host sends them.
const SOUND_PACKET: Duration = Duration::from_millis(5);

/// Not sound, but shaped like it: the first byte says fullband, 5 ms, stereo, one frame.
fn made_up_sound() -> Vec<Vec<u8>> {
    (0..200u8)
        .map(|n| {
            let mut packet = vec![0xec, n];
            packet.extend(std::iter::repeat_n(0xaa, 40));
            packet
        })
        .collect()
}

fn sound() -> Vec<Vec<u8>> {
    let Some(file) = std::env::var_os("VR_LOBBY_MOCK_OPUS").and_then(|f| std::fs::read(f).ok())
    else {
        return made_up_sound();
    };
    let mut packets = Vec::new();
    let mut rest = file.as_slice();
    while let [high, low, tail @ ..] = rest {
        let length = usize::from(u16::from_be_bytes([*high, *low]));
        if length == 0 || tail.len() < length {
            break;
        }
        packets.push(tail[..length].to_vec());
        rest = &tail[length..];
    }
    if packets.is_empty() {
        made_up_sound()
    } else {
        packets
    }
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
    fps: u32,
    with_sound: bool,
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
    to.write_all(&encode(&SidecarToDaemon::StreamStarted {
        width: 640,
        height: 360,
        fps,
        label: "mock".into(),
        pointer: true,
    })?)
    .await?;
    let pictures = pictures();
    let mut tick = tokio::time::interval(Duration::from_millis(1000 / u64::from(fps)));
    let (mut at, mut sent) = (0, 0u64);
    let sound = sound();
    let mut sound_tick = tokio::time::interval(SOUND_PACKET);
    let mut sound_sent = 0u64;
    loop {
        tokio::select! {
            _ = sound_tick.tick(), if with_sound => {
                let data = sound[sound_sent as usize % sound.len()].clone();
                to.write_all(&encode(&SidecarToDaemon::AudioPacket {
                    pts_us: sound_sent * SOUND_PACKET.as_micros() as u64,
                    data,
                })?)
                .await?;
                sound_sent += 1;
            }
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
            }
            command = commands.recv() => match command {
                Some(DaemonToSidecar::RequestKeyframe) => {
                    log.note("keyframe");
                    // The first picture is one.
                    at = 0;
                }
                Some(DaemonToSidecar::Pointer(input)) => log.note(&format!("pointer {input:?}")),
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
    let after = |flag: &str| {
        args.iter()
            .position(|a| a == flag)
            .and_then(|i| args.get(i + 1))
    };
    let value = |prefix: &str| args.iter().find_map(|a| a.strip_prefix(prefix));
    let log = Log(after("--config-dir").map(PathBuf::from).unwrap_or_default());
    let host = args.last().cloned().unwrap_or_default();
    if host.starts_with("fail") {
        eprintln!("Error: cannot reach {host}");
        return ExitCode::FAILURE;
    }
    if args.iter().any(|a| a == "pair") {
        println!("Pair PIN: 4321\nEnter PIN 4321 on the host.");
        log.note("paired");
        return ExitCode::SUCCESS;
    }
    let Some(path) = value("--daemon-sock=") else {
        eprintln!("Error: the mock only streams and pairs");
        return ExitCode::FAILURE;
    };
    let fps = value("--fps=").and_then(|f| f.parse().ok()).unwrap_or(30);
    let with_sound = !args.iter().any(|a| a == "--no-audio");
    log.note(&format!("start {host}"));
    #[cfg(unix)]
    let socket = tokio::net::UnixStream::connect(path).await;
    #[cfg(windows)]
    let socket = tokio::net::windows::named_pipe::ClientOptions::new().open(path);
    match socket {
        Ok(socket) => match stream(socket, fps, with_sound, log).await {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("Error: {error}");
                ExitCode::FAILURE
            }
        },
        Err(error) => {
            eprintln!("Error: {error}");
            ExitCode::FAILURE
        }
    }
}
