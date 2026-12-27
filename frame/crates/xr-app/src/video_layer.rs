//! Zero-stall Qualcomm `iris` hardware H.264 decode -> persistent mipmapped Vulkan texture.
//! Imports decoded NV12 DMA-BUF fds as Vulkan `STORAGE_BUFFER`s and records `nv12_to_rgba.comp`
//! plus linear mipmap blits directly into the main frame command buffer (no `vkWaitForFences`
//! stall on the XR render loop).

use std::io::Cursor;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::thread::{self, JoinHandle};

use anyhow::{Context, Result};
use ash::vk;
use vr_lobby_capture::decoder::{DecodeGeometry, Decoder};

use crate::xr::XrContext;

const NV12_COMP_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/nv12_to_rgba.comp.spv"));

pub const VIDEO_FRAMES_IN_FLIGHT: usize = 2;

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

struct InFlightDmabuf {
    buf: vk::Buffer,
    mem: vk::DeviceMemory,
    iris_slot: usize,
}

/// Runs `vr_lobby_capture::decoder::Decoder` on a dedicated thread so the XR loop never stalls.
pub struct VideoLayer {
    cmd_tx: Option<SyncSender<VideoDecodeCmd>>,
    frame_rx: Receiver<DecodedUpload>,
    release_tx: SyncSender<usize>,
    decode_thread: Option<JoinHandle<()>>,

    tex_img: vk::Image,
    tex_mem: vk::DeviceMemory,
    storage_view: vk::ImageView,
    sampled_view: vk::ImageView,
    mip_levels: u32,
    width: u32,
    height: u32,
    active: bool,
    uploaded_frames: u64,

    in_flight: [Option<InFlightDmabuf>; VIDEO_FRAMES_IN_FLIGHT],

    set_layout: vk::DescriptorSetLayout,
    pipe_layout: vk::PipelineLayout,
    pipeline: vk::Pipeline,
    desc_pool: vk::DescriptorPool,
    comp_desc_sets: [vk::DescriptorSet; VIDEO_FRAMES_IN_FLIGHT],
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
                .descriptor_count(VIDEO_FRAMES_IN_FLIGHT as u32),
            vk::DescriptorPoolSize::default()
                .ty(vk::DescriptorType::STORAGE_IMAGE)
                .descriptor_count(VIDEO_FRAMES_IN_FLIGHT as u32),
        ];
        let desc_pool = unsafe {
            d.create_descriptor_pool(
                &vk::DescriptorPoolCreateInfo::default()
                    .max_sets(VIDEO_FRAMES_IN_FLIGHT as u32)
                    .pool_sizes(&sizes),
                None,
            )?
        };
        let set_layouts = [set_layout; VIDEO_FRAMES_IN_FLIGHT];
        let allocated = unsafe {
            d.allocate_descriptor_sets(
                &vk::DescriptorSetAllocateInfo::default()
                    .descriptor_pool(desc_pool)
                    .set_layouts(&set_layouts),
            )?
        };
        let comp_desc_sets = [allocated[0], allocated[1]];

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
            tex_img: vk::Image::null(),
            tex_mem: vk::DeviceMemory::null(),
            storage_view: vk::ImageView::null(),
            sampled_view: vk::ImageView::null(),
            mip_levels: 1,
            width: 0,
            height: 0,
            active: false,
            uploaded_frames: 0,
            in_flight: [None, None],
            set_layout,
            pipe_layout,
            pipeline,
            desc_pool,
            comp_desc_sets,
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
        self.active && self.sampled_view != vk::ImageView::null()
    }

    pub fn sampled_view(&self) -> Option<vk::ImageView> {
        if self.active && self.sampled_view != vk::ImageView::null() {
            Some(self.sampled_view)
        } else {
            None
        }
    }

    #[allow(dead_code)]
    pub fn dimensions(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    pub fn uploaded_frames(&self) -> u64 {
        self.uploaded_frames
    }

    /// Reclaims the DMA-BUF import buffer and returns its `iris` capture slot once the
    /// caller has waited on `frame_fences[frame_slot]`.
    pub fn reclaim_slot(&mut self, device: &ash::Device, frame_slot: usize) {
        if let Some(done) = self.in_flight[frame_slot].take() {
            unsafe {
                device.destroy_buffer(done.buf, None);
                device.free_memory(done.mem, None);
            }
            let _ = self.release_tx.try_send(done.iris_slot);
        }
    }

    fn destroy_texture(&mut self, device: &ash::Device) {
        unsafe {
            if self.sampled_view != vk::ImageView::null() {
                device.destroy_image_view(self.sampled_view, None);
                self.sampled_view = vk::ImageView::null();
            }
            if self.storage_view != vk::ImageView::null() {
                device.destroy_image_view(self.storage_view, None);
                self.storage_view = vk::ImageView::null();
            }
            if self.tex_img != vk::Image::null() {
                device.destroy_image(self.tex_img, None);
                self.tex_img = vk::Image::null();
            }
            if self.tex_mem != vk::DeviceMemory::null() {
                device.free_memory(self.tex_mem, None);
                self.tex_mem = vk::DeviceMemory::null();
            }
        }
    }

    fn ensure_texture(&mut self, xr_ctx: &XrContext, w: u32, h: u32) -> Result<()> {
        if self.tex_img != vk::Image::null() && self.width == w && self.height == h {
            return Ok(());
        }
        let d = &xr_ctx.vk_device;
        // Wait only on first allocation or resolution change, never per-frame.
        unsafe { d.queue_wait_idle(xr_ctx.vk_queue)? };
        self.destroy_texture(d);

        let mip_levels = ((w.max(h) as f32).log2().floor() as u32 + 1).clamp(1, 4);
        let tex_img = unsafe {
            d.create_image(
                &vk::ImageCreateInfo::default()
                    .image_type(vk::ImageType::TYPE_2D)
                    .format(vk::Format::R8G8B8A8_UNORM)
                    .extent(vk::Extent3D {
                        width: w,
                        height: h,
                        depth: 1,
                    })
                    .mip_levels(mip_levels)
                    .array_layers(1)
                    .samples(vk::SampleCountFlags::TYPE_1)
                    .tiling(vk::ImageTiling::OPTIMAL)
                    .usage(
                        vk::ImageUsageFlags::STORAGE
                            | vk::ImageUsageFlags::SAMPLED
                            | vk::ImageUsageFlags::TRANSFER_SRC
                            | vk::ImageUsageFlags::TRANSFER_DST,
                    )
                    .sharing_mode(vk::SharingMode::EXCLUSIVE)
                    .initial_layout(vk::ImageLayout::UNDEFINED),
                None,
            )?
        };
        let req = unsafe { d.get_image_memory_requirements(tex_img) };
        let mem_type = xr_ctx
            .find_memory_type(req.memory_type_bits, vk::MemoryPropertyFlags::DEVICE_LOCAL)
            .or_else(|| xr_ctx.find_memory_type(req.memory_type_bits, vk::MemoryPropertyFlags::empty()))
            .context("no memory type for video texture image")?;
        let tex_mem = unsafe {
            d.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(req.size)
                    .memory_type_index(mem_type),
                None,
            )?
        };
        unsafe { d.bind_image_memory(tex_img, tex_mem, 0)? };

        let storage_view = unsafe {
            d.create_image_view(
                &vk::ImageViewCreateInfo::default()
                    .image(tex_img)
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
        let sampled_view = unsafe {
            d.create_image_view(
                &vk::ImageViewCreateInfo::default()
                    .image(tex_img)
                    .view_type(vk::ImageViewType::TYPE_2D)
                    .format(vk::Format::R8G8B8A8_UNORM)
                    .subresource_range(vk::ImageSubresourceRange {
                        aspect_mask: vk::ImageAspectFlags::COLOR,
                        base_mip_level: 0,
                        level_count: mip_levels,
                        base_array_layer: 0,
                        layer_count: 1,
                    }),
                None,
            )?
        };
        self.tex_img = tex_img;
        self.tex_mem = tex_mem;
        self.storage_view = storage_view;
        self.sampled_view = sampled_view;
        self.mip_levels = mip_levels;
        self.width = w;
        self.height = h;
        Ok(())
    }

    /// Records the NV12 -> RGBA compute shader and mipmap generation for the newest decoded
    /// frame directly into `cmd_buf` (before the main render pass begins). Caller must have
    /// already waited on `frame_fences[frame_slot]` and called `reclaim_slot`.
    pub fn record_upload_if_ready(
        &mut self,
        xr_ctx: &XrContext,
        cmd_buf: vk::CommandBuffer,
        frame_slot: usize,
    ) -> Result<()> {
        let mut latest: Option<DecodedUpload> = None;
        while let Ok(u) = self.frame_rx.try_recv() {
            if let Some(prev) = latest.replace(u) {
                let _ = self.release_tx.try_send(prev.slot);
            }
        }
        let Some(up) = latest else {
            return Ok(());
        };
        let Some(ref ext_fd) = xr_ctx.ext_mem_fd else {
            let _ = self.release_tx.try_send(up.slot);
            return Ok(());
        };
        if !xr_ctx.caps.dmabuf_import {
            let _ = self.release_tx.try_send(up.slot);
            return Ok(());
        }

        if let Err(e) = self.ensure_texture(xr_ctx, up.geom.crop_w, up.geom.crop_h) {
            let _ = self.release_tx.try_send(up.slot);
            return Err(e);
        }

        let dup_fd = unsafe { libc::dup(up.dmabuf_fd) };
        if dup_fd < 0 {
            let _ = self.release_tx.try_send(up.slot);
            return Ok(());
        }
        let mut fd_props = vk::MemoryFdPropertiesKHR::default();
        if unsafe {
            ext_fd.get_memory_fd_properties(
                vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT,
                dup_fd,
                &mut fd_props,
            )
        }
        .is_err()
        {
            unsafe { libc::close(dup_fd) };
            let _ = self.release_tx.try_send(up.slot);
            return Ok(());
        }
        let Some(mem_type) = xr_ctx.find_memory_type(
            fd_props.memory_type_bits,
            vk::MemoryPropertyFlags::empty(),
        ) else {
            unsafe { libc::close(dup_fd) };
            let _ = self.release_tx.try_send(up.slot);
            return Ok(());
        };

        let d = &xr_ctx.vk_device;
        let mut ext_buf = vk::ExternalMemoryBufferCreateInfo::default()
            .handle_types(vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT);
        let buf = match unsafe {
            d.create_buffer(
                &vk::BufferCreateInfo::default()
                    .size(up.geom.size as u64)
                    .usage(vk::BufferUsageFlags::STORAGE_BUFFER)
                    .sharing_mode(vk::SharingMode::EXCLUSIVE)
                    .push_next(&mut ext_buf),
                None,
            )
        } {
            Ok(b) => b,
            Err(e) => {
                unsafe { libc::close(dup_fd) };
                let _ = self.release_tx.try_send(up.slot);
                return Err(e.into());
            }
        };
        let mut import_fd = vk::ImportMemoryFdInfoKHR::default()
            .handle_type(vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT)
            .fd(dup_fd);
        let mem = match unsafe {
            d.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(up.geom.size as u64)
                    .memory_type_index(mem_type)
                    .push_next(&mut import_fd),
                None,
            )
        } {
            Ok(m) => m,
            Err(e) => {
                unsafe {
                    d.destroy_buffer(buf, None);
                    libc::close(dup_fd);
                }
                let _ = self.release_tx.try_send(up.slot);
                return Err(e.into());
            }
        };
        if let Err(e) = unsafe { d.bind_buffer_memory(buf, mem, 0) } {
            unsafe {
                d.destroy_buffer(buf, None);
                d.free_memory(mem, None);
            }
            let _ = self.release_tx.try_send(up.slot);
            return Err(e.into());
        }

        let comp_set = self.comp_desc_sets[frame_slot];
        let b_info = [vk::DescriptorBufferInfo::default()
            .buffer(buf)
            .offset(0)
            .range(up.geom.size as u64)];
        let i_info = [vk::DescriptorImageInfo::default()
            .image_view(self.storage_view)
            .image_layout(vk::ImageLayout::GENERAL)];
        unsafe {
            d.update_descriptor_sets(
                &[
                    vk::WriteDescriptorSet::default()
                        .dst_set(comp_set)
                        .dst_binding(0)
                        .descriptor_type(vk::DescriptorType::STORAGE_BUFFER)
                        .buffer_info(&b_info),
                    vk::WriteDescriptorSet::default()
                        .dst_set(comp_set)
                        .dst_binding(1)
                        .descriptor_type(vk::DescriptorType::STORAGE_IMAGE)
                        .image_info(&i_info),
                ],
                &[],
            );

            let mip0_range = vk::ImageSubresourceRange {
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
                .image(self.tex_img)
                .subresource_range(mip0_range)
                .src_access_mask(vk::AccessFlags::SHADER_READ | vk::AccessFlags::TRANSFER_READ)
                .dst_access_mask(vk::AccessFlags::SHADER_WRITE)];
            d.cmd_pipeline_barrier(
                cmd_buf,
                vk::PipelineStageFlags::FRAGMENT_SHADER
                    | vk::PipelineStageFlags::COMPUTE_SHADER
                    | vk::PipelineStageFlags::TRANSFER,
                vk::PipelineStageFlags::COMPUTE_SHADER,
                vk::DependencyFlags::empty(),
                &[],
                &[],
                &to_general,
            );
            d.cmd_bind_pipeline(
                cmd_buf,
                vk::PipelineBindPoint::COMPUTE,
                self.pipeline,
            );
            d.cmd_bind_descriptor_sets(
                cmd_buf,
                vk::PipelineBindPoint::COMPUTE,
                self.pipe_layout,
                0,
                &[comp_set],
                &[],
            );
            let pc = Nv12Pc {
                crop_w: up.geom.crop_w,
                crop_h: up.geom.crop_h,
                y_stride: up.geom.y_stride,
                uv_offset: up.geom.uv_offset,
                srgb_out: 1, // Store sRGB bytes; video.frag converts sRGB -> linear.
            };
            d.cmd_push_constants(
                cmd_buf,
                self.pipe_layout,
                vk::ShaderStageFlags::COMPUTE,
                0,
                std::slice::from_raw_parts(
                    (&pc as *const Nv12Pc).cast::<u8>(),
                    std::mem::size_of::<Nv12Pc>(),
                ),
            );
            d.cmd_dispatch(
                cmd_buf,
                up.geom.crop_w.div_ceil(16),
                up.geom.crop_h.div_ceil(16),
                1,
            );

            if self.mip_levels == 1 {
                let to_read = [vk::ImageMemoryBarrier::default()
                    .old_layout(vk::ImageLayout::GENERAL)
                    .new_layout(vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL)
                    .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                    .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                    .image(self.tex_img)
                    .subresource_range(mip0_range)
                    .src_access_mask(vk::AccessFlags::SHADER_WRITE)
                    .dst_access_mask(vk::AccessFlags::SHADER_READ)];
                d.cmd_pipeline_barrier(
                    cmd_buf,
                    vk::PipelineStageFlags::COMPUTE_SHADER,
                    vk::PipelineStageFlags::FRAGMENT_SHADER,
                    vk::DependencyFlags::empty(),
                    &[],
                    &[],
                    &to_read,
                );
            } else {
                let mip0_to_src = [vk::ImageMemoryBarrier::default()
                    .old_layout(vk::ImageLayout::GENERAL)
                    .new_layout(vk::ImageLayout::TRANSFER_SRC_OPTIMAL)
                    .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                    .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                    .image(self.tex_img)
                    .subresource_range(mip0_range)
                    .src_access_mask(vk::AccessFlags::SHADER_WRITE)
                    .dst_access_mask(vk::AccessFlags::TRANSFER_READ)];
                d.cmd_pipeline_barrier(
                    cmd_buf,
                    vk::PipelineStageFlags::COMPUTE_SHADER,
                    vk::PipelineStageFlags::TRANSFER,
                    vk::DependencyFlags::empty(),
                    &[],
                    &[],
                    &mip0_to_src,
                );

                for m in 1..self.mip_levels {
                    let prev_range = vk::ImageSubresourceRange {
                        aspect_mask: vk::ImageAspectFlags::COLOR,
                        base_mip_level: m - 1,
                        level_count: 1,
                        base_array_layer: 0,
                        layer_count: 1,
                    };
                    let cur_range = vk::ImageSubresourceRange {
                        aspect_mask: vk::ImageAspectFlags::COLOR,
                        base_mip_level: m,
                        level_count: 1,
                        base_array_layer: 0,
                        layer_count: 1,
                    };
                    let cur_to_dst = [vk::ImageMemoryBarrier::default()
                        .old_layout(vk::ImageLayout::UNDEFINED)
                        .new_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL)
                        .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                        .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                        .image(self.tex_img)
                        .subresource_range(cur_range)
                        .src_access_mask(vk::AccessFlags::SHADER_READ)
                        .dst_access_mask(vk::AccessFlags::TRANSFER_WRITE)];
                    d.cmd_pipeline_barrier(
                        cmd_buf,
                        vk::PipelineStageFlags::FRAGMENT_SHADER | vk::PipelineStageFlags::TRANSFER,
                        vk::PipelineStageFlags::TRANSFER,
                        vk::DependencyFlags::empty(),
                        &[],
                        &[],
                        &cur_to_dst,
                    );

                    let src_w = (self.width >> (m - 1)).max(1) as i32;
                    let src_h = (self.height >> (m - 1)).max(1) as i32;
                    let dst_w = (self.width >> m).max(1) as i32;
                    let dst_h = (self.height >> m).max(1) as i32;
                    let blit = [vk::ImageBlit::default()
                        .src_subresource(vk::ImageSubresourceLayers {
                            aspect_mask: vk::ImageAspectFlags::COLOR,
                            mip_level: m - 1,
                            base_array_layer: 0,
                            layer_count: 1,
                        })
                        .src_offsets([
                            vk::Offset3D::default(),
                            vk::Offset3D { x: src_w, y: src_h, z: 1 },
                        ])
                        .dst_subresource(vk::ImageSubresourceLayers {
                            aspect_mask: vk::ImageAspectFlags::COLOR,
                            mip_level: m,
                            base_array_layer: 0,
                            layer_count: 1,
                        })
                        .dst_offsets([
                            vk::Offset3D::default(),
                            vk::Offset3D { x: dst_w, y: dst_h, z: 1 },
                        ])];
                    d.cmd_blit_image(
                        cmd_buf,
                        self.tex_img,
                        vk::ImageLayout::TRANSFER_SRC_OPTIMAL,
                        self.tex_img,
                        vk::ImageLayout::TRANSFER_DST_OPTIMAL,
                        &blit,
                        vk::Filter::LINEAR,
                    );

                    let barriers = [
                        vk::ImageMemoryBarrier::default()
                            .old_layout(vk::ImageLayout::TRANSFER_SRC_OPTIMAL)
                            .new_layout(vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL)
                            .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                            .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                            .image(self.tex_img)
                            .subresource_range(prev_range)
                            .src_access_mask(vk::AccessFlags::TRANSFER_READ)
                            .dst_access_mask(vk::AccessFlags::SHADER_READ),
                        vk::ImageMemoryBarrier::default()
                            .old_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL)
                            .new_layout(vk::ImageLayout::TRANSFER_SRC_OPTIMAL)
                            .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                            .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                            .image(self.tex_img)
                            .subresource_range(cur_range)
                            .src_access_mask(vk::AccessFlags::TRANSFER_WRITE)
                            .dst_access_mask(vk::AccessFlags::TRANSFER_READ),
                    ];
                    d.cmd_pipeline_barrier(
                        cmd_buf,
                        vk::PipelineStageFlags::TRANSFER,
                        vk::PipelineStageFlags::FRAGMENT_SHADER | vk::PipelineStageFlags::TRANSFER,
                        vk::DependencyFlags::empty(),
                        &[],
                        &[],
                        &barriers,
                    );
                }

                let last_range = vk::ImageSubresourceRange {
                    aspect_mask: vk::ImageAspectFlags::COLOR,
                    base_mip_level: self.mip_levels - 1,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                };
                let last_to_read = [vk::ImageMemoryBarrier::default()
                    .old_layout(vk::ImageLayout::TRANSFER_SRC_OPTIMAL)
                    .new_layout(vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL)
                    .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                    .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                    .image(self.tex_img)
                    .subresource_range(last_range)
                    .src_access_mask(vk::AccessFlags::TRANSFER_READ)
                    .dst_access_mask(vk::AccessFlags::SHADER_READ)];
                d.cmd_pipeline_barrier(
                    cmd_buf,
                    vk::PipelineStageFlags::TRANSFER,
                    vk::PipelineStageFlags::FRAGMENT_SHADER,
                    vk::DependencyFlags::empty(),
                    &[],
                    &[],
                    &last_to_read,
                );
            }
        }

        self.in_flight[frame_slot] = Some(InFlightDmabuf {
            buf,
            mem,
            iris_slot: up.slot,
        });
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
        unsafe {
            let _ = device.device_wait_idle();
        }
        for slot in 0..VIDEO_FRAMES_IN_FLIGHT {
            self.reclaim_slot(device, slot);
        }
        self.destroy_texture(device);
        unsafe {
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
