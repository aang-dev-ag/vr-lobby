//! Keeps the lobby open, or keeps dialling the friend's, and runs one [`Peer`] at a time.

use std::time::Duration;

use tokio::sync::mpsc;
use vr_lobby_net::{load_turn_config, mint_cloudflare_turn_credentials, next_dial_retry_delay_ms};
use vr_lobby_proto::{IceServer, IceUrls};

use crate::agents::PersonKey;
use crate::peer::{Ended, Peer};
use crate::signal::{self, Connection, Listener};
use crate::{LinkState, LobbyCommand, LobbyConfig, LobbyEvent, LobbyHandle};

/// Starts the lobby on the running tokio runtime. It ends on [`LobbyCommand::Shutdown`] or when the handle is
/// dropped; the returned task is done once the friend has been told.
pub fn spawn(config: LobbyConfig) -> (LobbyHandle, tokio::task::JoinHandle<()>) {
    let (commands, command_rx) = mpsc::unbounded_channel();
    let (event_tx, events) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        // The key sits beside the lobby's own.
        let key = PersonKey::load(&config.store_path.with_file_name("person.key"))
            .inspect_err(|e| log::warn!("agents: {e:#}"))
            .ok();
        let mut lobby = Lobby { config, commands: command_rx, events: event_tx, muted: false, key };
        match lobby.config.invite.clone() {
            Some(invite) => lobby.visit(&invite).await,
            None => lobby.host().await,
        }
    });
    (LobbyHandle { commands, events }, task)
}

struct Lobby {
    config: LobbyConfig,
    commands: mpsc::UnboundedReceiver<LobbyCommand>,
    events: mpsc::UnboundedSender<LobbyEvent>,
    muted: bool,
    key: Option<PersonKey>,
}

impl Lobby {
    fn say(&self, event: LobbyEvent) {
        let _ = self.events.send(event);
    }

    async fn ice_servers(&self) -> Vec<IceServer> {
        let stun = IceServer {
            urls: IceUrls::Multiple(vec![
                "stun:stun.cloudflare.com:3478".into(),
                "stun:stun.l.google.com:19302".into(),
            ]),
            username: None,
            credential: None,
        };
        let mut servers = vec![stun];
        if let Some(turn) = self.config.turn_config.as_deref().and_then(load_turn_config) {
            match mint_cloudflare_turn_credentials(&turn).await {
                Ok(minted) => servers.extend(minted),
                Err(e) => log::warn!("no TURN credentials: {e:#}"),
            }
        }
        servers
    }

    /// Waits, while still hearing the commands that matter without a friend. False on shutdown.
    async fn idle(&mut self, delay: Duration) -> bool {
        let sleep = tokio::time::sleep(delay);
        tokio::pin!(sleep);
        loop {
            tokio::select! {
                _ = &mut sleep => return true,
                command = self.commands.recv() => match command {
                    None | Some(LobbyCommand::Shutdown) => return false,
                    Some(LobbyCommand::Mute(muted)) => self.muted = muted,
                    Some(_) => {}
                },
            }
        }
    }

    async fn host(&mut self) {
        let mut attempt = 0;
        let mut listener = loop {
            self.say(LobbyEvent::State(LinkState::Reaching));
            match Listener::open(&self.config.store_path).await {
                Ok(listener) => break listener,
                Err(e) => {
                    log::warn!("could not open the lobby: {e:#}");
                    self.say(LobbyEvent::Status(format!("Could not open the lobby: {e}")));
                }
            }
            if !self.idle(Duration::from_millis(next_dial_retry_delay_ms(attempt))).await {
                return;
            }
            attempt += 1;
        };
        self.say(LobbyEvent::Invite(listener.invite.clone()));
        let mut next: Option<Connection> = None;
        loop {
            let caller = match next.take() {
                Some(caller) => caller,
                None => match self.await_caller(&mut listener).await {
                    Some(caller) => caller,
                    None => break,
                },
            };
            self.say(LobbyEvent::State(LinkState::Connecting));
            let ice_servers = self.ice_servers().await;
            let peer = Peer {
                hosting: true,
                name: &self.config.name,
                ice_servers: &ice_servers,
                muted: &mut self.muted,
                key: self.key.as_ref(),
                events: &self.events,
                loopback_only: self.config.loopback_only,
            };
            tokio::select! {
                ended = peer.run(caller, &mut self.commands) => match ended {
                    Ok(Ended::Shutdown) => break,
                    Ok(Ended::Lost) => {}
                    Err(e) => log::warn!("the connection failed: {e:#}"),
                },
                newer = listener.callers.recv() => next = newer,
            }
        }
        listener.close().await;
    }

    /// The next page that dials our lobby. `None` on shutdown.
    async fn await_caller(&mut self, listener: &mut Listener) -> Option<Connection> {
        self.say(LobbyEvent::State(LinkState::Waiting));
        loop {
            tokio::select! {
                caller = listener.callers.recv() => return caller,
                command = self.commands.recv() => match command {
                    None | Some(LobbyCommand::Shutdown) => return None,
                    Some(LobbyCommand::Mute(muted)) => self.muted = muted,
                    Some(_) => {}
                },
            }
        }
    }

    /// One try at the friend's lobby, which may take long. `None` on shutdown.
    async fn dial(&mut self, invite: &str) -> Option<anyhow::Result<Connection>> {
        let dialling = signal::dial(invite);
        tokio::pin!(dialling);
        loop {
            tokio::select! {
                dialled = &mut dialling => return Some(dialled),
                command = self.commands.recv() => match command {
                    None | Some(LobbyCommand::Shutdown) => return None,
                    Some(LobbyCommand::Mute(muted)) => self.muted = muted,
                    Some(_) => {}
                },
            }
        }
    }

    async fn visit(&mut self, invite: &str) {
        let mut attempt = 0;
        loop {
            self.say(LobbyEvent::State(LinkState::Reaching));
            let Some(dialled) = self.dial(invite).await else {
                return;
            };
            match dialled {
                Ok(link) => {
                    self.say(LobbyEvent::State(LinkState::Connecting));
                    let peer = Peer {
                        hosting: false,
                        name: &self.config.name,
                        ice_servers: &[],
                        muted: &mut self.muted,
                        key: self.key.as_ref(),
                        events: &self.events,
                        loopback_only: self.config.loopback_only,
                    };
                    match peer.run(link, &mut self.commands).await {
                        Ok(Ended::Shutdown) => return,
                        Ok(Ended::Lost) => attempt = 0,
                        Err(e) => log::warn!("the connection failed: {e:#}"),
                    }
                }
                Err(e) => {
                    log::info!("the friend's lobby does not answer: {e:#}");
                    self.say(LobbyEvent::Status(format!("Waiting for your friend's lobby ({e})")));
                }
            }
            self.say(LobbyEvent::State(LinkState::Waiting));
            if !self.idle(Duration::from_millis(next_dial_retry_delay_ms(attempt))).await {
                return;
            }
            attempt += 1;
        }
    }
}
