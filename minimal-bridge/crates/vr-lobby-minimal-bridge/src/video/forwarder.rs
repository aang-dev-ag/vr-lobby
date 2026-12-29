//! One sidecar per source that the page watches, its pictures handed to whoever watches, without
//! transcoding, and the page's input handed to the sidecar.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use anyhow::Result;
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use vr_lobby_minimal_bridge_proto::{self as wire, BridgeFrame, VideoStreamState};
use vr_lobby_proto::ipc::{DaemonToSidecar, PointerButton, PointerInput, SidecarToDaemon};

use super::h264::{AccessUnit, Parameters};
use super::peer::{self, Peer};
use super::sidecar::{self, Commands, StreamParams};
use super::{input, launch, refused};
use crate::contracts::{BridgeState, VideoSourceConfig, locked};

/// Pictures a slow viewer may be behind before it skips to the next keyframe.
const BEHIND: usize = 30;

/// A source's pictures, and the way to ask for a keyframe.
pub struct Subscription {
    pub units: broadcast::Receiver<Arc<AccessUnit>>,
    pub keyframes: mpsc::Sender<()>,
}

struct Stream {
    serial: u64,
    params: StreamParams,
    units: broadcast::Sender<Arc<AccessUnit>>,
    keyframes: mpsc::Sender<()>,
    input: mpsc::UnboundedSender<DaemonToSidecar>,
    stop: CancellationToken,
    task: JoinHandle<()>,
    /// What it runs at and whether its host takes the mouse and the keyboard, once it has said.
    live: Option<((u32, u32, u32), bool, bool)>,
}

struct Source {
    config: VideoSourceConfig,
    state: VideoStreamState,
    detail: Option<String>,
    stream: Option<Stream>,
    /// The sidecar that was told to end; the next one waits for it, as the host has one session.
    leaving: Option<JoinHandle<()>>,
    /// Viewers of the WebCodecs socket.
    sockets: usize,
    /// The page's WebRTC connection, and which one it is. Empty while its offer is made.
    peer: Option<(u64, Option<Peer>)>,
    /// The mouse buttons that the page holds down on the host.
    held: Vec<PointerButton>,
}

impl Source {
    fn takes(&self) -> (bool, bool) {
        match self.stream.as_ref().and_then(|s| s.live) {
            Some((_, pointer, keyboard)) => (
                self.config.control && pointer,
                self.config.control && keyboard,
            ),
            None => (false, false),
        }
    }

    fn described(&self) -> BridgeFrame {
        let size = self.stream.as_ref().and_then(|s| s.live).map(|l| l.0);
        let (pointer, keyboard) = self.takes();
        BridgeFrame::VideoState {
            source_id: self.config.id.clone(),
            state: self.state,
            detail: self.detail.clone(),
            width: size.map(|s| s.0),
            height: size.map(|s| s.1),
            fps: size.map(|s| s.2),
            pointer,
            keyboard,
        }
    }

    fn send_input(&self, input: DaemonToSidecar) {
        if let Some(stream) = &self.stream {
            // A sidecar that is ending takes nothing more.
            let _ = stream.input.send(input);
        }
    }

    /// The page stops watching: nothing it held stays down.
    fn drop_peer(&mut self) {
        self.peer = None;
        if !self.held.is_empty() {
            self.held.clear();
            self.send_input(DaemonToSidecar::Pointer(PointerInput::Release));
        }
    }

    /// Ends the sidecar. False if none ran.
    fn halt(&mut self) -> bool {
        self.drop_peer();
        let Some(stream) = self.stream.take() else {
            return false;
        };
        stream.stop.cancel();
        self.leaving = Some(stream.task);
        self.state = VideoStreamState::Idle;
        self.detail = None;
        true
    }
}

#[derive(Default)]
struct Inner {
    sources: BTreeMap<String, Source>,
    serial: u64,
    /// The frames for the page that is connected.
    page: Option<mpsc::UnboundedSender<BridgeFrame>>,
}

impl Inner {
    fn say(&self, frame: BridgeFrame) {
        if let Some(page) = &self.page {
            let _ = page.send(frame);
        }
    }

    fn say_state(&self, id: &str) {
        if let Some(source) = self.sources.get(id) {
            self.say(source.described());
        }
    }

    fn source(&mut self, id: &str) -> Result<&mut Source> {
        self.sources
            .get_mut(id)
            .ok_or_else(|| refused("unknown_id", format!("there is no video source \"{id}\"")))
    }

    /// The source, if it still runs the stream `serial`.
    fn running(&mut self, id: &str, serial: u64) -> Option<&mut Source> {
        self.sources
            .get_mut(id)
            .filter(|s| s.stream.as_ref().is_some_and(|s| s.serial == serial))
    }
}

pub(super) struct Forwarder {
    state: BridgeState,
    inner: Mutex<Inner>,
    me: Weak<Forwarder>,
}

impl Forwarder {
    pub fn new(state: BridgeState) -> Arc<Self> {
        let video = &state.config.features.video;
        let sources = video
            .sources
            .iter()
            .filter(|_| video.enabled)
            .map(|config| {
                let source = Source {
                    config: config.clone(),
                    state: VideoStreamState::Idle,
                    detail: None,
                    stream: None,
                    leaving: None,
                    sockets: 0,
                    peer: None,
                    held: Vec::new(),
                };
                (config.id.clone(), source)
            })
            .collect();
        Arc::new_cyclic(|me| Self {
            state,
            inner: Mutex::new(Inner {
                sources,
                ..Inner::default()
            }),
            me: me.clone(),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        locked(&self.inner)
    }

    pub fn connected(&self, page: mpsc::UnboundedSender<BridgeFrame>) {
        self.disconnected();
        self.lock().page = Some(page);
    }

    /// The page is gone: every stream ends.
    pub fn disconnected(&self) {
        let mut inner = self.lock();
        inner.page = None;
        for source in inner.sources.values_mut() {
            source.halt();
        }
    }

    /// Starts the sidecar of `id`, or joins the one that already runs so.
    fn join(&self, inner: &mut Inner, id: &str, params: StreamParams) -> Result<Subscription> {
        inner.serial += 1;
        let serial = inner.serial;
        let source = inner.source(id)?;
        if let Some(stream) = &source.stream
            && stream.params == params
        {
            let _ = stream.keyframes.try_send(());
            return Ok(Subscription {
                units: stream.units.subscribe(),
                keyframes: stream.keyframes.clone(),
            });
        }
        let launch = launch(&self.state, &source.config.host)?;
        source.halt();
        let before = source.leaving.take();
        let (units, first) = broadcast::channel(BEHIND);
        let (keyframes, asked) = mpsc::channel(1);
        let (input, typed) = mpsc::unbounded_channel();
        let stop = CancellationToken::new();
        let commands = Commands {
            keyframes: asked,
            input: typed,
            stop: stop.clone(),
        };
        let task = tokio::spawn({
            let (me, id) = (self.me.clone(), id.to_owned());
            let (params, units) = (params.clone(), units.clone());
            async move {
                if let Some(before) = before {
                    // Nothing to do with how it ended, only that it has.
                    let _ = before.await;
                }
                if commands.stop.is_cancelled() {
                    return;
                }
                let mut parameters = Parameters::default();
                let result = sidecar::run(&launch, &params, commands, |said| match said {
                    SidecarToDaemon::StreamStarted {
                        width,
                        height,
                        fps,
                        pointer,
                        keyboard,
                        ..
                    } => {
                        if let Some(me) = me.upgrade() {
                            me.started(&id, serial, ((width, height, fps), pointer, keyboard));
                        }
                    }
                    SidecarToDaemon::VideoAccessUnit {
                        pts_us,
                        keyframe,
                        data,
                    } => {
                        // Nobody listening is no error.
                        let _ = units.send(parameters.take(pts_us, keyframe, data));
                    }
                    // `sidecar::run` passes no others on.
                    _ => {}
                })
                .await;
                if let Some(me) = me.upgrade() {
                    me.ended(&id, serial, result.err().map(|e| format!("{e:#}")));
                }
            }
        });
        source.stream = Some(Stream {
            serial,
            params,
            units,
            keyframes: keyframes.clone(),
            input,
            stop,
            task,
            live: None,
        });
        source.state = VideoStreamState::Starting;
        source.detail = None;
        inner.say_state(id);
        Ok(Subscription {
            units: first,
            keyframes,
        })
    }

    fn started(&self, id: &str, serial: u64, live: ((u32, u32, u32), bool, bool)) {
        let mut inner = self.lock();
        if let Some(source) = inner.running(id, serial) {
            source.state = VideoStreamState::Live;
            if let Some(stream) = &mut source.stream {
                stream.live = Some(live);
            }
            inner.say_state(id);
        }
    }

    fn ended(&self, id: &str, serial: u64, why: Option<String>) {
        let mut inner = self.lock();
        if let Some(source) = inner.running(id, serial) {
            source.stream = None;
            source.peer = None;
            source.held.clear();
            if let Some(why) = &why {
                tracing::warn!("video source {id}: {why}");
            }
            source.state = match why {
                Some(_) => VideoStreamState::Error,
                None => VideoStreamState::Idle,
            };
            source.detail = why;
            inner.say_state(id);
        }
    }

    /// Ends the sidecar of a source that nobody watches any more, and says so. False if it stays
    /// as it is.
    fn release(inner: &mut Inner, id: &str) -> bool {
        let halted = inner
            .sources
            .get_mut(id)
            .is_some_and(|s| s.peer.is_none() && s.sockets == 0 && s.halt());
        if halted {
            inner.say_state(id);
        }
        halted
    }

    /// The page wants to watch: it is sent an offer.
    pub fn start(&self, id: &str, params: StreamParams) -> Result<()> {
        params
            .validate()
            .map_err(|e| refused("invalid", format!("{e:#}")))?;
        let mut inner = self.lock();
        let Subscription { units, keyframes } = self.join(&mut inner, id, params)?;
        inner.serial += 1;
        let serial = inner.serial;
        let source = inner.source(id)?;
        source.drop_peer();
        source.peer = Some((serial, None));
        let (me, id) = (self.me.clone(), id.to_owned());
        tokio::spawn(async move {
            let ended = {
                let (me, id) = (me.clone(), id.clone());
                move |why: String| {
                    if let Some(me) = me.upgrade() {
                        tracing::info!("video source {id}: {why}");
                        me.peer_ended(&id, serial);
                    }
                }
            };
            let made = peer::offer(units, keyframes, ended).await;
            if let Some(me) = me.upgrade() {
                me.offered(&id, serial, made);
            }
        });
        Ok(())
    }

    fn offered(&self, id: &str, serial: u64, made: Result<(String, Peer)>) {
        let mut inner = self.lock();
        // Stopped or asked anew meanwhile: the peer that was made is dropped.
        let Some(slot) = inner
            .sources
            .get_mut(id)
            .and_then(|s| s.peer.as_mut())
            .filter(|p| p.0 == serial)
        else {
            return;
        };
        match made {
            Ok((sdp, peer)) => {
                slot.1 = Some(peer);
                inner.say(BridgeFrame::VideoOffer {
                    source_id: id.to_owned(),
                    sdp,
                });
                // A page that joined a running stream is told its state too.
                inner.say_state(id);
            }
            Err(error) => {
                inner.say(BridgeFrame::Error {
                    req_id: None,
                    code: "failed".into(),
                    message: format!("video source {id}: {error:#}"),
                });
                self.peer_ended_locked(&mut inner, id, serial);
            }
        }
    }

    fn peer_ended(&self, id: &str, serial: u64) {
        self.peer_ended_locked(&mut self.lock(), id, serial);
    }

    fn peer_ended_locked(&self, inner: &mut Inner, id: &str, serial: u64) {
        if let Some(source) = inner.sources.get_mut(id)
            && source.peer.as_ref().is_some_and(|p| p.0 == serial)
        {
            source.drop_peer();
            Self::release(inner, id);
        }
    }

    pub fn answer(&self, id: &str, sdp: String) -> Result<()> {
        let mut inner = self.lock();
        let peer = inner.source(id)?.peer.as_mut().and_then(|p| p.1.as_mut());
        if peer.is_some_and(|p| p.answer(sdp)) {
            Ok(())
        } else {
            Err(refused(
                "invalid",
                format!("there is no offer to answer for \"{id}\""),
            ))
        }
    }

    pub fn keyframe(&self, id: &str) -> Result<()> {
        if let Some(stream) = &self.lock().source(id)?.stream {
            let _ = stream.keyframes.try_send(());
        }
        Ok(())
    }

    /// The page stops watching. Sockets of its own that are still open keep the stream.
    pub fn stop(&self, id: &str) -> Result<()> {
        let mut inner = self.lock();
        inner.source(id)?.drop_peer();
        if !Self::release(&mut inner, id) {
            // Told even if nothing changed.
            inner.say_state(id);
        }
        Ok(())
    }

    /// The source, if its configuration lets the page use it.
    fn controlled<'a>(inner: &'a mut Inner, id: &str) -> Result<&'a mut Source> {
        let source = inner.source(id)?;
        if !source.config.control {
            return Err(refused(
                "denied",
                format!("video source \"{id}\" is to be seen only (control = false)"),
            ));
        }
        Ok(source)
    }

    pub fn pointer(&self, id: &str, used: wire::PointerInput) -> Result<()> {
        let mut inner = self.lock();
        let source = Self::controlled(&mut inner, id)?;
        // A host that takes no mouse, or a stream that is just ending: nothing to complain about.
        if !source.takes().0 {
            return Ok(());
        }
        let Some(used) = input::pointer(used) else {
            return Ok(());
        };
        if let PointerInput::Button { button, down, .. } = used {
            source.held.retain(|held| *held != button);
            if down {
                source.held.push(button);
            }
        }
        source.send_input(DaemonToSidecar::Pointer(used));
        Ok(())
    }

    pub fn keyboard(&self, id: &str, used: wire::KeyboardInput) -> Result<()> {
        let mut inner = self.lock();
        let source = Self::controlled(&mut inner, id)?;
        if source.takes().1
            && let Some(used) = input::keyboard(used)
        {
            source.send_input(DaemonToSidecar::Keyboard(used));
        }
        Ok(())
    }

    /// For a viewer of the WebCodecs socket, of a stream the page has started, until the returned
    /// guard is dropped.
    pub fn watch(&self, id: &str) -> Result<(Subscription, Watching)> {
        let mut inner = self.lock();
        let source = inner.source(id)?;
        let Some(stream) = &source.stream else {
            return Err(refused(
                "invalid",
                format!("video source \"{id}\" is not started"),
            ));
        };
        let subscription = Subscription {
            units: stream.units.subscribe(),
            keyframes: stream.keyframes.clone(),
        };
        let _ = stream.keyframes.try_send(());
        source.sockets += 1;
        let watching = Watching {
            forwarder: self.me.clone(),
            id: id.to_owned(),
        };
        Ok((subscription, watching))
    }
}

pub(super) struct Watching {
    forwarder: Weak<Forwarder>,
    id: String,
}

impl Drop for Watching {
    fn drop(&mut self) {
        if let Some(forwarder) = self.forwarder.upgrade() {
            let mut inner = forwarder.lock();
            if let Some(source) = inner.sources.get_mut(&self.id) {
                source.sockets = source.sockets.saturating_sub(1);
                Forwarder::release(&mut inner, &self.id);
            }
        }
    }
}
