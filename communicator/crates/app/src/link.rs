//! The connection to the friend: the lobby peer and the audio, started and stopped with the settings.

use std::path::PathBuf;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use comm_core::metric::id;
use comm_core::store::{LobbyState, MetricStore};
use comm_dashboard::model::LobbyView;
use comm_lobby::pose::{FriendPose, Seat};
use comm_lobby::{parse_invite, LinkState, LobbyCommand, LobbyConfig, LobbyEvent, LobbyLayout};
use comm_openvr::Vr;
use comm_panel::config::LobbySettings;
use tokio::sync::mpsc::UnboundedSender;

use crate::chat::Chat;
use crate::voice::{seats, Voice, VoiceSender};
use crate::wake::Wake;

/// How often the avatar is sent.
pub const POSE_EVERY_S: f64 = 1.0 / 30.0;

struct Running {
    commands: UnboundedSender<LobbyCommand>,
    task: tokio::task::JoinHandle<()>,
    voice: Voice,
}

pub struct Link {
    runtime: tokio::runtime::Runtime,
    wake: Sender<Wake>,
    /// Where the lobby keeps its identity: the folder of the config file.
    dir: PathBuf,
    running: Option<Running>,
    applied: LobbySettings,
    generation: u64,
    state: LinkState,
    /// Our own lobby's link while we host.
    own_invite: String,
    friend: String,
    friend_muted: bool,
    /// The friend's last pose, written as it arrives.
    friend_pose: Arc<Mutex<Option<FriendPose>>>,
    connected_at: Option<f64>,
    layout: LobbyLayout,
    status: String,
    seat: Option<Seat>,
    pub chat: Chat,
    /// The microphone for a recording while we are out of the lobby.
    solo: Option<Voice>,
}

/// What the lobby is started with; a change of these restarts it.
fn identity(settings: &LobbySettings) -> (bool, &str, &str) {
    (settings.enabled, &settings.name, &settings.invite)
}

impl Link {
    pub fn new(wake: Sender<Wake>, dir: PathBuf) -> std::io::Result<Link> {
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
        Ok(Link {
            runtime,
            wake,
            dir,
            running: None,
            applied: LobbySettings { enabled: false, ..LobbySettings::default() },
            generation: 0,
            state: LinkState::Reaching,
            own_invite: String::new(),
            friend: String::new(),
            friend_muted: false,
            friend_pose: Arc::default(),
            connected_at: None,
            layout: LobbyLayout::default(),
            status: String::new(),
            seat: None,
            chat: Chat::default(),
            solo: None,
        })
    }

    /// Records from the lobby's microphone, which the friend then does not hear, or opens one of its own.
    pub fn start_recording(&mut self) {
        match &self.running {
            Some(running) => running.voice.start_recording(),
            None => {
                let voice = Voice::start();
                voice.start_recording();
                self.solo = Some(voice);
            }
        }
    }

    /// What was said (16 kHz mono, 16 bit); a microphone opened for it is closed.
    pub fn stop_recording(&mut self) -> Vec<u8> {
        match (self.solo.take(), &self.running) {
            (Some(voice), _) => voice.stop_recording(),
            (None, Some(running)) => running.voice.stop_recording(),
            (None, None) => Vec::new(),
        }
    }

    pub fn recording_has_sound(&self) -> bool {
        let voice = self.solo.as_ref().or(self.running.as_ref().map(|r| &r.voice));
        voice.is_some_and(Voice::recording_has_sound)
    }

    pub fn spawn(&self, task: impl std::future::Future<Output = ()> + Send + 'static) -> tokio::task::AbortHandle {
        self.runtime.spawn(task).abort_handle()
    }

    pub fn connected(&self) -> bool {
        self.running.is_some() && self.state == LinkState::Connected
    }

    /// Takes on the settings: starts, stops or restarts the lobby, mutes.
    pub fn apply(&mut self, settings: &LobbySettings) {
        if identity(settings) != identity(&self.applied) || (settings.enabled && self.running.is_none()) {
            self.stop();
            if settings.enabled {
                self.start(settings);
            }
        }
        if let Some(running) = &self.running {
            running.voice.set_muted(settings.muted);
            let _ = running.commands.send(LobbyCommand::Mute(settings.muted));
        }
        self.applied = settings.clone();
    }

    fn start(&mut self, settings: &LobbySettings) {
        // Empty hosts our own lobby; anything else has to be a friend's link.
        let invite = parse_invite(&settings.invite);
        if invite.is_none() && !settings.invite.trim().is_empty() {
            log::warn!("lobby: the saved invite is not a lobby link; type it again");
            return;
        }
        let dir = &self.dir;
        let turn = dir.join("turn.toml");
        let config = LobbyConfig {
            name: settings.name.clone(),
            invite,
            store_path: dir.join("lobby.json"),
            turn_config: turn.exists().then_some(turn),
            loopback_only: std::env::var_os("COMM_LOOPBACK").is_some(),
        };
        self.generation += 1;
        let generation = self.generation;
        let voice = Voice::start();
        let _entered = self.runtime.enter();
        let (handle, task) = comm_lobby::spawn(config);
        voice.send_to(handle.commands.clone());
        self.runtime.spawn(route(
            generation,
            handle.events,
            voice.sender(),
            self.friend_pose.clone(),
            self.wake.clone(),
        ));
        self.running = Some(Running { commands: handle.commands, task, voice });
    }

    pub fn stop(&mut self) {
        let Some(running) = self.running.take() else { return };
        let _ = running.commands.send(LobbyCommand::Shutdown);
        // Time to say goodbye, so the friend sees us leave at once.
        let _ = self.runtime.block_on(async { tokio::time::timeout(Duration::from_secs(2), running.task).await });
        drop(running.voice);
        self.generation += 1;
        self.state = LinkState::Reaching;
        self.own_invite.clear();
        self.clear_friend();
        self.status.clear();
    }

    fn clear_friend(&mut self) {
        self.friend.clear();
        self.friend_muted = false;
        self.connected_at = None;
        self.seat = None;
        self.chat.clear();
        if let Ok(mut pose) = self.friend_pose.lock() {
            *pose = None;
        }
    }

    pub fn event(&mut self, generation: u64, event: LobbyEvent, now: f64) {
        if generation != self.generation {
            return;
        }
        match event {
            LobbyEvent::State(state) => {
                let was = self.state == LinkState::Connected;
                let is = state == LinkState::Connected;
                log::info!("lobby: {state:?}");
                self.state = state;
                if was != is {
                    if let Some(running) = &self.running {
                        running.voice.earcon(is);
                    }
                    if is {
                        self.connected_at = Some(now);
                        self.status.clear();
                    } else {
                        self.clear_friend();
                    }
                }
            }
            LobbyEvent::Invite(invite) => self.own_invite = invite,
            LobbyEvent::FriendName(name) => self.friend = name,
            LobbyEvent::FriendMuted(muted) => self.friend_muted = muted,
            LobbyEvent::Layout(layout) => self.layout = layout,
            LobbyEvent::Status(status) => {
                log::info!("lobby: {status}");
                self.status = status;
            }
            LobbyEvent::Agent(event) => {
                if self.chat.event(event, now) {
                    if let Some(running) = &self.running {
                        running.voice.earcon(true);
                    }
                }
            }
            // Routed to the audio and the pose before they get here.
            LobbyEvent::Voice(..) | LobbyEvent::FriendPose(_) => {}
        }
    }

    /// Starts speaking to an agent, or sends what was said to the one already spoken to.
    pub fn press_agent(&mut self, id: &str, now: f64) {
        let Some(running) = &self.running else { return };
        match self.chat.talking_to.take() {
            Some(talking) => {
                let pcm = running.voice.stop_recording();
                let agent = self.chat.agents.iter().find(|a| a.id == talking);
                match agent {
                    // Under a third of a second is a slip of the finger.
                    Some(agent) if pcm.len() > 10_000 => {
                        let (id, body) = (agent.id.clone(), agent.body.clone());
                        let _ = running.commands.send(LobbyCommand::Ask { id, body, pcm });
                        self.chat.show("Sending…".into(), now);
                    }
                    Some(_) => self.chat.show("Too short, not sent.".into(), now),
                    None => self.chat.show("It left before you finished.".into(), now),
                }
            }
            None => {
                running.voice.start_recording();
                self.chat.talking_to = Some(id.to_owned());
                self.chat.show("Listening. Press Send when done.".into(), now);
            }
        }
    }

    fn friend_pose(&self) -> Option<FriendPose> {
        self.friend_pose.lock().ok().and_then(|p| *p)
    }

    /// Sends where the player is, and places the friend's voice.
    pub fn send_pose(&mut self, vr: &Vr) {
        if !self.connected() {
            return;
        }
        let friend = self.friend_pose();
        let Some(running) = &self.running else { return };
        let Some(local) = crate::tracking::local_pose(vr, &mut self.seat, running.voice.talking()) else { return };
        if let Some(friend) = friend {
            let guest = !self.applied.invite.trim().is_empty();
            running.voice.ears(seats::ears(self.layout, guest, local.head, friend.head));
        }
        let _ = running.commands.send(LobbyCommand::Pose(local));
    }

    pub fn view(&self, now: f64) -> LobbyView {
        let Some(running) = &self.running else { return LobbyView::default() };
        let connected = self.state == LinkState::Connected;
        let audio = running.voice.problem();
        LobbyView {
            state: match self.state {
                LinkState::Reaching => LobbyState::Reaching,
                LinkState::Waiting => LobbyState::Waiting,
                LinkState::Connecting => LobbyState::Connecting,
                LinkState::Connected => LobbyState::Connected,
            },
            friend: self.friend.clone(),
            friend_muted: self.friend_muted,
            friend_talking: connected && !self.friend_muted && self.friend_pose().is_some_and(|p| p.speaking),
            talking: running.voice.talking(),
            connected_s: self.connected_at.map_or(0, |at| (now - at).max(0.0) as u64),
            own_invite: if self.applied.invite.trim().is_empty() { self.own_invite.clone() } else { String::new() },
            problem: if audio.is_empty() { self.status.clone() } else { audio },
        }
    }

    /// The panel's lobby card reads these.
    pub fn store(&self, view: &LobbyView, muted: bool, store: &mut MetricStore, now: f64) {
        store.set_enum(id::LOBBY_STATE, view.state as u32, now);
        store.set_text(id::LOBBY_FRIEND_NAME, &view.friend, now);
        store.set_enum(id::LOBBY_FRIEND_SPEAKING, u32::from(view.friend_talking), now);
        store.set_enum(id::LOBBY_FRIEND_MUTED, u32::from(view.friend_muted), now);
        store.set_enum(id::LOBBY_MUTED, u32::from(muted), now);
        store.set_enum(id::LOBBY_SPEAKING, u32::from(view.talking), now);
        store.set_i32(id::LOBBY_CONNECTED_S, i32::try_from(view.connected_s).unwrap_or(i32::MAX), now);
    }
}

/// Passes the friend's voice and pose on at once; everything else waits for the main loop.
async fn route(
    generation: u64,
    mut events: tokio::sync::mpsc::UnboundedReceiver<LobbyEvent>,
    voice: VoiceSender,
    friend: Arc<Mutex<Option<FriendPose>>>,
    wake: Sender<Wake>,
) {
    while let Some(event) = events.recv().await {
        match event {
            LobbyEvent::Voice(number, packet) => voice.friend(number, packet),
            LobbyEvent::FriendPose(pose) => {
                if let Ok(mut friend) = friend.lock() {
                    *friend = Some(pose);
                }
            }
            other => {
                if wake.send(Wake::Lobby(generation, other)).is_err() {
                    break;
                }
            }
        }
    }
}
