//! M2 smoke test for direct Qualcomm `iris` V4L2 hardware H.264 decoding (`/dev/video-dec0`)
//! and zero-copy DMA-BUF import into Turnip Vulkan.

use std::fs;
use std::os::fd::AsRawFd;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use ash::vk;
use clap::Parser;
use vr_lobby_capture::decoder::{split_annex_b_access_units, Decoder};

#[derive(Parser, Debug)]
struct Args {
    #[arg(long, default_value = "/tmp/dri3_ubwc.h264")]
    input: PathBuf,
}

fn verify_vk_dmabuf_import(dmabuf_fd: i32, size: u64) -> Result<String> {
    let entry = unsafe { ash::Entry::load() }.context("loading libvulkan.so.1")?;
    let app = vk::ApplicationInfo::default()
        .application_name(c"iris-decode-smoke")
        .api_version(vk::API_VERSION_1_2);
    let inst = unsafe { entry.create_instance(&vk::InstanceCreateInfo::default().application_info(&app), None) }
        .context("creating Vulkan instance")?;
    let pdev = unsafe { inst.enumerate_physical_devices() }?
        .into_iter()
        .next()
        .context("no Vulkan physical device")?;
    let props = unsafe { inst.get_physical_device_properties(pdev) };
    let gpu_name = unsafe { std::ffi::CStr::from_ptr(props.device_name.as_ptr()) }
        .to_string_lossy()
        .into_owned();
    let qf = unsafe { inst.get_physical_device_queue_family_properties(pdev) }
        .iter()
        .position(|q| q.queue_flags.contains(vk::QueueFlags::COMPUTE))
        .context("no compute queue")? as u32;
    let exts = [
        ash::khr::external_memory_fd::NAME.as_ptr(),
        ash::ext::external_memory_dma_buf::NAME.as_ptr(),
    ];
    let prio = [1.0f32];
    let qinfo = [vk::DeviceQueueCreateInfo::default()
        .queue_family_index(qf)
        .queue_priorities(&prio)];
    let dev = unsafe {
        inst.create_device(
            pdev,
            &vk::DeviceCreateInfo::default()
                .queue_create_infos(&qinfo)
                .enabled_extension_names(&exts),
            None,
        )
    }
    .context("creating Vulkan device with DMA-BUF extensions")?;

    let dup_fd = unsafe { libc::fcntl(dmabuf_fd, libc::F_DUPFD_CLOEXEC, 0) };
    if dup_fd < 0 {
        bail!("dup dmabuf fd failed");
    }
    let ext_mem_fd = ash::khr::external_memory_fd::Device::new(&inst, &dev);
    let mut fd_props = vk::MemoryFdPropertiesKHR::default();
    unsafe {
        ext_mem_fd.get_memory_fd_properties(
            vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT,
            dup_fd,
            &mut fd_props,
        )
    }
    .context("vkGetMemoryFdPropertiesKHR(DMA_BUF_EXT)")?;

    let mem_props = unsafe { inst.get_physical_device_memory_properties(pdev) };
    let mem_type = (0..mem_props.memory_type_count)
        .find(|i| (fd_props.memory_type_bits & (1 << i)) != 0)
        .context("no compatible Vulkan memory type for decoded DMA-BUF")?;

    let mut import_fd = vk::ImportMemoryFdInfoKHR::default()
        .handle_type(vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT)
        .fd(dup_fd);
    let mut ext_buf = vk::ExternalMemoryBufferCreateInfo::default()
        .handle_types(vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT);
    let buffer = unsafe {
        dev.create_buffer(
            &vk::BufferCreateInfo::default()
                .size(size)
                .usage(vk::BufferUsageFlags::STORAGE_BUFFER | vk::BufferUsageFlags::TRANSFER_SRC)
                .sharing_mode(vk::SharingMode::EXCLUSIVE)
                .push_next(&mut ext_buf),
            None,
        )
    }
    .context("create_buffer for DMA-BUF")?;
    let mem = unsafe {
        dev.allocate_memory(
            &vk::MemoryAllocateInfo::default()
                .allocation_size(size)
                .memory_type_index(mem_type)
                .push_next(&mut import_fd),
            None,
        )
    }
    .context("allocate_memory importing decoded DMA-BUF fd")?;
    unsafe {
        dev.bind_buffer_memory(buffer, mem, 0)?;
        dev.destroy_buffer(buffer, None);
        dev.free_memory(mem, None);
        dev.destroy_device(None);
        inst.destroy_instance(None);
    }
    Ok(gpu_name)
}

fn main() -> Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let args = Args::parse();
    let bytes = fs::read(&args.input)
        .with_context(|| format!("reading {}", args.input.display()))?;
    let aus = split_annex_b_access_units(&bytes);
    println!("Loaded {} bytes -> {} H.264 access units", bytes.len(), aus.len());
    if aus.is_empty() {
        bail!("no H.264 access units found in input");
    }

    let mut dec = Decoder::open_h264(None)?;
    let start = Instant::now();
    let mut pushed = 0usize;
    let mut eos_sent = false;
    let mut decoded = 0u32;
    let mut imported_gpu: Option<String> = None;
    let mut nonzero_checked = false;
    let mut geom_summary = String::new();

    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline && decoded < aus.len() as u32 {
        while pushed < aus.len() {
            let pts_us = pushed as u64 * 33_333;
            if dec.push_access_unit(&aus[pushed], pts_us)? {
                pushed += 1;
            } else {
                break;
            }
        }
        if pushed == aus.len() && !eos_sent {
            dec.send_eos()?;
            eos_sent = true;
        }
        while let Some(frame) = dec.poll_frame()? {
            decoded += 1;
            if imported_gpu.is_none() {
                geom_summary = format!(
                    "coded={}x{} crop={}x{} stride={} uv_off={} size={}",
                    frame.geom.coded_w,
                    frame.geom.coded_h,
                    frame.geom.crop_w,
                    frame.geom.crop_h,
                    frame.geom.y_stride,
                    frame.geom.uv_offset,
                    frame.geom.size
                );
                let gpu = verify_vk_dmabuf_import(frame.dmabuf_fd, frame.geom.size as u64)?;
                imported_gpu = Some(gpu);
            }
            if !nonzero_checked {
                let ptr = unsafe {
                    libc::mmap(
                        std::ptr::null_mut(),
                        frame.geom.size as usize,
                        libc::PROT_READ,
                        libc::MAP_SHARED,
                        frame.dmabuf_fd,
                        0,
                    )
                };
                if ptr != libc::MAP_FAILED {
                    let slice = unsafe { std::slice::from_raw_parts(ptr.cast::<u8>(), (frame.geom.y_stride * frame.geom.crop_h) as usize) };
                    let nz = slice.iter().step_by(64).filter(|&&b| b != 0).count();
                    let total = slice.iter().step_by(64).count().max(1);
                    println!("frame0 luma nonzero sample: {nz}/{total} ({:.1}%)", nz as f64 * 100.0 / total as f64);
                    unsafe { libc::munmap(ptr, frame.geom.size as usize) };
                    nonzero_checked = true;
                }
            }
            let _ = frame.dmabuf_fd.as_raw_fd();
            dec.release_frame(frame.slot)?;
        }
        std::thread::sleep(Duration::from_millis(2));
    }

    let elapsed = start.elapsed();
    let avg_ms = if decoded > 0 {
        elapsed.as_secs_f64() * 1000.0 / decoded as f64
    } else {
        0.0
    };
    println!(
        "PASS: decoded {decoded}/{} frames in {:.1} ms ({avg_ms:.2} ms/frame); {geom_summary}; vk_dmabuf_import={}",
        aus.len(),
        elapsed.as_secs_f64() * 1000.0,
        imported_gpu.as_deref().unwrap_or("none")
    );
    if decoded == 0 {
        bail!("decoder emitted 0 frames");
    }
    Ok(())
}
