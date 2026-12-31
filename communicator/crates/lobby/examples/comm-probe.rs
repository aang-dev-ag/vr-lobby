//! A test client without a headset: joins or opens a lobby, sends silence and a standing pose, and prints what
//! arrives. `comm-probe host <store.json>` or `comm-probe join <invite>`, then the seconds to stay.

use std::time::{Duration, Instant};

use comm_lobby::pose::{LocalPose, Pose};
use comm_lobby::{AgentEvent, LobbyCommand, LobbyConfig, LobbyEvent};

/// An Opus frame of 20 ms of silence.
const SILENCE: [u8; 3] = [0xF8, 0xFF, 0xFE];

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    env_logger::init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [mode, target, seconds] = args.as_slice() else {
        anyhow::bail!("usage: comm-probe host <store.json> <seconds> | join <invite> <seconds>");
    };
    let invite = match mode.as_str() {
        "join" => Some(comm_lobby::parse_invite(target).ok_or_else(|| anyhow::anyhow!("not an invite"))?),
        _ => None,
    };
    let (mut lobby, task) = comm_lobby::spawn(LobbyConfig {
        name: "Frame probe".into(),
        invite,
        store_path: target.into(),
        turn_config: None,
        loopback_only: false,
    });
    let end = Instant::now() + Duration::from_secs(seconds.parse()?);
    let mut tick = tokio::time::interval(Duration::from_millis(20));
    let (mut voice, mut poses, mut ticks) = (0u64, 0u64, 0u64);
    let mut asked = false;
    while Instant::now() < end {
        tokio::select! {
            _ = tick.tick() => {
                ticks += 1;
                lobby.commands.send(LobbyCommand::Voice(SILENCE.to_vec()))?;
                if ticks % 2 == 0 {
                    let head = Pose { pos: [0.0, 0.0, 0.0], ..Pose::default() };
                    let right = Some(Pose { pos: [0.2, -0.3, -0.35], ..Pose::default() });
                    lobby.commands.send(LobbyCommand::Pose(LocalPose { head, right, ..LocalPose::default() }))?;
                }
                if ticks % 100 == 0 {
                    println!("received: voice={voice} poses={poses}");
                }
            }
            Some(event) = lobby.events.recv() => match event {
                LobbyEvent::Voice(..) => voice += 1,
                LobbyEvent::FriendPose(_) => poses += 1,
                // Two seconds of silence for an agent that is not there: the page answers that it is not, which
                // shows that it took our proof and put the pieces together.
                LobbyEvent::Agent(AgentEvent::Agents(agents)) if !asked => {
                    asked = true;
                    println!("agents: {agents:?}");
                    let ask = LobbyCommand::Ask { id: "nobody".into(), body: String::new(), pcm: vec![0; 64_000] };
                    lobby.commands.send(ask)?;
                }
                other => println!("{other:?}"),
            },
        }
    }
    println!("received: voice={voice} poses={poses}");
    lobby.commands.send(LobbyCommand::Shutdown)?;
    task.await?;
    Ok(())
}
