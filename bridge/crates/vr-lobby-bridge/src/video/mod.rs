//! Forwarded video: the sources of `[video]`, one sidecar per source that someone watches, and
//! its pictures and sound handed to whoever watches it, without transcoding.

pub mod h264;
pub mod peer;
pub mod sidecar;
pub mod socket;

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use anyhow::{Result, anyhow, bail};
use indexmap::IndexMap;
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use vr_lobby_bridge_proto::v2_page::BridgeMessage;
use vr_lobby_bridge_proto::video::{PointerAction, PointerButton, StreamState, VideoSource};
use vr_lobby_proto::ipc::{self, PointerInput};

use crate::config::{SourceKind, VideoSourceSection};
use crate::hub::Hub;
use h264::{AccessUnit, Parameters};
use peer::Peer;

/// Pictures a slow viewer may be behind before it skips to the next keyframe.
const BEHIND: usize = 30;
/// Packets of sound a slow listener may be behind before it skips some: a second of them.
const SOUND_BEHIND: usize = 200;

/// One Opus packet of a source's sound: 48 kHz, stereo, as its host made it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sound {
    /// From the first packet of the stream.
    pub pts_us: u64,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct VideoOptions {
    pub sources: Vec<VideoSourceSection>,
    /// The sidecar.
    pub program: PathBuf,
    /// Where the sidecar keeps what it was paired with.
    pub identities: PathBuf,
}

/// A source's pictures and sound, and the way to ask for a keyframe.
pub struct Subscription {
    pub units: broadcast::Receiver<Arc<AccessUnit>>,
    pub sound: broadcast::Receiver<Arc<Sound>>,
    pub keyframes: mpsc::Sender<()>,
}

struct Stream {
    serial: u64,
    units: broadcast::Sender<Arc<AccessUnit>>,
    sound: broadcast::Sender<Arc<Sound>>,
    keyframes: mpsc::Sender<()>,
    pointer: mpsc::UnboundedSender<PointerInput>,
    stop: CancellationToken,
    task: JoinHandle<()>,
}

struct Source {
    config: VideoSourceSection,
    state: StreamState,
    detail: Option<String>,
    /// What the running stream is, when it has said.
    size: Option<(u32, u32, u32)>,
    /// Whether the running stream's host takes our mouse.
    takes_mouse: bool,
    stream: Option<Stream>,
    /// Kept running with nobody watching, because it was started by hand.
    pinned: bool,
    /// Viewers of the WebCodecs socket.
    sockets: usize,
    /// The page's WebRTC connection, and which one it is.
    peer: Option<(u64, Peer)>,
}

impl Source {
    fn new(config: VideoSourceSection) -> Self {
        Self {
            config,
            state: StreamState::Idle,
            detail: None,
            size: None,
            takes_mouse: false,
            stream: None,
            pinned: false,
            sockets: 0,
            peer: None,
        }
    }

    fn described(&self) -> VideoSource {
        let c = &self.config;
        let (width, height, fps) = self.size.unwrap_or((c.width, c.height, c.fps));
        VideoSource {
            id: c.id.clone(),
            label: c.label.clone().unwrap_or_else(|| c.id.clone()),
            width,
            height,
            fps,
            state: self.state,
            pointer: self.controllable(),
            audio: c.audio,
        }
    }

    fn controllable(&self) -> bool {
        self.config.control && self.takes_mouse
    }

    /// The page stops watching: nothing it held stays down.
    fn drop_peer(&mut self) {
        if self.peer.take().is_some()
            && let Some(stream) = &self.stream
        {
            let _ = stream.pointer.send(PointerInput::Release);
        }
    }

    fn watched(&self) -> bool {
        self.pinned || self.sockets > 0 || self.peer.is_some()
    }

    /// Ends the sidecar. Returns its task, which is over when the sidecar is.
    fn halt(&mut self) -> Option<JoinHandle<()>> {
        let stream = self.stream.take()?;
        stream.stop.cancel();
        self.state = StreamState::Idle;
        self.detail = None;
        self.size = None;
        self.takes_mouse = false;
        Some(stream.task)
    }
}

struct Inner {
    sources: IndexMap<String, Source>,
    serial: u64,
    closed: bool,
}

pub struct Forwarder {
    hub: Weak<Hub>,
    program: PathBuf,
    identities: PathBuf,
    inner: Mutex<Inner>,
    me: Weak<Forwarder>,
}

fn sources_of(configs: Vec<VideoSourceSection>) -> IndexMap<String, Source> {
    configs
        .into_iter()
        .map(|c| (c.id.clone(), Source::new(c)))
        .collect()
}

impl Forwarder {
    pub fn new(hub: &Arc<Hub>, options: VideoOptions) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            hub: Arc::downgrade(hub),
            program: options.program,
            identities: options.identities,
            inner: Mutex::new(Inner {
                sources: sources_of(options.sources),
                serial: 0,
                closed: false,
            }),
            me: me.clone(),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn notify(&self, message: &BridgeMessage) {
        if let Some(hub) = self.hub.upgrade() {
            hub.page.notify(message);
        }
    }

    fn say_state(&self, id: &str, source: &Source) {
        self.notify(&BridgeMessage::VideoState {
            source_id: id.to_owned(),
            state: source.state,
            detail: source.detail.clone(),
        });
    }

    pub fn list(&self) -> Vec<VideoSource> {
        self.lock()
            .sources
            .values()
            .map(Source::described)
            .collect()
    }

    pub fn config(&self, id: &str) -> Option<VideoSourceSection> {
        self.lock().sources.get(id).map(|s| s.config.clone())
    }

    /// Tells a page what there is to watch.
    pub fn greet(&self) {
        let sources = self.list();
        if !sources.is_empty() {
            self.notify(&BridgeMessage::VideoSources { sources });
        }
    }

    /// Takes a changed list. A source that stayed as it was keeps running.
    pub fn reconfigure(&self, sources: Vec<VideoSourceSection>) {
        let mut inner = self.lock();
        let mut old = std::mem::take(&mut inner.sources);
        inner.sources = sources
            .into_iter()
            .map(|config| {
                let source = match old.shift_remove(&config.id) {
                    Some(source) if source.config == config => source,
                    Some(mut source) => {
                        source.halt();
                        Source::new(config.clone())
                    }
                    None => Source::new(config.clone()),
                };
                (config.id, source)
            })
            .collect();
        for mut source in old.into_values() {
            source.halt();
        }
        let sources = inner.sources.values().map(Source::described).collect();
        drop(inner);
        self.notify(&BridgeMessage::VideoSources { sources });
    }

    fn source<'a>(inner: &'a mut Inner, id: &str) -> Result<&'a mut Source> {
        if inner.closed {
            bail!("the bridge is stopping");
        }
        inner
            .sources
            .get_mut(id)
            .ok_or_else(|| anyhow!("there is no video source \"{id}\""))
    }

    /// Starts the source's sidecar if it does not run, and joins it.
    fn join(&self, inner: &mut Inner, id: &str) -> Result<Subscription> {
        inner.serial += 1;
        let serial = inner.serial;
        let source = Self::source(inner, id)?;
        if source.config.kind != SourceKind::Moonlight {
            bail!("sources of kind \"relay\" are not there yet");
        }
        if let Some(stream) = &source.stream {
            let _ = stream.keyframes.try_send(());
            return Ok(Subscription {
                units: stream.units.subscribe(),
                sound: stream.sound.subscribe(),
                keyframes: stream.keyframes.clone(),
            });
        }
        let (units, first) = broadcast::channel(BEHIND);
        let (sound, first_sound) = broadcast::channel(SOUND_BEHIND);
        let (keyframes, asked) = mpsc::channel(1);
        let (pointer, moved) = mpsc::unbounded_channel();
        let stop = CancellationToken::new();
        let task = tokio::spawn({
            let me = self.me.clone();
            let (program, identities) = (self.program.clone(), self.identities.clone());
            let (config, units, sound, stop, id) = (
                source.config.clone(),
                units.clone(),
                sound.clone(),
                stop.clone(),
                id.to_owned(),
            );
            async move {
                let mut parameters = Parameters::default();
                let result =
                    sidecar::run(&program, &identities, &config, asked, moved, stop, |said| {
                        match said {
                            sidecar::Said::Started {
                                width,
                                height,
                                fps,
                                pointer,
                            } => {
                                if let Some(me) = me.upgrade() {
                                    me.started(&id, serial, (width, height, fps), pointer);
                                }
                            }
                            sidecar::Said::Video {
                                pts_us,
                                keyframe,
                                data,
                            } => {
                                // Nobody listening is no error.
                                let _ = units.send(parameters.take(pts_us, keyframe, data));
                            }
                            sidecar::Said::Audio { pts_us, data } => {
                                let _ = sound.send(Arc::new(Sound { pts_us, data }));
                            }
                        }
                    })
                    .await;
                if let Some(me) = me.upgrade() {
                    me.ended(&id, serial, result.err().map(|e| format!("{e:#}")));
                }
            }
        });
        source.stream = Some(Stream {
            serial,
            units,
            sound,
            keyframes: keyframes.clone(),
            pointer,
            stop,
            task,
        });
        source.state = StreamState::Starting;
        source.detail = None;
        self.say_state(id, source);
        Ok(Subscription {
            units: first,
            sound: first_sound,
            keyframes,
        })
    }

    fn started(&self, id: &str, serial: u64, size: (u32, u32, u32), takes_mouse: bool) {
        let mut inner = self.lock();
        if let Some(source) = inner.sources.get_mut(id)
            && source.stream.as_ref().is_some_and(|s| s.serial == serial)
        {
            source.state = StreamState::Live;
            source.size = Some(size);
            source.takes_mouse = takes_mouse;
            if source.config.control && !takes_mouse {
                tracing::info!(
                    "video source {id}: its host does not let the bridge use the mouse (Apollo: the device's permissions)"
                );
            }
            self.say_state(id, source);
            // Whether it can be clicked is in the list.
            let sources = inner.sources.values().map(Source::described).collect();
            drop(inner);
            self.notify(&BridgeMessage::VideoSources { sources });
        }
    }

    fn ended(&self, id: &str, serial: u64, why: Option<String>) {
        let mut inner = self.lock();
        if let Some(source) = inner.sources.get_mut(id)
            && source.stream.as_ref().is_some_and(|s| s.serial == serial)
        {
            source.stream = None;
            source.peer = None;
            source.pinned = false;
            source.size = None;
            source.takes_mouse = false;
            if let Some(why) = &why {
                tracing::warn!("video source {id}: {why}");
            }
            source.state = if why.is_some() {
                StreamState::Error
            } else {
                StreamState::Idle
            };
            source.detail = why;
            self.say_state(id, source);
        }
    }

    /// Ends the sidecar of a source that nobody watches any more.
    fn release(&self, id: &str, inner: &mut Inner) {
        if let Some(source) = inner.sources.get_mut(id)
            && !source.watched()
            && source.halt().is_some()
        {
            self.say_state(id, source);
        }
    }

    /// Keeps a source running whether or not anyone watches.
    pub fn start(&self, id: &str) -> Result<()> {
        let mut inner = self.lock();
        self.join(&mut inner, id)?;
        Self::source(&mut inner, id)?.pinned = true;
        Ok(())
    }

    /// Ends a source for all who watch it.
    pub fn stop(&self, id: &str) -> Result<()> {
        let mut inner = self.lock();
        let source = Self::source(&mut inner, id)?;
        source.pinned = false;
        source.peer = None;
        if source.halt().is_some() {
            self.say_state(id, source);
        }
        Ok(())
    }

    /// The page wants to watch: it is sent an offer. `audio`: it takes the source's sound too.
    pub async fn page_start(&self, id: &str, audio: bool) -> Result<()> {
        let (subscription, serial, audio) = {
            let mut inner = self.lock();
            let subscription = self.join(&mut inner, id)?;
            inner.serial += 1;
            let audio = audio && Self::source(&mut inner, id)?.config.audio;
            (subscription, inner.serial, audio)
        };
        let ended = {
            let (me, id) = (self.me.clone(), id.to_owned());
            move |why: String| {
                if let Some(me) = me.upgrade() {
                    tracing::info!("video source {id}: {why}");
                    let mut inner = me.lock();
                    if let Some(source) = inner.sources.get_mut(&id)
                        && source.peer.as_ref().is_some_and(|p| p.0 == serial)
                    {
                        source.drop_peer();
                        me.release(&id, &mut inner);
                    }
                }
            }
        };
        let sound = audio.then_some(subscription.sound);
        let made = peer::offer(subscription.units, sound, subscription.keyframes, ended).await;
        let mut inner = self.lock();
        match made {
            Ok((sdp, peer)) => {
                let source = Self::source(&mut inner, id)?;
                source.peer = Some((serial, peer));
                self.notify(&BridgeMessage::VideoOffer {
                    source_id: id.to_owned(),
                    sdp,
                });
                // A page that joined a running stream is told its state too.
                self.say_state(id, source);
                Ok(())
            }
            Err(error) => {
                self.release(id, &mut inner);
                Err(error)
            }
        }
    }

    pub fn page_answer(&self, id: &str, sdp: String) -> Result<()> {
        let mut inner = self.lock();
        let source = Self::source(&mut inner, id)?;
        if source.peer.as_mut().is_some_and(|p| p.1.answer(sdp)) {
            Ok(())
        } else {
            bail!("there is no offer to answer for \"{id}\"")
        }
    }

    pub fn keyframe(&self, id: &str) -> Result<()> {
        let mut inner = self.lock();
        if let Some(stream) = &Self::source(&mut inner, id)?.stream {
            let _ = stream.keyframes.try_send(());
        }
        Ok(())
    }

    pub fn page_stop(&self, id: &str) -> Result<()> {
        let mut inner = self.lock();
        Self::source(&mut inner, id)?.drop_peer();
        self.release(id, &mut inner);
        Ok(())
    }

    /// The page's pointer on the picture it watches.
    pub fn page_pointer(
        &self,
        id: &str,
        action: PointerAction,
        (u, v): (f64, f64),
        button: Option<PointerButton>,
        dy: Option<f64>,
    ) -> Result<()> {
        let mut inner = self.lock();
        let source = Self::source(&mut inner, id)?;
        // A source to be seen only, or one that is just ending: nothing to complain about.
        let (true, true, Some(stream)) =
            (source.controllable(), source.peer.is_some(), &source.stream)
        else {
            return Ok(());
        };
        if let Some(input) = pointer_input(action, u, v, button, dy) {
            let _ = stream.pointer.send(input);
        }
        Ok(())
    }

    /// The page is gone: what only it watched ends.
    pub fn page_gone(&self) {
        let mut inner = self.lock();
        let ids: Vec<String> = inner.sources.keys().cloned().collect();
        for id in ids {
            if let Some(source) = inner.sources.get_mut(&id)
                && source.peer.is_some()
            {
                source.drop_peer();
                self.release(&id, &mut inner);
            }
        }
    }

    /// For a viewer of the WebCodecs socket, until the returned guard is dropped.
    pub fn watch(&self, id: &str) -> Result<(Subscription, Watching)> {
        let mut inner = self.lock();
        let subscription = self.join(&mut inner, id)?;
        Self::source(&mut inner, id)?.sockets += 1;
        let watching = Watching {
            forwarder: self.me.clone(),
            id: id.to_owned(),
        };
        Ok((subscription, watching))
    }

    /// Ends every sidecar. Resolves once they have ended.
    pub async fn shutdown(&self) {
        let tasks: Vec<JoinHandle<()>> = {
            let mut inner = self.lock();
            inner.closed = true;
            inner
                .sources
                .values_mut()
                .filter_map(|source| {
                    source.peer = None;
                    source.halt()
                })
                .collect()
        };
        for task in tasks {
            let _ = task.await;
        }
    }
}

/// Nothing for what is no place on the picture, or a wheel that did not turn.
fn pointer_input(
    action: PointerAction,
    u: f64,
    v: f64,
    button: Option<PointerButton>,
    dy: Option<f64>,
) -> Option<PointerInput> {
    let across = |at: f64| {
        at.is_finite()
            .then(|| (at.clamp(0.0, 1.0) * f64::from(u16::MAX)).round() as u16)
    };
    let (x, y) = (across(u)?, across(v)?);
    let button = match button.unwrap_or(PointerButton::Left) {
        PointerButton::Left => ipc::PointerButton::Left,
        PointerButton::Right => ipc::PointerButton::Right,
        PointerButton::Middle => ipc::PointerButton::Middle,
    };
    Some(match action {
        PointerAction::Move => PointerInput::Move { x, y },
        PointerAction::Down | PointerAction::Up => PointerInput::Button {
            x,
            y,
            button,
            down: action == PointerAction::Down,
        },
        PointerAction::Scroll => {
            // Ten notches in one message is already more than a wheel turns at once.
            let amount = (dy?.clamp(-10.0, 10.0) * 120.0).round() as i16;
            if amount == 0 {
                return None;
            }
            PointerInput::Wheel { x, y, amount }
        }
    })
}

pub struct Watching {
    forwarder: Weak<Forwarder>,
    id: String,
}

impl Drop for Watching {
    fn drop(&mut self) {
        if let Some(forwarder) = self.forwarder.upgrade() {
            let mut inner = forwarder.lock();
            if let Some(source) = inner.sources.get_mut(&self.id) {
                source.sockets = source.sockets.saturating_sub(1);
                forwarder.release(&self.id, &mut inner);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pointer_stays_on_the_picture() {
        let at = |u, v| pointer_input(PointerAction::Move, u, v, None, None);
        assert_eq!(at(0.0, 1.0), Some(PointerInput::Move { x: 0, y: u16::MAX }));
        assert_eq!(at(-3.0, 7.0), at(0.0, 1.0));
        assert_eq!(at(f64::NAN, 0.5), None);
        let wheel = |dy| pointer_input(PointerAction::Scroll, 0.0, 0.0, None, dy);
        assert_eq!(wheel(Some(0.001)), None);
        assert_eq!(wheel(None), None);
        assert_eq!(
            wheel(Some(-1e9)),
            Some(PointerInput::Wheel {
                x: 0,
                y: 0,
                amount: -1200
            })
        );
    }
}
