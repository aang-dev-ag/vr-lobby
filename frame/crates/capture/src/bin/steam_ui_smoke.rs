//! M0.5 smoke test comparing Steam Frame Steam UI capture paths:
//!   Path A: OpenVR `IVROverlayView_003::AcquireOverlayView`
//!   Path B: X11 `XComposite` + `DRI3 v1.2` DMA-BUF (UBWC)
//! Both paths convert into NV12 via Vulkan compute and encode H.264 through
//! Qualcomm `iris` (`/dev/video-enc0`). Never touches `/dev/video99`.

use std::fs::{self, File};
use std::io::Write;
use std::os::fd::AsRawFd;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use ash::vk;
use clap::{Parser, ValueEnum};
use vr_lobby_capture::encoder::{self, H264Profile, Packet};
use vr_lobby_capture::gpu::Gpu;
use vr_lobby_capture::openvr::{OpenVr, OverlayView};
use vr_lobby_capture::x11_dri3::X11Dri3;

#[derive(Copy, Clone, Debug, ValueEnum)]
enum Mode {
    Both,
    Overlay,
    Dri3,
}

#[derive(Copy, Clone, Debug, ValueEnum)]
enum ProfileArg {
    Baseline,
    High,
}

impl From<ProfileArg> for H264Profile {
    fn from(p: ProfileArg) -> Self {
        match p {
            ProfileArg::Baseline => H264Profile::ConstrainedBaseline,
            ProfileArg::High => H264Profile::High,
        }
    }
}

#[derive(Parser, Debug)]
struct Args {
    #[arg(long, value_enum, default_value_t = Mode::Both)]
    mode: Mode,
    #[arg(long, default_value = "valve.steam.gamepadui.main")]
    overlay_key: String,
    #[arg(long, default_value_t = 60)]
    frames: u32,
    #[arg(long, default_value_t = 30)]
    fps: u32,
    #[arg(long, default_value_t = 1920)]
    width: u32,
    #[arg(long, default_value_t = 1080)]
    height: u32,
    #[arg(long, default_value_t = 6_000_000)]
    bitrate: u32,
    #[arg(long, value_enum, default_value_t = ProfileArg::Baseline)]
    profile: ProfileArg,
    #[arg(long, default_value = "/tmp/vr-lobby-m05")]
    out_dir: PathBuf,
    #[arg(long)]
    sample_luma: bool,
}

#[derive(Default)]
struct RunStats {
    captured_frames: u32,
    encoded_packets: u32,
    keyframes: u32,
    idrs_with_sps_pps: u32,
    idrs_seen: u32,
    bytes_total: u64,
    gpu_ms: Vec<f64>,
    force_idr_ok: bool,
    frame0_luma: Option<vr_lobby_capture::gpu::LumaStats>,
}

fn record_packet(out: &mut File, stats: &mut RunStats, pkt: Packet) -> Result<()> {
    out.write_all(pkt.data)?;
    stats.encoded_packets += 1;
    stats.bytes_total += pkt.data.len() as u64;
    let nals = encoder::parse_nal_types(pkt.data);
    let has_idr = nals.contains(&5);
    let has_sps = nals.contains(&7);
    let has_pps = nals.contains(&8);
    if pkt.key || has_idr {
        stats.keyframes += 1;
    }
    if has_idr {
        stats.idrs_seen += 1;
        if has_sps && has_pps {
            stats.idrs_with_sps_pps += 1;
        }
        log::info!(
            "  IDR pkt #{} pts_us={} bytes={} nals={nals:?} sps={has_sps} pps={has_pps}",
            stats.encoded_packets,
            pkt.pts_us,
            pkt.data.len()
        );
    }
    Ok(())
}

fn percentile_ms(samples: &mut [f64], p: f64) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    samples.sort_by(|a, b| a.total_cmp(b));
    let idx = ((samples.len() - 1) as f64 * p).round() as usize;
    samples[idx.min(samples.len() - 1)]
}

fn print_summary(path_name: &str, out_path: &std::path::Path, enc: &encoder::Encoder, mut stats: RunStats, wall: Duration) {
    let avg_ms = if stats.gpu_ms.is_empty() {
        0.0
    } else {
        stats.gpu_ms.iter().sum::<f64>() / stats.gpu_ms.len() as f64
    };
    let p95_ms = percentile_ms(&mut stats.gpu_ms, 0.95);
    let achieved_fps = if wall.as_secs_f64() > 0.0 {
        stats.captured_frames as f64 / wall.as_secs_f64()
    } else {
        0.0
    };
    let luma_json = match stats.frame0_luma {
        Some(l) => format!(
            "{{\"samples\":{},\"nonzero_pct\":{:.2},\"min\":{},\"max\":{},\"mean\":{:.2}}}",
            l.samples, l.nonzero_pct, l.min, l.max, l.mean
        ),
        None => "null".into(),
    };
    println!(
        "SUMMARY {path_name}: {{\"file\":{:?},\"captured_frames\":{},\"encoded_packets\":{},\"keyframes\":{},\"idrs_seen\":{},\"idrs_with_sps_pps\":{},\"force_idr_ok\":{},\"cbr_accepted\":{},\"prepend_spspps_accepted\":{},\"profile_accepted\":{},\"gpu_ms_avg\":{:.3},\"gpu_ms_p95\":{:.3},\"bytes_total\":{},\"wall_s\":{:.3},\"achieved_fps\":{:.2},\"frame0_luma\":{luma_json}}}",
        out_path.display().to_string(),
        stats.captured_frames,
        stats.encoded_packets,
        stats.keyframes,
        stats.idrs_seen,
        stats.idrs_with_sps_pps,
        stats.force_idr_ok,
        enc.controls.cbr_accepted,
        enc.controls.prepend_spspps_accepted,
        enc.controls.profile_accepted,
        avg_ms,
        p95_ms,
        stats.bytes_total,
        wall.as_secs_f64(),
        achieved_fps,
    );
}

fn run_overlay_path(vr: &OpenVr, args: &Args) -> Result<()> {
    let enc_dev = encoder::find_device()?;
    let cfg = encoder::Config {
        width: args.width,
        height: args.height,
        fps: args.fps,
        bitrate: args.bitrate,
        profile: args.profile.into(),
    };
    let mut enc = encoder::Encoder::open(&enc_dev, cfg, 4)?;
    let exts = vr.vulkan_extensions()?;
    let mut gpu = Gpu::new(enc.layout(), 4, Some(&exts))?;
    let mut ov = OverlayView::new(vr, &args.overlay_key, &gpu.native_handles())?;
    println!(
        "PATH_A overlay key={:?} handle={:#x} visible={} permitted={}",
        args.overlay_key,
        ov.overlay_handle(),
        ov.is_visible(),
        ov.is_viewing_permitted()
    );

    let mut first = None;
    for attempt in 1..=10 {
        match ov.acquire() {
            Ok(Some(f)) => {
                println!(
                    "PATH_A AcquireOverlayView attempt {attempt}: GOT VkImage tex={}x{} crop={}x{} origin={:?} format={:?} bounds={:?} flip_y={} samples={}",
                    f.tex_width, f.tex_height, f.width, f.height, f.origin, f.format, f.bounds, f.flip_y, f.sample_count
                );
                first = Some(f);
                break;
            }
            Ok(None) => {
                log::info!("PATH_A attempt {attempt}: AcquireOverlayView returned null/empty texture");
                ov.release();
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                println!("PATH_A AcquireOverlayView attempt {attempt}: ERROR {e:#}");
                return Err(e);
            }
        }
    }
    let Some(first_frame) = first else {
        anyhow::bail!("AcquireOverlayView returned null/empty texture on all 10 attempts");
    };

    let out_path = args.out_dir.join("overlay_view.h264");
    let mut out = File::create(&out_path).with_context(|| format!("creating {}", out_path.display()))?;
    let mut stats = RunStats::default();
    let frame_period = Duration::from_secs_f64(1.0 / args.fps as f64);
    let start = Instant::now();
    let force_at = args.frames / 2;

    let mut pending = Some(first_frame);
    for idx in 0..args.frames {
        let target_time = start + frame_period * idx;
        let frame = match pending.take() {
            Some(f) => f,
            None => match ov.acquire()? {
                Some(f) => f,
                None => {
                    ov.release();
                    log::warn!("PATH_A frame {idx}: null frame, skipping");
                    continue;
                }
            },
        };
        let slot = loop {
            let _ = enc.poll_packets(|p| {
                let _ = record_packet(&mut out, &mut stats, p);
            });
            if let Some(s) = enc.free_slot()? {
                break s;
            }
            std::thread::sleep(Duration::from_millis(2));
        };
        let dt = gpu.convert_overlay_image(
            frame.image,
            frame.format,
            frame.origin,
            frame.width,
            frame.height,
            frame.flip_y,
            slot,
        )?;
        ov.release();
        stats.gpu_ms.push(dt.as_secs_f64() * 1000.0);
        if idx == 0 && args.sample_luma {
            stats.frame0_luma = Some(gpu.sample_nv12_target_stats(slot)?);
        }
        if idx == force_at {
            stats.force_idr_ok = enc.force_keyframe();
        }
        let pts_us = idx as u64 * 1_000_000 / args.fps as u64;
        enc.queue_frame(slot, gpu.targets()[slot].fd.as_raw_fd(), pts_us)?;
        stats.captured_frames += 1;
        let _ = enc.poll_packets(|p| {
            let _ = record_packet(&mut out, &mut stats, p);
        });
        let now = Instant::now();
        if target_time > now {
            std::thread::sleep(target_time - now);
        }
    }
    let wall = start.elapsed();
    let mut err: Option<anyhow::Error> = None;
    enc.finish(|p| {
        if err.is_none() {
            if let Err(e) = record_packet(&mut out, &mut stats, p) {
                err = Some(e);
            }
        }
    })?;
    if let Some(e) = err {
        return Err(e);
    }
    out.flush()?;
    print_summary("overlay", &out_path, &enc, stats, wall);
    Ok(())
}

fn run_dri3_path(overlay_handle: Option<u64>, args: &Args) -> Result<()> {
    let x11 = X11Dri3::connect(":0")?;
    let win = x11.find_steam_ui_window(overlay_handle)?;
    let first_dmabuf = x11.grab_dmabuf(win)?;
    let enc_dev = encoder::find_device()?;
    let cfg = encoder::Config {
        width: args.width,
        height: args.height,
        fps: args.fps,
        bitrate: args.bitrate,
        profile: args.profile.into(),
    };
    let mut enc = encoder::Encoder::open(&enc_dev, cfg, 4)?;
    let mut gpu = Gpu::new(enc.layout(), 4, None)?;

    let mod_props = gpu.query_drm_modifier_props(vk::Format::B8G8R8A8_UNORM, first_dmabuf.modifier);
    let strides: Vec<u32> = first_dmabuf.planes.iter().map(|p| p.stride).collect();
    let offsets: Vec<u32> = first_dmabuf.planes.iter().map(|p| p.offset).collect();
    println!(
        "PATH_B DRI3 win={win:#x} {}x{} depth={} bpp={} modifier={:#x} nfd={} strides={strides:?} offsets={offsets:?} vk_mod_props={mod_props:?}",
        first_dmabuf.width, first_dmabuf.height, first_dmabuf.depth, first_dmabuf.bpp, first_dmabuf.modifier, first_dmabuf.planes.len()
    );

    let out_path = args.out_dir.join("dri3_ubwc.h264");
    let mut out = File::create(&out_path).with_context(|| format!("creating {}", out_path.display()))?;
    let mut stats = RunStats::default();
    let frame_period = Duration::from_secs_f64(1.0 / args.fps as f64);
    let start = Instant::now();
    let force_at = args.frames / 2;

    let mut pending = Some(first_dmabuf);
    for idx in 0..args.frames {
        let target_time = start + frame_period * idx;
        let dmabuf = match pending.take() {
            Some(d) => d,
            None => x11.grab_dmabuf(win)?,
        };
        let slot = loop {
            let _ = enc.poll_packets(|p| {
                let _ = record_packet(&mut out, &mut stats, p);
            });
            if let Some(s) = enc.free_slot()? {
                break s;
            }
            std::thread::sleep(Duration::from_millis(2));
        };
        let dt = gpu.convert_dri3_dmabuf(dmabuf, slot)?;
        stats.gpu_ms.push(dt.as_secs_f64() * 1000.0);
        if idx == 0 && args.sample_luma {
            stats.frame0_luma = Some(gpu.sample_nv12_target_stats(slot)?);
        }
        if idx == force_at {
            stats.force_idr_ok = enc.force_keyframe();
        }
        let pts_us = idx as u64 * 1_000_000 / args.fps as u64;
        enc.queue_frame(slot, gpu.targets()[slot].fd.as_raw_fd(), pts_us)?;
        stats.captured_frames += 1;
        let _ = enc.poll_packets(|p| {
            let _ = record_packet(&mut out, &mut stats, p);
        });
        let now = Instant::now();
        if target_time > now {
            std::thread::sleep(target_time - now);
        }
    }
    let wall = start.elapsed();
    let mut err: Option<anyhow::Error> = None;
    enc.finish(|p| {
        if err.is_none() {
            if let Err(e) = record_packet(&mut out, &mut stats, p) {
                err = Some(e);
            }
        }
    })?;
    if let Some(e) = err {
        return Err(e);
    }
    out.flush()?;
    print_summary("dri3", &out_path, &enc, stats, wall);
    Ok(())
}

fn main() -> Result<()> {
    env_logger::init();
    let args = Args::parse();
    fs::create_dir_all(&args.out_dir)?;

    let vr = OpenVr::connect_background()?;
    let overlay_handle = vr.find_overlay(&args.overlay_key).ok();
    if let Some(h) = overlay_handle {
        println!(
            "OPENVR key={:?} handle={h:#x} visible={:?} permitted={:?}",
            args.overlay_key,
            vr.is_overlay_visible(h).ok(),
            vr.is_viewing_permitted(h).ok()
        );
    } else {
        println!("OPENVR key={:?} not found", args.overlay_key);
    }

    let mut any_ok = false;
    if matches!(args.mode, Mode::Both | Mode::Overlay) {
        match run_overlay_path(&vr, &args) {
            Ok(()) => {
                println!("RESULT PATH_A (overlay): PASS");
                any_ok = true;
            }
            Err(e) => println!("RESULT PATH_A (overlay): FAIL — {e:#}"),
        }
    } else {
        println!("RESULT PATH_A (overlay): SKIP");
    }

    if matches!(args.mode, Mode::Both | Mode::Dri3) {
        match run_dri3_path(overlay_handle, &args) {
            Ok(()) => {
                println!("RESULT PATH_B (dri3): PASS");
                any_ok = true;
            }
            Err(e) => println!("RESULT PATH_B (dri3): FAIL — {e:#}"),
        }
    } else {
        println!("RESULT PATH_B (dri3): SKIP");
    }

    if !any_ok {
        anyhow::bail!("no capture path succeeded");
    }
    Ok(())
}
