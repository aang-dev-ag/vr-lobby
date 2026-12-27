//! M2/M3 smoke test for direct Qualcomm `iris` V4L2 hardware H.264 decoding (`/dev/video-dec0`)
//! and zero-copy DMA-BUF import into Turnip Vulkan. Supports `--instances N` to verify
//! concurrent hardware decode sessions.

use std::fs;
use std::mem::ManuallyDrop;
use std::os::fd::AsRawFd;
use std::path::PathBuf;
use std::sync::{Arc, Barrier, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use ash::vk;
use clap::Parser;
use vr_lobby_capture::decoder::{split_annex_b_access_units, Decoder};

#[derive(Parser, Debug)]
struct Args {
    #[arg(long, default_value = "/tmp/dri3_ubwc.h264")]
    input: PathBuf,
    #[arg(long, default_value_t = 1)]
    instances: usize,
}

/// Shared Vulkan device kept alive across all decoder instances.
/// `_entry` is wrapped in `ManuallyDrop` so `libvulkan.so.1` / Turnip is never
/// `dlclose`d while Mesa driver worker threads may still be exiting.
struct VkVerifier {
    _entry: ManuallyDrop<ash::Entry>,
    inst: ash::Instance,
    dev: ash::Device,
    ext_mem_fd: ash::khr::external_memory_fd::Device,
    mem_props: vk::PhysicalDeviceMemoryProperties,
    gpu_name: String,
}

unsafe impl Send for VkVerifier {}

impl VkVerifier {
    fn new() -> Result<Self> {
        let entry = ManuallyDrop::new(unsafe { ash::Entry::load() }.context("loading libvulkan.so.1")?);
        let app = vk::ApplicationInfo::default()
            .application_name(c"iris-decode-smoke")
            .api_version(vk::API_VERSION_1_2);
        let inst = unsafe {
            entry.create_instance(&vk::InstanceCreateInfo::default().application_info(&app), None)
        }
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
        let ext_mem_fd = ash::khr::external_memory_fd::Device::new(&inst, &dev);
        let mem_props = unsafe { inst.get_physical_device_memory_properties(pdev) };
        Ok(Self {
            _entry: entry,
            inst,
            dev,
            ext_mem_fd,
            mem_props,
            gpu_name,
        })
    }

    fn import_dmabuf(&self, dmabuf_fd: i32, size: u64) -> Result<String> {
        let dup_fd = unsafe { libc::fcntl(dmabuf_fd, libc::F_DUPFD_CLOEXEC, 0) };
        if dup_fd < 0 {
            bail!("dup dmabuf fd failed");
        }
        let mut fd_props = vk::MemoryFdPropertiesKHR::default();
        if let Err(e) = unsafe {
            self.ext_mem_fd.get_memory_fd_properties(
                vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT,
                dup_fd,
                &mut fd_props,
            )
        } {
            unsafe { libc::close(dup_fd) };
            return Err(e).context("vkGetMemoryFdPropertiesKHR(DMA_BUF_EXT)");
        }

        let Some(mem_type) = (0..self.mem_props.memory_type_count)
            .find(|i| (fd_props.memory_type_bits & (1 << i)) != 0)
        else {
            unsafe { libc::close(dup_fd) };
            bail!("no compatible Vulkan memory type for decoded DMA-BUF");
        };

        let mut import_fd = vk::ImportMemoryFdInfoKHR::default()
            .handle_type(vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT)
            .fd(dup_fd);
        let mut ext_buf = vk::ExternalMemoryBufferCreateInfo::default()
            .handle_types(vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT);
        let buffer = unsafe {
            self.dev.create_buffer(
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
            self.dev.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(size)
                    .memory_type_index(mem_type)
                    .push_next(&mut import_fd),
                None,
            )
        }
        .context("allocate_memory importing decoded DMA-BUF fd")?;
        unsafe {
            self.dev.bind_buffer_memory(buffer, mem, 0)?;
            self.dev.destroy_buffer(buffer, None);
            self.dev.free_memory(mem, None);
        }
        Ok(self.gpu_name.clone())
    }
}

impl Drop for VkVerifier {
    fn drop(&mut self) {
        unsafe {
            let _ = self.dev.device_wait_idle();
            self.dev.destroy_device(None);
            self.inst.destroy_instance(None);
        }
    }
}

struct InstanceReport {
    idx: usize,
    decoded: u32,
    total: usize,
    elapsed_ms: f64,
    luma_nonzero_pct: f64,
    geom_summary: String,
    gpu: String,
}

fn run_instance(
    idx: usize,
    aus: &[Vec<u8>],
    open_barrier: &Barrier,
    vk: &Mutex<VkVerifier>,
) -> Result<InstanceReport> {
    let mut dec = Decoder::open_h264(None)
        .with_context(|| format!("instance {idx}: opening /dev/video-dec0"))?;
    open_barrier.wait();

    let start = Instant::now();
    let mut pushed = 0usize;
    let mut eos_sent = false;
    let mut decoded = 0u32;
    let mut imported_gpu: Option<String> = None;
    let mut luma_nonzero_pct = 0.0f64;
    let mut nonzero_checked = false;
    let mut geom_summary = String::new();

    let deadline = Instant::now() + Duration::from_secs(15);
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
                let gpu = vk
                    .lock()
                    .unwrap()
                    .import_dmabuf(frame.dmabuf_fd, frame.geom.size as u64)
                    .with_context(|| format!("instance {idx}: Vulkan DMA-BUF import"))?;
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
                    let slice = unsafe {
                        std::slice::from_raw_parts(
                            ptr.cast::<u8>(),
                            (frame.geom.y_stride * frame.geom.crop_h) as usize,
                        )
                    };
                    let nz = slice.iter().step_by(64).filter(|&&b| b != 0).count();
                    let total = slice.iter().step_by(64).count().max(1);
                    luma_nonzero_pct = nz as f64 * 100.0 / total as f64;
                    println!(
                        "[inst {idx}] frame0 luma nonzero sample: {nz}/{total} ({luma_nonzero_pct:.1}%)"
                    );
                    unsafe { libc::munmap(ptr, frame.geom.size as usize) };
                    nonzero_checked = true;
                }
            }
            let _ = frame.dmabuf_fd.as_raw_fd();
            dec.release_frame(frame.slot)?;
        }
        thread::sleep(Duration::from_millis(2));
    }

    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
    if decoded == 0 {
        bail!("instance {idx}: decoder emitted 0 frames");
    }
    let Some(gpu) = imported_gpu else {
        bail!("instance {idx}: Vulkan DMA-BUF import did not run");
    };
    Ok(InstanceReport {
        idx,
        decoded,
        total: aus.len(),
        elapsed_ms,
        luma_nonzero_pct,
        geom_summary,
        gpu,
    })
}

fn main() -> Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let args = Args::parse();
    if args.instances == 0 {
        bail!("--instances must be >= 1");
    }
    let bytes = fs::read(&args.input)
        .with_context(|| format!("reading {}", args.input.display()))?;
    let aus = Arc::new(split_annex_b_access_units(&bytes));
    println!(
        "Loaded {} bytes -> {} H.264 access units (instances={})",
        bytes.len(),
        aus.len(),
        args.instances
    );
    if aus.is_empty() {
        bail!("no H.264 access units found in input");
    }

    let vk = Arc::new(Mutex::new(VkVerifier::new()?));
    let barrier = Arc::new(Barrier::new(args.instances));
    let mut handles = Vec::with_capacity(args.instances);
    for idx in 0..args.instances {
        let aus = Arc::clone(&aus);
        let barrier = Arc::clone(&barrier);
        let vk = Arc::clone(&vk);
        handles.push(thread::spawn(move || run_instance(idx, &aus, &barrier, &vk)));
    }

    let mut reports = Vec::with_capacity(args.instances);
    for h in handles {
        let rep = h
            .join()
            .map_err(|_| anyhow::anyhow!("decoder instance thread panicked"))??;
        reports.push(rep);
    }

    for rep in &reports {
        let avg_ms = rep.elapsed_ms / rep.decoded as f64;
        println!(
            "[inst {}] decoded {}/{} frames in {:.1} ms ({avg_ms:.2} ms/frame); luma_nz={:.1}%; {}; vk_dmabuf_import={}",
            rep.idx,
            rep.decoded,
            rep.total,
            rep.elapsed_ms,
            rep.luma_nonzero_pct,
            rep.geom_summary,
            rep.gpu
        );
    }
    if args.instances == 1 {
        let rep = &reports[0];
        let avg_ms = rep.elapsed_ms / rep.decoded as f64;
        println!(
            "PASS: decoded {}/{} frames in {:.1} ms ({avg_ms:.2} ms/frame); {}; vk_dmabuf_import={}",
            rep.decoded, rep.total, rep.elapsed_ms, rep.geom_summary, rep.gpu
        );
    } else {
        println!(
            "PASS: {} concurrent instances decoded cleanly with Vulkan DMA-BUF import",
            reports.len()
        );
    }
    Ok(())
}
