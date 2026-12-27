//! Zero-copy Qualcomm `iris` hardware H.264 decode -> OpenXR Quad swapchain uploader.
//! Imports decoded NV12 DMA-BUF fds as Vulkan `STORAGE_BUFFER`s and runs `nv12_to_rgba.comp`
//! directly into the OpenXR quad swapchain image (`VK_FORMAT_R8G8B8A8_UNORM`).

use std::io::Cursor;
use std::os::fd::AsRawFd;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::thread::{self, JoinHandle};

use anyhow::{Context, Result};
use ash::vk;
use openxr as xr;
use vr_lobby_capture::decoder::{DecodeGeometry, Decoder};

use crate::xr::XrContext;

const NV12_COMP_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/nv12_to_rgba.comp.spv"));

#[repr(C)]
#[derive(Clone, Copy)]
struct Nv12Pc {
    crop_w: u32,
    crop_h: u32,
    y_stride: u32,
    uv_offset: u32,
    srgb_out: u32,
}

pub enum VideoDecodeCmd {
    AccessUnit { pts_us: u64, data: Vec<u8> },
    Reset,
    Stop,
}

pub struct DecodedUpload {
    pub geom: DecodeGeometry,
    pub dmabuf_fd: i32,
    pub slot: usize,
    pub _generation: u64,
}

/// Runs `vr_lobby_capture::decoder::Decoder` on a dedicated thread so the XR loop never stalls.
pub struct VideoLayer {
    cmd_tx: Option<SyncSender<VideoDecodeCmd>>,
    frame_rx: Receiver<DecodedUpload>,
    release_tx: SyncSender<usize>,
    decode_thread: Option<JoinHandle<()>>,

    swapchain: Option<xr::Swapchain<xr::Vulkan>>,
    images: Vec<vk::Image>,
    scratch_img: vk::Image,
    scratch_mem: vk::DeviceMemory,
    scratch_view: vk::ImageView,
    width: u32,
    height: u32,
    active: bool,
    uploaded_frames: u64,

    set_layout: vk::DescriptorSetLayout,
    pipe_layout: vk::PipelineLayout,
    pipeline: vk::Pipeline,
    desc_pool: vk::DescriptorPool,
    desc_set: vk::DescriptorSet,
    cmd_pool: vk::CommandPool,
    cmd_buf: vk::CommandBuffer,
    fence: vk::Fence,
}

impl VideoLayer {
    pub fn new(xr_ctx: &XrContext) -> Result<Self> {
        let d = &xr_ctx.vk_device;
        let code = ash::util::read_spv(&mut Cursor::new(NV12_COMP_SPV))?;
        let shader = unsafe {
            d.create_shader_module(&vk::ShaderModuleCreateInfo::default().code(&code), None)?
        };
        let bindings = [
            vk::DescriptorSetLayoutBinding::default()
                .binding(0)
                .descriptor_type(vk::DescriptorType::STORAGE_BUFFER)
                .descriptor_count(1)
                .stage_flags(vk::ShaderStageFlags::COMPUTE),
            vk::DescriptorSetLayoutBinding::default()
                .binding(1)
                .descriptor_type(vk::DescriptorType::STORAGE_IMAGE)
                .descriptor_count(1)
                .stage_flags(vk::ShaderStageFlags::COMPUTE),
        ];
        let set_layout = unsafe {
            d.create_descriptor_set_layout(
                &vk::DescriptorSetLayoutCreateInfo::default().bindings(&bindings),
                None,
            )?
        };
        let pc_range = [vk::PushConstantRange::default()
            .stage_flags(vk::ShaderStageFlags::COMPUTE)
            .size(std::mem::size_of::<Nv12Pc>() as u32)];
        let pipe_layout = unsafe {
            d.create_pipeline_layout(
                &vk::PipelineLayoutCreateInfo::default()
                    .set_layouts(&[set_layout])
                    .push_constant_ranges(&pc_range),
                None,
            )?
        };
        let stage = vk::PipelineShaderStageCreateInfo::default()
            .stage(vk::ShaderStageFlags::COMPUTE)
            .module(shader)
            .name(c"main");
        let pipeline = unsafe {
            d.create_compute_pipelines(
                vk::PipelineCache::null(),
                &[vk::ComputePipelineCreateInfo::default()
                    .stage(stage)
                    .layout(pipe_layout)],
                None,
            )
            .map_err(|(_, e)| e)?[0]
        };
        unsafe { d.destroy_shader_module(shader, None) };

        let sizes = [
            vk::DescriptorPoolSize::default()
                .ty(vk::DescriptorType::STORAGE_BUFFER)
                .descriptor_count(1),
            vk::DescriptorPoolSize::default()
                .ty(vk::DescriptorType::STORAGE_IMAGE)
                .descriptor_count(1),
        ];
        let desc_pool = unsafe {
            d.create_descriptor_pool(
                &vk::DescriptorPoolCreateInfo::default()
                    .max_sets(1)
                    .pool_sizes(&sizes),
                None,
            )?
        };
        let desc_set = unsafe {
            d.allocate_descriptor_sets(
                &vk::DescriptorSetAllocateInfo::default()
                    .descriptor_pool(desc_pool)
                    .set_layouts(&[set_layout]),
            )?[0]
        };
        let cmd_pool = unsafe {
            d.create_command_pool(
                &vk::CommandPoolCreateInfo::default()
                    .queue_family_index(xr_ctx.vk_queue_family)
                    .flags(vk::CommandPoolCreateFlags::RESET_COMMAND_BUFFER),
                None,
            )?
        };
        let cmd_buf = unsafe {
            d.allocate_command_buffers(
                &vk::CommandBufferAllocateInfo::default()
                    .command_pool(cmd_pool)
                    .level(vk::CommandBufferLevel::PRIMARY)
                    .command_buffer_count(1),
            )?[0]
        };
        let fence = unsafe { d.create_fence(&vk::FenceCreateInfo::default(), None)? };

        let (cmd_tx, cmd_rx) = mpsc::sync_channel::<VideoDecodeCmd>(32);
        let (frame_tx, frame_rx) = mpsc::sync_channel::<DecodedUpload>(4);
        let (release_tx, release_rx) = mpsc::sync_channel::<usize>(16);

        let decode_thread = thread::Builder::new()
            .name("vr-lobby-iris-dec".into())
            .spawn(move || decode_loop(cmd_rx, frame_tx, release_rx))
            .context("spawning iris decode thread")?;

        Ok(Self {
            cmd_tx: Some(cmd_tx),
            frame_rx,
            release_tx,
            decode_thread: Some(decode_thread),
            swapchain: None,
            images: Vec::new(),
            scratch_img: vk::Image::null(),
            scratch_mem: vk::DeviceMemory::null(),
            scratch_view: vk::ImageView::null(),
            width: 0,
            height: 0,
            active: false,
            uploaded_frames: 0,
            set_layout,
            pipe_layout,
            pipeline,
            desc_pool,
            desc_set,
            cmd_pool,
            cmd_buf,
            fence,
        })
    }

    pub fn push_access_unit(&mut self, pts_us: u64, data: Vec<u8>) {
        if let Some(ref tx) = self.cmd_tx {
            let _ = tx.try_send(VideoDecodeCmd::AccessUnit { pts_us, data });
        }
    }

    pub fn set_ended(&mut self) {
        self.active = false;
        if let Some(ref tx) = self.cmd_tx {
            let _ = tx.try_send(VideoDecodeCmd::Reset);
        }
    }

    pub fn is_active(&self) -> bool {
        self.active && self.swapchain.is_some()
    }

    pub fn swapchain(&self) -> Option<&xr::Swapchain<xr::Vulkan>> {
        self.swapchain.as_ref()
    }

    pub fn dimensions(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    pub fn uploaded_frames(&self) -> u64 {
        self.uploaded_frames
    }

    /// Uploads the newest decoded DMA-BUF frame into the OpenXR quad swapchain if available.
    pub fn poll_and_upload(&mut self, xr_ctx: &XrContext) -> Result<()> {
        let mut latest: Option<DecodedUpload> = None;
        while let Ok(u) = self.frame_rx.try_recv() {
            if let Some(prev) = latest.replace(u) {
                let _ = self.release_tx.try_send(prev.slot);
            }
        }
        let Some(upload) = latest else {
            return Ok(());
        };
        let res = self.upload_one(xr_ctx, &upload);
        let _ = self.release_tx.try_send(upload.slot);
        res
    }

    fn destroy_scratch(&mut self, device: &ash::Device) {
        unsafe {
            if self.scratch_view != vk::ImageView::null() {
                device.destroy_image_view(self.scratch_view, None);
                self.scratch_view = vk::ImageView::null();
            }
            if self.scratch_img != vk::Image::null() {
                device.destroy_image(self.scratch_img, None);
                self.scratch_img = vk::Image::null();
            }
            if self.scratch_mem != vk::DeviceMemory::null() {
                device.free_memory(self.scratch_mem, None);
                self.scratch_mem = vk::DeviceMemory::null();
            }
        }
    }

    fn ensure_swapchain(&mut self, xr_ctx: &XrContext, w: u32, h: u32) -> Result<()> {
        if self.swapchain.is_some() && self.width == w && self.height == h {
            return Ok(());
        }
        let d = &xr_ctx.vk_device;
        self.destroy_scratch(d);
        self.swapchain = None;
        self.images.clear();

        let (sc, imgs) = xr_ctx.create_quad_swapchain(w, h)?;
        let scratch_img = unsafe {
            d.create_image(
                &vk::ImageCreateInfo::default()
                    .image_type(vk::ImageType::TYPE_2D)
                    .format(vk::Format::R8G8B8A8_UNORM)
                    .extent(vk::Extent3D {
                        width: w,
                        height: h,
                        depth: 1,
                    })
                    .mip_levels(1)
                    .array_layers(1)
                    .samples(vk::SampleCountFlags::TYPE_1)
                    .tiling(vk::ImageTiling::OPTIMAL)
                    .usage(vk::ImageUsageFlags::STORAGE | vk::ImageUsageFlags::TRANSFER_SRC)
                    .sharing_mode(vk::SharingMode::EXCLUSIVE)
                    .initial_layout(vk::ImageLayout::UNDEFINED),
                None,
            )?
        };
        let req = unsafe { d.get_image_memory_requirements(scratch_img) };
        let mem_type = xr_ctx
            .find_memory_type(req.memory_type_bits, vk::MemoryPropertyFlags::DEVICE_LOCAL)
            .or_else(|| xr_ctx.find_memory_type(req.memory_type_bits, vk::MemoryPropertyFlags::empty()))
            .context("no memory type for video scratch image")?;
        let scratch_mem = unsafe {
            d.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(req.size)
                    .memory_type_index(mem_type),
                None,
            )?
        };
        unsafe { d.bind_image_memory(scratch_img, scratch_mem, 0)? };
        let scratch_view = unsafe {
            d.create_image_view(
                &vk::ImageViewCreateInfo::default()
                    .image(scratch_img)
                    .view_type(vk::ImageViewType::TYPE_2D)
                    .format(vk::Format::R8G8B8A8_UNORM)
                    .subresource_range(vk::ImageSubresourceRange {
                        aspect_mask: vk::ImageAspectFlags::COLOR,
                        base_mip_level: 0,
                        level_count: 1,
                        base_array_layer: 0,
                        layer_count: 1,
                    }),
                None,
            )?
        };
        self.swapchain = Some(sc);
        self.images = imgs;
        self.scratch_img = scratch_img;
        self.scratch_mem = scratch_mem;
        self.scratch_view = scratch_view;
        self.width = w;
        self.height = h;
        Ok(())
    }

    fn upload_one(&mut self, xr_ctx: &XrContext, up: &DecodedUpload) -> Result<()> {
        let Some(ref ext_mem_fd) = xr_ctx.ext_mem_fd else {
            return Ok(());
        };
        self.ensure_swapchain(xr_ctx, up.geom.crop_w, up.geom.crop_h)?;
        let sc = self.swapchain.as_mut().unwrap();
        let idx = XrContext::acquire_swapchain_index(sc)? as usize;
        let dst_img = self.images[idx];
        let scratch_img = self.scratch_img;
        let scratch_view = self.scratch_view;

        let d = &xr_ctx.vk_device;
        let dup_fd = unsafe { libc::fcntl(up.dmabuf_fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 0) };
        if dup_fd < 0 {
            sc.release_image()?;
            return Ok(());
        }
        let mut fd_props = vk::MemoryFdPropertiesKHR::default();
        if unsafe {
            ext_mem_fd.get_memory_fd_properties(
                vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT,
                dup_fd,
                &mut fd_props,
            )
        }
        .is_err()
        {
            unsafe { libc::close(dup_fd) };
            sc.release_image()?;
            return Ok(());
        }
        let Some(mem_type) = xr_ctx.find_memory_type(
            fd_props.memory_type_bits,
            vk::MemoryPropertyFlags::empty(),
        ) else {
            unsafe { libc::close(dup_fd) };
            sc.release_image()?;
            return Ok(());
        };

        let mut ext_buf = vk::ExternalMemoryBufferCreateInfo::default()
            .handle_types(vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT);
        let buf = unsafe {
            d.create_buffer(
                &vk::BufferCreateInfo::default()
                    .size(up.geom.size as u64)
                    .usage(vk::BufferUsageFlags::STORAGE_BUFFER)
                    .sharing_mode(vk::SharingMode::EXCLUSIVE)
                    .push_next(&mut ext_buf),
                None,
            )?
        };
        let mut import_fd = vk::ImportMemoryFdInfoKHR::default()
            .handle_type(vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT)
            .fd(dup_fd);
        let mem = unsafe {
            d.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(up.geom.size as u64)
                    .memory_type_index(mem_type)
                    .push_next(&mut import_fd),
                None,
            )?
        };
        unsafe { d.bind_buffer_memory(buf, mem, 0)? };

        let b_info = [vk::DescriptorBufferInfo::default()
            .buffer(buf)
            .offset(0)
            .range(up.geom.size as u64)];
        let i_info = [vk::DescriptorImageInfo::default()
            .image_view(scratch_view)
            .image_layout(vk::ImageLayout::GENERAL)];
        unsafe {
            d.update_descriptor_sets(
                &[
                    vk::WriteDescriptorSet::default()
                        .dst_set(self.desc_set)
                        .dst_binding(0)
                        .descriptor_type(vk::DescriptorType::STORAGE_BUFFER)
                        .buffer_info(&b_info),
                    vk::WriteDescriptorSet::default()
                        .dst_set(self.desc_set)
                        .dst_binding(1)
                        .descriptor_type(vk::DescriptorType::STORAGE_IMAGE)
                        .image_info(&i_info),
                ],
                &[],
            );
            d.reset_command_buffer(self.cmd_buf, vk::CommandBufferResetFlags::empty())?;
            d.begin_command_buffer(
                self.cmd_buf,
                &vk::CommandBufferBeginInfo::default()
                    .flags(vk::CommandBufferUsageFlags::ONE_TIME_SUBMIT),
            )?;
            let subrange = vk::ImageSubresourceRange {
                aspect_mask: vk::ImageAspectFlags::COLOR,
                base_mip_level: 0,
                level_count: 1,
                base_array_layer: 0,
                layer_count: 1,
            };
            let to_general = [vk::ImageMemoryBarrier::default()
                .old_layout(vk::ImageLayout::UNDEFINED)
                .new_layout(vk::ImageLayout::GENERAL)
                .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                .image(scratch_img)
                .subresource_range(subrange)
                .src_access_mask(vk::AccessFlags::empty())
                .dst_access_mask(vk::AccessFlags::SHADER_WRITE)];
            d.cmd_pipeline_barrier(
                self.cmd_buf,
                vk::PipelineStageFlags::TOP_OF_PIPE,
                vk::PipelineStageFlags::COMPUTE_SHADER,
                vk::DependencyFlags::empty(),
                &[],
                &[],
                &to_general,
            );
            d.cmd_bind_pipeline(
                self.cmd_buf,
                vk::PipelineBindPoint::COMPUTE,
                self.pipeline,
            );
            d.cmd_bind_descriptor_sets(
                self.cmd_buf,
                vk::PipelineBindPoint::COMPUTE,
                self.pipe_layout,
                0,
                &[self.desc_set],
                &[],
            );
            let pc = Nv12Pc {
                crop_w: up.geom.crop_w,
                crop_h: up.geom.crop_h,
                y_stride: up.geom.y_stride,
                uv_offset: up.geom.uv_offset,
                srgb_out: 1, // Bitwise copy into R8G8B8A8_SRGB swapchain expects sRGB-encoded bytes.
            };
            d.cmd_push_constants(
                self.cmd_buf,
                self.pipe_layout,
                vk::ShaderStageFlags::COMPUTE,
                0,
                std::slice::from_raw_parts(
                    (&pc as *const Nv12Pc).cast::<u8>(),
                    std::mem::size_of::<Nv12Pc>(),
                ),
            );
            d.cmd_dispatch(
                self.cmd_buf,
                up.geom.crop_w.div_ceil(16),
                up.geom.crop_h.div_ceil(16),
                1,
            );
            let to_copy = [
                vk::ImageMemoryBarrier::default()
                    .old_layout(vk::ImageLayout::GENERAL)
                    .new_layout(vk::ImageLayout::TRANSFER_SRC_OPTIMAL)
                    .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                    .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                    .image(scratch_img)
                    .subresource_range(subrange)
                    .src_access_mask(vk::AccessFlags::SHADER_WRITE)
                    .dst_access_mask(vk::AccessFlags::TRANSFER_READ),
                vk::ImageMemoryBarrier::default()
                    .old_layout(vk::ImageLayout::UNDEFINED)
                    .new_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL)
                    .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                    .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                    .image(dst_img)
                    .subresource_range(subrange)
                    .src_access_mask(vk::AccessFlags::empty())
                    .dst_access_mask(vk::AccessFlags::TRANSFER_WRITE),
            ];
            d.cmd_pipeline_barrier(
                self.cmd_buf,
                vk::PipelineStageFlags::COMPUTE_SHADER,
                vk::PipelineStageFlags::TRANSFER,
                vk::DependencyFlags::empty(),
                &[],
                &[],
                &to_copy,
            );
            let sublayers = vk::ImageSubresourceLayers {
                aspect_mask: vk::ImageAspectFlags::COLOR,
                mip_level: 0,
                base_array_layer: 0,
                layer_count: 1,
            };
            d.cmd_copy_image(
                self.cmd_buf,
                scratch_img,
                vk::ImageLayout::TRANSFER_SRC_OPTIMAL,
                dst_img,
                vk::ImageLayout::TRANSFER_DST_OPTIMAL,
                &[vk::ImageCopy {
                    src_subresource: sublayers,
                    src_offset: vk::Offset3D::default(),
                    dst_subresource: sublayers,
                    dst_offset: vk::Offset3D::default(),
                    extent: vk::Extent3D {
                        width: up.geom.crop_w,
                        height: up.geom.crop_h,
                        depth: 1,
                    },
                }],
            );
            let to_read = [vk::ImageMemoryBarrier::default()
                .old_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL)
                .new_layout(vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL)
                .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                .image(dst_img)
                .subresource_range(subrange)
                .src_access_mask(vk::AccessFlags::TRANSFER_WRITE)
                .dst_access_mask(vk::AccessFlags::SHADER_READ)];
            d.cmd_pipeline_barrier(
                self.cmd_buf,
                vk::PipelineStageFlags::TRANSFER,
                vk::PipelineStageFlags::FRAGMENT_SHADER,
                vk::DependencyFlags::empty(),
                &[],
                &[],
                &to_read,
            );
            d.end_command_buffer(self.cmd_buf)?;
            d.reset_fences(&[self.fence])?;
            let cmds = [self.cmd_buf];
            d.queue_submit(
                xr_ctx.vk_queue,
                &[vk::SubmitInfo::default().command_buffers(&cmds)],
                self.fence,
            )?;
            d.wait_for_fences(&[self.fence], true, u64::MAX)?;
            d.destroy_buffer(buf, None);
            d.free_memory(mem, None);
        }
        sc.release_image()?;
        self.active = true;
        self.uploaded_frames += 1;
        Ok(())
    }

    pub fn destroy(&mut self, device: &ash::Device) {
        if let Some(tx) = self.cmd_tx.take() {
            let _ = tx.try_send(VideoDecodeCmd::Stop);
        }
        if let Some(t) = self.decode_thread.take() {
            let _ = t.join();
        }
        self.destroy_scratch(device);
        unsafe {
            self.swapchain = None;
            self.images.clear();
            device.destroy_fence(self.fence, None);
            device.destroy_command_pool(self.cmd_pool, None);
            device.destroy_descriptor_pool(self.desc_pool, None);
            device.destroy_pipeline(self.pipeline, None);
            device.destroy_pipeline_layout(self.pipe_layout, None);
            device.destroy_descriptor_set_layout(self.set_layout, None);
        }
    }
}

fn decode_loop(
    cmd_rx: Receiver<VideoDecodeCmd>,
    frame_tx: SyncSender<DecodedUpload>,
    release_rx: Receiver<usize>,
) {
    let mut decoder: Option<Decoder> = None;
    loop {
        while let Ok(slot) = release_rx.try_recv() {
            if let Some(ref mut dec) = decoder {
                let _ = dec.release_frame(slot);
            }
        }
        match cmd_rx.recv_timeout(std::time::Duration::from_millis(5)) {
            Ok(VideoDecodeCmd::AccessUnit { pts_us, data }) => {
                if decoder.is_none() {
                    match Decoder::open_h264(None) {
                        Ok(d) => decoder = Some(d),
                        Err(e) => {
                            log::warn!("iris decoder open failed: {e}");
                            continue;
                        }
                    }
                }
                if let Some(ref mut dec) = decoder {
                    let _ = dec.push_access_unit(&data, pts_us);
                }
            }
            Ok(VideoDecodeCmd::Reset) => {
                decoder = None;
            }
            Ok(VideoDecodeCmd::Stop) => break,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if let Some(ref mut dec) = decoder {
            while let Ok(Some(f)) = dec.poll_frame() {
                if frame_tx
                    .try_send(DecodedUpload {
                        geom: f.geom,
                        dmabuf_fd: f.dmabuf_fd,
                        slot: f.slot,
                        _generation: dec.generation(),
                    })
                    .is_err()
                {
                    let _ = dec.release_frame(f.slot);
                }
            }
        }
    }
}
