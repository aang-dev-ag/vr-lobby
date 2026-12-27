//! Reusable Steam UI capture + Vulkan NV12 + Qualcomm `iris` H.264 streaming worker.
//!
//! Strictly captures the `valve.steam.gamepadui.main` XWayland window via `XComposite` +
//! `DRI3 v1.2` DMA-BUF (never `/dev/video99` and never CPU `XGetImage`).

use std::os::fd::AsRawFd;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};

use crate::encoder::{self, Config as EncoderConfig, Encoder, H264Profile};
use crate::gpu::Gpu;
use crate::x11_dri3::X11Dri3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StreamLimits {
    pub max_pixels: u32,
    pub max_fps: u32,
}

impl Default for StreamLimits {
    fn default() -> Self {
        Self {
            max_pixels: 1920 * 1080,
            max_fps: 30,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EncodedProfile {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate: u32,
}

/// Computes target encoder dimensions, fps, and CBR bitrate matching
/// `web/src/screen/shareQuality.ts::encodingFor`.
pub fn encoding_for_limits(src_w: u32, src_h: u32, limits: StreamLimits) -> EncodedProfile {
    let base_w = src_w.clamp(1, 1920) as f64;
    let base_h = src_h.clamp(1, 1080) as f64;
    let max_pixels = limits.max_pixels.max(320 * 180) as f64;

    let src_pixels = base_w * base_h;
    let scale = if src_pixels > max_pixels {
        (max_pixels / src_pixels).sqrt()
    } else {
        1.0
    };
    let width = ((base_w * scale).round() as u32 & !1).clamp(320, 1920);
    let height = ((base_h * scale).round() as u32 & !1).clamp(180, 1080);

    let fps = limits.max_fps.clamp(5, 30);
    let share = (limits.max_pixels.max(1) as f64 / (1920.0 * 1080.0)).sqrt();
    let bitrate = (6_000_000.0 * share).round().clamp(1_000_000.0, 8_000_000.0) as u32;

    EncodedProfile {
        width,
        height,
        fps,
        bitrate,
    }
}

#[derive(Clone, Debug)]
pub struct EncodedAccessUnit {
    pub pts_us: u64,
    pub keyframe: bool,
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

#[derive(Clone, Debug)]
pub enum SteamUiEvent {
    Started {
        width: u32,
        height: u32,
        label: String,
    },
    AccessUnit(EncodedAccessUnit),
    Status(String),
    Error(String),
    Stopped,
}

#[derive(Clone, Debug)]
pub struct SteamUiStreamerConfig {
    pub display: String,
    pub target_overlay: String,
    pub initial_limits: StreamLimits,
}

impl Default for SteamUiStreamerConfig {
    fn default() -> Self {
        Self {
            display: ":0".into(),
            target_overlay: "valve.steam.gamepadui.main".into(),
            initial_limits: StreamLimits::default(),
        }
    }
}

enum StreamCmd {
    ForceKeyframe,
    UpdateLimits(StreamLimits),
    Stop,
}

pub struct SteamUiStreamerHandle {
    cmd_tx: SyncSender<StreamCmd>,
    ev_rx: Receiver<SteamUiEvent>,
    thread: Option<JoinHandle<()>>,
}

impl SteamUiStreamerHandle {
    pub fn start(cfg: SteamUiStreamerConfig) -> Self {
        let (cmd_tx, cmd_rx) = mpsc::sync_channel::<StreamCmd>(32);
        let (ev_tx, ev_rx) = mpsc::sync_channel::<SteamUiEvent>(64);
        let thread = thread::Builder::new()
            .name("vr-lobby-steam-capture".into())
            .spawn(move || run_worker(cfg, cmd_rx, ev_tx))
            .expect("spawning Steam UI capture worker");
        Self {
            cmd_tx,
            ev_rx,
            thread: Some(thread),
        }
    }

    pub fn force_keyframe(&self) {
        let _ = self.cmd_tx.try_send(StreamCmd::ForceKeyframe);
    }

    pub fn update_limits(&self, limits: StreamLimits) {
        let _ = self.cmd_tx.try_send(StreamCmd::UpdateLimits(limits));
    }

    pub fn try_recv_event(&self) -> Option<SteamUiEvent> {
        self.ev_rx.try_recv().ok()
    }

    pub fn stop(mut self) {
        let _ = self.cmd_tx.try_send(StreamCmd::Stop);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for SteamUiStreamerHandle {
    fn drop(&mut self) {
        let _ = self.cmd_tx.try_send(StreamCmd::Stop);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

struct ActivePipeline {
    x11: X11Dri3,
    win: u32,
    win_w: u32,
    win_h: u32,
    profile: EncodedProfile,
    enc: Encoder,
    gpu: Gpu,
}

fn open_pipeline(cfg: &SteamUiStreamerConfig, limits: StreamLimits) -> Result<ActivePipeline> {
    let x11 = X11Dri3::connect(&cfg.display)
        .with_context(|| format!("connecting to X11 display {}", cfg.display))?;
    // Do NOT call OpenVr::connect_background() inside vr-lobby-xr: tearing down a
    // temporary OpenVR instance breaks the active OpenXR session in vrclient.so.
    let win = x11
        .find_steam_ui_window(None)
        .context("locating Steam UI X11 window")?;
    let first = x11
        .grab_dmabuf(win)
        .with_context(|| format!("grabbing initial DRI3 DMA-BUF for window {win:#x}"))?;
    let win_w = first.width;
    let win_h = first.height;
    let profile = encoding_for_limits(win_w, win_h, limits);
    let enc_dev = encoder::find_device()?;
    let enc = Encoder::open(
        &enc_dev,
        EncoderConfig {
            width: profile.width,
            height: profile.height,
            fps: profile.fps,
            bitrate: profile.bitrate,
            profile: H264Profile::ConstrainedBaseline,
        },
        4,
    )?;
    let gpu = Gpu::new(enc.layout(), 4, None)?;
    drop(first);
    Ok(ActivePipeline {
        x11,
        win,
        win_w,
        win_h,
        profile,
        enc,
        gpu,
    })
}

fn run_worker(
    cfg: SteamUiStreamerConfig,
    cmd_rx: Receiver<StreamCmd>,
    ev_tx: SyncSender<SteamUiEvent>,
) {
    let mut limits = cfg.initial_limits;
    let mut pipeline: Option<ActivePipeline> = None;
    let mut start_instant = Instant::now();
    let mut next_frame_at = Instant::now();
    let mut force_next_kf = false;
    let mut last_retry = Instant::now() - Duration::from_secs(10);

    loop {
        let mut should_stop = false;
        while let Ok(cmd) = cmd_rx.try_recv() {
            match cmd {
                StreamCmd::Stop => {
                    should_stop = true;
                    break;
                }
                StreamCmd::ForceKeyframe => {
                    if let Some(ref p) = pipeline {
                        let _ = p.enc.force_keyframe();
                    } else {
                        force_next_kf = true;
                    }
                }
                StreamCmd::UpdateLimits(new_limits) => {
                    limits = new_limits;
                    if let Some(ref mut p) = pipeline {
                        let new_profile = encoding_for_limits(p.win_w, p.win_h, limits);
                        if new_profile.width != p.profile.width
                            || new_profile.height != p.profile.height
                        {
                            log::info!(
                                "Steam UI share resizing {}x{} -> {}x{} ({} fps, {} bps)",
                                p.profile.width,
                                p.profile.height,
                                new_profile.width,
                                new_profile.height,
                                new_profile.fps,
                                new_profile.bitrate
                            );
                            let _ = p.enc.finish(|_| {});
                            pipeline = None;
                            last_retry = Instant::now() - Duration::from_secs(10);
                        } else {
                            if new_profile.bitrate != p.profile.bitrate {
                                if let Err(e) = p.enc.set_bitrate(new_profile.bitrate) {
                                    log::warn!("failed updating encoder bitrate: {e}");
                                }
                            }
                            p.profile = new_profile;
                        }
                    }
                }
            }
        }
        if should_stop {
            break;
        }

        if pipeline.is_none() {
            if last_retry.elapsed() < Duration::from_millis(500) {
                thread::sleep(Duration::from_millis(50));
                continue;
            }
            last_retry = Instant::now();
            match open_pipeline(&cfg, limits) {
                Ok(p) => {
                    let w = p.profile.width;
                    let h = p.profile.height;
                    log::info!(
                        "Steam UI capture started: win={:#x} src={}x{} out={}x{} @ {} fps ({} bps)",
                        p.win,
                        p.win_w,
                        p.win_h,
                        w,
                        h,
                        p.profile.fps,
                        p.profile.bitrate
                    );
                    let _ = ev_tx.try_send(SteamUiEvent::Started {
                        width: w,
                        height: h,
                        label: "Steam UI".into(),
                    });
                    if force_next_kf {
                        let _ = p.enc.force_keyframe();
                        force_next_kf = false;
                    }
                    start_instant = Instant::now();
                    next_frame_at = start_instant;
                    pipeline = Some(p);
                }
                Err(e) => {
                    let msg = format!("Steam UI capture waiting: {e:#}");
                    log::warn!("{msg}");
                    let _ = ev_tx.try_send(SteamUiEvent::Status(msg));
                    continue;
                }
            }
        }

        let p = pipeline.as_mut().unwrap();
        let now = Instant::now();
        if now < next_frame_at {
            let sleep_for = (next_frame_at - now).min(Duration::from_millis(16));
            thread::sleep(sleep_for);
            continue;
        }
        let interval = Duration::from_micros(1_000_000 / p.profile.fps.max(1) as u64);
        next_frame_at = (next_frame_at + interval).max(now);

        let drain_packets = |enc: &mut Encoder, w: u32, h: u32| {
            enc.poll_packets(|pkt| {
                let _ = ev_tx.try_send(SteamUiEvent::AccessUnit(EncodedAccessUnit {
                    pts_us: pkt.pts_us,
                    keyframe: pkt.key,
                    width: w,
                    height: h,
                    data: pkt.data.to_vec(),
                }));
            })
        };

        let (out_w, out_h) = (p.enc.width(), p.enc.height());
        let _ = drain_packets(&mut p.enc, out_w, out_h);

        let slot = match p.enc.free_slot() {
            Ok(Some(s)) => s,
            Ok(None) => {
                thread::sleep(Duration::from_millis(2));
                continue;
            }
            Err(e) => {
                let msg = format!("encoder free_slot failed: {e:#}");
                log::warn!("{msg}");
                let _ = ev_tx.try_send(SteamUiEvent::Error(msg));
                let _ = p.enc.finish(|_| {});
                pipeline = None;
                continue;
            }
        };

        let dmabuf = match p.x11.grab_dmabuf(p.win) {
            Ok(d) => d,
            Err(e) => {
                let msg = format!("DRI3 grab_dmabuf failed (will rediscover): {e:#}");
                log::warn!("{msg}");
                let _ = ev_tx.try_send(SteamUiEvent::Error(msg));
                let _ = p.enc.finish(|_| {});
                pipeline = None;
                continue;
            }
        };

        if dmabuf.width != p.win_w || dmabuf.height != p.win_h {
            log::info!(
                "Steam UI window resized {}x{} -> {}x{}; restarting pipeline",
                p.win_w,
                p.win_h,
                dmabuf.width,
                dmabuf.height
            );
            drop(dmabuf);
            let _ = p.enc.finish(|_| {});
            pipeline = None;
            last_retry = Instant::now() - Duration::from_secs(10);
            continue;
        }

        if let Err(e) = p.gpu.convert_dri3_dmabuf(dmabuf, slot) {
            let msg = format!("Vulkan NV12 conversion failed: {e:#}");
            log::warn!("{msg}");
            let _ = ev_tx.try_send(SteamUiEvent::Error(msg));
            let _ = p.enc.finish(|_| {});
            pipeline = None;
            continue;
        }

        let pts_us = start_instant.elapsed().as_micros() as u64;
        if let Err(e) = p
            .enc
            .queue_frame(slot, p.gpu.targets()[slot].fd.as_raw_fd(), pts_us)
        {
            let msg = format!("encoder queue_frame failed: {e:#}");
            log::warn!("{msg}");
            let _ = ev_tx.try_send(SteamUiEvent::Error(msg));
            let _ = p.enc.finish(|_| {});
            pipeline = None;
            continue;
        }

        let _ = drain_packets(&mut p.enc, out_w, out_h);
    }

    if let Some(mut p) = pipeline.take() {
        let (out_w, out_h) = (p.enc.width(), p.enc.height());
        let _ = p.enc.finish(|pkt| {
            let _ = ev_tx.try_send(SteamUiEvent::AccessUnit(EncodedAccessUnit {
                pts_us: pkt.pts_us,
                keyframe: pkt.key,
                width: out_w,
                height: out_h,
                data: pkt.data.to_vec(),
            }));
        });
    }
    let _ = ev_tx.try_send(SteamUiEvent::Stopped);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encoding_for_limits_matches_web_share_tiers() {
        // Tier 0: 1920x1080 @ 30 -> 6 Mbps
        let t0 = encoding_for_limits(
            1920,
            1080,
            StreamLimits {
                max_pixels: 1920 * 1080,
                max_fps: 30,
            },
        );
        assert_eq!((t0.width, t0.height, t0.fps, t0.bitrate), (1920, 1080, 30, 6_000_000));

        // Tier 1: 1280x720 @ 30 -> 4 Mbps
        let t1 = encoding_for_limits(
            1920,
            1080,
            StreamLimits {
                max_pixels: 1280 * 720,
                max_fps: 30,
            },
        );
        assert_eq!((t1.width, t1.height, t1.fps, t1.bitrate), (1280, 720, 30, 4_000_000));

        // Tier 2: 1280x720 @ 15 -> 4 Mbps
        let t2 = encoding_for_limits(
            1920,
            1080,
            StreamLimits {
                max_pixels: 1280 * 720,
                max_fps: 15,
            },
        );
        assert_eq!((t2.width, t2.height, t2.fps, t2.bitrate), (1280, 720, 15, 4_000_000));

        // Tier 3: 960x540 @ 15 -> 3 Mbps
        let t3 = encoding_for_limits(
            1920,
            1080,
            StreamLimits {
                max_pixels: 960 * 540,
                max_fps: 15,
            },
        );
        assert_eq!((t3.width, t3.height, t3.fps, t3.bitrate), (960, 540, 15, 3_000_000));
    }

    #[test]
    fn encoding_for_limits_aligns_odd_dimensions() {
        let p = encoding_for_limits(1283, 723, StreamLimits::default());
        assert_eq!(p.width % 2, 0);
        assert_eq!(p.height % 2, 0);
        assert!(p.width <= 1283);
        assert!(p.height <= 723);
    }
}
