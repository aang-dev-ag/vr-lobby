//! PipeWire 1.6.8 capture worker with auto-reconnect, `steamos.mic-filters`
//! AEC metadata watcher, and per-game `Stream/Input/Audio` handoff detection.

use std::cell::RefCell;
use std::collections::HashSet;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use pipewire as pw;
use pw::metadata::Metadata;
use pw::properties::properties;
use pw::spa::param::audio::{AudioFormat, AudioInfoRaw};
use pw::spa::param::format::{MediaSubtype, MediaType};
use pw::spa::pod::Pod;
use pw::stream::{StreamFlags, StreamListener};

use crate::aec::{parse_steamos_mic_filters, AecStatus, MicFilterSettings};
use crate::handoff::{
    read_steam_app_id_for_pid, ActiveMicStream, HandoffConfig, HandoffState, HandoffTracker,
};
use crate::opus::{OPUS_FRAME_SAMPLES, OPUS_SAMPLE_RATE};

#[derive(Clone, Debug)]
pub enum PwEvent {
    MicFrame(Vec<f32>),
    AecUpdated {
        settings: Option<MicFilterSettings>,
        system_aec_active: bool,
        post_open_verified: bool,
    },
    HandoffChanged(HandoffState),
    Status(String),
}

pub struct PwWorkerHandle {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl PwWorkerHandle {
    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for PwWorkerHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn start_pipewire_worker(
    handoff_config: HandoffConfig,
    capture_enabled: bool,
) -> (PwWorkerHandle, Receiver<PwEvent>) {
    let (tx, rx) = mpsc::sync_channel::<PwEvent>(64);
    let stop = Arc::new(AtomicBool::new(false));
    let stop_clone = Arc::clone(&stop);

    let thread = thread::Builder::new()
        .name("vr-lobby-pw".into())
        .spawn(move || {
            pw::init();
            while !stop_clone.load(Ordering::Relaxed) {
                if let Err(err) =
                    run_once(&tx, &stop_clone, handoff_config.clone(), capture_enabled)
                {
                    let _ = tx.try_send(PwEvent::Status(format!(
                        "PipeWire disconnected ({err}); reconnecting..."
                    )));
                    log::warn!("PipeWire loop ended: {err}");
                }
                for _ in 0..10 {
                    if stop_clone.load(Ordering::Relaxed) {
                        return;
                    }
                    thread::sleep(Duration::from_millis(200));
                }
            }
        })
        .expect("spawning PipeWire thread");

    (
        PwWorkerHandle {
            stop,
            thread: Some(thread),
        },
        rx,
    )
}

fn is_internal_filter_node(name: &str) -> bool {
    matches!(
        name,
        "eq_source"
            | "echo_cancel_source"
            | "echo_cancel_fallback_source"
            | "ns_source"
            | "eq_capture"
            | "echo_cancel_capture"
            | "echo_cancel_fallback_capture"
            | "ns_capture"
            | "vr-lobby-mic"
    ) || name.starts_with("alsa_loopback_stream.")
}

fn run_once(
    tx: &SyncSender<PwEvent>,
    stop: &Arc<AtomicBool>,
    handoff_config: HandoffConfig,
    capture_enabled: bool,
) -> anyhow::Result<()> {
    let mainloop = pw::main_loop::MainLoopRc::new(None)?;
    let context = pw::context::ContextRc::new(&mainloop, None)?;
    let core = context.connect_rc(None)?;
    let registry = core.get_registry_rc()?;

    let our_pid = std::process::id();
    let aec = Rc::new(RefCell::new(AecStatus::default()));
    let tracker = Rc::new(RefCell::new(HandoffTracker::new(handoff_config)));
    let last_handoff = Rc::new(RefCell::new(HandoffState::default()));
    let active_nodes = Rc::new(RefCell::new(HashSet::<u32>::new()));
    // Retain metadata proxies + listeners so PipeWire continues delivering property updates.
    let meta_proxies = Rc::new(RefCell::new(Vec::<(
        Metadata,
        pw::metadata::MetadataListener,
    )>::new()));

    let stop_timer = Arc::clone(stop);
    let ml_weak = mainloop.downgrade();
    let timer = mainloop.loop_().add_timer(move |_| {
        if stop_timer.load(Ordering::Relaxed) {
            if let Some(ml) = ml_weak.upgrade() {
                ml.quit();
            }
        }
    });
    timer.update_timer(
        Some(Duration::from_millis(100)),
        Some(Duration::from_millis(100)),
    );

    let tx_err = tx.clone();
    let ml_err = mainloop.downgrade();
    let _core_listener = core
        .add_listener_local()
        .error(move |_id, _seq, _res, message| {
            let _ = tx_err.try_send(PwEvent::Status(format!("PipeWire core error: {message}")));
            if let Some(ml) = ml_err.upgrade() {
                ml.quit();
            }
        })
        .register();

    let reg_weak = registry.downgrade();
    let tx_reg = tx.clone();
    let aec_reg = Rc::clone(&aec);
    let tracker_reg = Rc::clone(&tracker);
    let last_ho_reg = Rc::clone(&last_handoff);
    let nodes_reg = Rc::clone(&active_nodes);
    let meta_reg = Rc::clone(&meta_proxies);

    let tx_rm = tx.clone();
    let tracker_rm = Rc::clone(&tracker);
    let last_ho_rm = Rc::clone(&last_handoff);
    let nodes_rm = Rc::clone(&active_nodes);

    let _reg_listener = registry
        .add_listener_local()
        .global(move |global| {
            let Some(props) = global.props else {
                return;
            };
            match global.type_ {
                pw::types::ObjectType::Metadata => {
                    let name = props.get("metadata.name").unwrap_or("");
                    if name == "sm-settings" || name == "steamos-filters" {
                        if let Some(reg) = reg_weak.upgrade() {
                            if let Ok(meta) = reg.bind::<Metadata, _>(global) {
                                let is_sm = name == "sm-settings";
                                let aec_cb = Rc::clone(&aec_reg);
                                let tx_cb = tx_reg.clone();
                                let listener = meta
                                    .add_listener_local()
                                    .property(move |_subj, key, _ty, val| {
                                        if is_sm && key == Some("steamos.mic-filters") {
                                            if let Some(raw) = val {
                                                let parsed = parse_steamos_mic_filters(raw);
                                                let mut st = aec_cb.borrow_mut();
                                                st.settings = parsed;
                                                let _ = tx_cb.try_send(PwEvent::AecUpdated {
                                                    settings: st.settings,
                                                    system_aec_active: st.system_aec_active(),
                                                    post_open_verified: st.post_open_verified,
                                                });
                                            }
                                        }
                                        0
                                    })
                                    .register();
                                meta_reg.borrow_mut().push((meta, listener));
                            }
                        }
                    }
                }
                pw::types::ObjectType::Node => {
                    let node_name = props.get("node.name").unwrap_or("");
                    if node_name == "echo_cancel_source"
                        || node_name == "echo_cancel_fallback_source"
                    {
                        let disabled = props.get("filter.smart.disabled") == Some("true");
                        if !disabled {
                            let mut st = aec_reg.borrow_mut();
                            st.active_echo_cancel_node = true;
                            st.post_open_verified = true;
                            let _ = tx_reg.try_send(PwEvent::AecUpdated {
                                settings: st.settings,
                                system_aec_active: st.system_aec_active(),
                                post_open_verified: true,
                            });
                        }
                        return;
                    }
                    if is_internal_filter_node(node_name) {
                        return;
                    }
                    // Valve microphone-tracker.lua predicate: Stream/Input/Audio && node.virtual != "true"
                    if props.get("media.class") != Some("Stream/Input/Audio") {
                        return;
                    }
                    if props
                        .get("node.virtual")
                        .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1")
                    {
                        return;
                    }
                    let pid = props
                        .get("application.process.id")
                        .and_then(|s| s.parse::<u32>().ok());
                    if pid == Some(our_pid) {
                        return;
                    }
                    let app_name = props.get("application.name").unwrap_or("").to_string();
                    if app_name == "vr-lobby" {
                        return;
                    }
                    let binary = props
                        .get("application.process.binary")
                        .unwrap_or("")
                        .to_string();
                    let steam_app_id = pid.and_then(read_steam_app_id_for_pid);
                    log::info!(
                        "External mic stream detected: node={} name={node_name} app={app_name} bin={binary} pid={pid:?} steam_app_id={steam_app_id:?}",
                        global.id
                    );
                    nodes_reg.borrow_mut().insert(global.id);
                    let state = tracker_reg.borrow_mut().add_or_update(ActiveMicStream {
                        node_id: global.id,
                        pid,
                        app_name,
                        binary,
                        steam_app_id,
                    });
                    let mut last = last_ho_reg.borrow_mut();
                    if *last != state {
                        *last = state.clone();
                        let _ = tx_reg.try_send(PwEvent::HandoffChanged(state));
                    }
                }
                _ => {}
            }
        })
        .global_remove(move |id| {
            if nodes_rm.borrow_mut().remove(&id) {
                let state = tracker_rm.borrow_mut().remove(id);
                let mut last = last_ho_rm.borrow_mut();
                if *last != state {
                    *last = state.clone();
                    let _ = tx_rm.try_send(PwEvent::HandoffChanged(state));
                }
            }
        })
        .register();

    let _capture: Option<(pw::stream::StreamBox, StreamListener<Vec<f32>>)> = if capture_enabled {
        let stream = pw::stream::StreamBox::new(
            &core,
            "vr-lobby-mic",
            properties! {
                *pw::keys::MEDIA_TYPE => "Audio",
                *pw::keys::MEDIA_CATEGORY => "Capture",
                *pw::keys::MEDIA_ROLE => "Communication",
                *pw::keys::APP_NAME => "vr-lobby",
                *pw::keys::NODE_NAME => "vr-lobby-mic",
            },
        )?;

        let tx_audio = tx.clone();
        let listener = stream
            .add_local_listener_with_user_data(Vec::<f32>::with_capacity(OPUS_FRAME_SAMPLES * 2))
            .process(move |stream, acc| {
                while let Some(mut buf) = stream.dequeue_buffer() {
                    let datas = buf.datas_mut();
                    if datas.is_empty() {
                        continue;
                    }
                    let d = &mut datas[0];
                    let chunk = d.chunk();
                    let offset = chunk.offset() as usize;
                    let size = chunk.size() as usize;
                    if size == 0 {
                        continue;
                    }
                    if let Some(slice) = d.data() {
                        let end = (offset + size).min(slice.len());
                        if end > offset {
                            let bytes = &slice[offset..end];
                            for f in bytes.as_chunks::<4>().0 {
                                acc.push(f32::from_le_bytes(*f));
                            }
                        }
                    }
                    while acc.len() >= OPUS_FRAME_SAMPLES {
                        let frame: Vec<f32> = acc.drain(..OPUS_FRAME_SAMPLES).collect();
                        let _ = tx_audio.try_send(PwEvent::MicFrame(frame));
                    }
                }
            })
            .register()?;

        let mut info = AudioInfoRaw::new();
        info.set_format(AudioFormat::F32LE);
        info.set_rate(OPUS_SAMPLE_RATE);
        info.set_channels(1);
        let obj = pw::spa::pod::Object {
            type_: pw::spa::utils::SpaTypes::ObjectParamFormat.as_raw(),
            id: pw::spa::param::ParamType::EnumFormat.as_raw(),
            properties: vec![
                pw::spa::pod::Property::new(
                    pw::spa::param::format::FormatProperties::MediaType.as_raw(),
                    pw::spa::pod::Value::Id(pw::spa::utils::Id(MediaType::Audio.as_raw())),
                ),
                pw::spa::pod::Property::new(
                    pw::spa::param::format::FormatProperties::MediaSubtype.as_raw(),
                    pw::spa::pod::Value::Id(pw::spa::utils::Id(MediaSubtype::Raw.as_raw())),
                ),
                pw::spa::pod::Property::new(
                    pw::spa::param::format::FormatProperties::AudioFormat.as_raw(),
                    pw::spa::pod::Value::Id(pw::spa::utils::Id(AudioFormat::F32LE.as_raw())),
                ),
                pw::spa::pod::Property::new(
                    pw::spa::param::format::FormatProperties::AudioRate.as_raw(),
                    pw::spa::pod::Value::Int(OPUS_SAMPLE_RATE as i32),
                ),
                pw::spa::pod::Property::new(
                    pw::spa::param::format::FormatProperties::AudioChannels.as_raw(),
                    pw::spa::pod::Value::Int(1),
                ),
            ],
        };
        let bytes = pw::spa::pod::serialize::PodSerializer::serialize(
            std::io::Cursor::new(Vec::new()),
            &pw::spa::pod::Value::Object(obj),
        )?
        .0
        .into_inner();
        let pod = Pod::from_bytes(&bytes).expect("valid SPA format pod");
        stream.connect(
            pw::spa::utils::Direction::Input,
            None,
            StreamFlags::AUTOCONNECT | StreamFlags::MAP_BUFFERS | StreamFlags::RT_PROCESS,
            &mut [pod],
        )?;
        Some((stream, listener))
    } else {
        None
    };

    let _ = tx.try_send(PwEvent::Status("PipeWire connected".into()));
    mainloop.run();
    Ok(())
}
