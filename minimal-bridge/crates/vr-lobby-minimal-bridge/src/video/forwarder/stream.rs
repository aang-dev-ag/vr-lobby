//! A source's stream: its sidecar started, and what the sidecar says handed on to whoever
//! watches and to the page.

use std::sync::Arc;

use anyhow::Result;
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use vr_lobby_minimal_bridge_proto::{BridgeFrame, VideoCodec, VideoStreamState};
use vr_lobby_proto::ipc::{DaemonToSidecar, SidecarToDaemon};

use super::{Forwarder, Inner};
use crate::video::h264::{AccessUnit, Parameters};
use crate::video::held::Held;
use crate::video::launch;
use crate::video::peer::Sound;
use crate::video::sidecar::{self, Commands, StreamParams};

/// Pictures a slow viewer may be behind before it skips to the next keyframe.
const BEHIND: usize = 30;

/// Packets of sound a slow viewer may be behind: a third of a second.
const BEHIND_SOUND: usize = 64;

/// A source's pictures and sound, and the way to ask for a keyframe.
pub struct Subscription {
    pub units: broadcast::Receiver<Arc<AccessUnit>>,
    /// Where the stream was asked for with its sound.
    pub sound: Option<broadcast::Receiver<Arc<Sound>>>,
    pub keyframes: mpsc::Sender<()>,
    pub codec: VideoCodec,
}

/// What a stream turned out to be, once its sidecar has said.
#[derive(Clone, Copy)]
pub(super) struct Live {
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) fps: u32,
    pub(super) pointer: bool,
    pub(super) keyboard: bool,
    pub(super) audio: bool,
    pub(super) touch: bool,
    pub(super) gamepad: bool,
}

pub(super) struct Stream {
    pub(super) serial: u64,
    pub(super) params: StreamParams,
    pub(super) units: broadcast::Sender<Arc<AccessUnit>>,
    pub(super) sound: broadcast::Sender<Arc<Sound>>,
    pub(super) keyframes: mpsc::Sender<()>,
    pub(super) input: mpsc::UnboundedSender<DaemonToSidecar>,
    pub(super) stop: CancellationToken,
    pub(super) task: JoinHandle<()>,
    pub(super) live: Option<Live>,
}

impl Stream {
    /// What a new viewer gets: the pictures from now on, and a keyframe asked for.
    pub(super) fn subscribe(&self) -> Subscription {
        let units = self.units.subscribe();
        let sound = self.params.audio.then(|| self.sound.subscribe());
        let keyframes = self.keyframes.clone();
        let _ = keyframes.try_send(());
        let codec = self.params.codec;
        Subscription {
            units,
            sound,
            keyframes,
            codec,
        }
    }
}

impl Forwarder {
    /// Starts the sidecar of `id`, or joins the one that already runs so.
    pub(super) fn join(
        &self,
        inner: &mut Inner,
        id: &str,
        params: StreamParams,
    ) -> Result<Subscription> {
        inner.serial += 1;
        let serial = inner.serial;
        let source = inner.source(id)?;
        if let Some(stream) = &source.stream
            && stream.params == params
        {
            return Ok(stream.subscribe());
        }
        let launch = launch(&self.state, &source.config.host)?;
        source.halt();
        let before = source.leaving.take();
        let (units, first) = broadcast::channel(BEHIND);
        let (sound, first_sound) = broadcast::channel(BEHIND_SOUND);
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
            let (params, units, sound) = (params.clone(), units.clone(), sound.clone());
            async move {
                if let Some(before) = before {
                    // Nothing to do with how it ended, only that it has.
                    let _ = before.await;
                }
                if commands.stop.is_cancelled() {
                    return;
                }
                let mut parameters = Parameters::default();
                let codec = params.codec;
                let result = sidecar::run(&launch, &params, commands, |said| match said {
                    SidecarToDaemon::StreamStarted {
                        width,
                        height,
                        fps,
                        pointer,
                        keyboard,
                        audio,
                        touch,
                        gamepad,
                        ..
                    } => {
                        if let Some(me) = me.upgrade() {
                            let live = Live {
                                width,
                                height,
                                fps,
                                pointer,
                                keyboard,
                                audio,
                                touch,
                                gamepad,
                            };
                            me.started(&id, serial, live);
                        }
                    }
                    SidecarToDaemon::VideoAccessUnit {
                        pts_us,
                        keyframe,
                        data,
                    } => {
                        // The sidecar puts the parameter sets of the newer codecs itself.
                        let unit = if codec == VideoCodec::H264 {
                            parameters.take(pts_us, keyframe, data)
                        } else {
                            Arc::new(AccessUnit {
                                pts_us,
                                keyframe,
                                data,
                            })
                        };
                        // Nobody listening is no error.
                        let _ = units.send(unit);
                    }
                    SidecarToDaemon::AudioPacket { pts_us, data } => {
                        let _ = sound.send(Arc::new(Sound { pts_us, data }));
                    }
                    SidecarToDaemon::Rumble { index, low, high } => {
                        if let Some(me) = me.upgrade() {
                            me.rumbled(&id, serial, index, low, high);
                        }
                    }
                    // `sidecar::run` passes no others on.
                    SidecarToDaemon::StreamStopped => {}
                })
                .await;
                if let Some(me) = me.upgrade() {
                    me.ended(&id, serial, result.err().map(|e| format!("{e:#}")));
                }
            }
        });
        let first_sound = params.audio.then_some(first_sound);
        let codec = params.codec;
        source.stream = Some(Stream {
            serial,
            params,
            units,
            sound,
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
            sound: first_sound,
            keyframes,
            codec,
        })
    }

    fn rumbled(&self, id: &str, serial: u64, index: u8, low: u16, high: u16) {
        let mut inner = self.lock();
        if inner.running(id, serial).is_some() {
            inner.say(BridgeFrame::VideoRumble {
                source_id: id.to_owned(),
                index,
                low,
                high,
            });
        }
    }

    fn started(&self, id: &str, serial: u64, live: Live) {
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
            source.held = Held::default();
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
}
