//! Dynamic Vulkan texture & mesh manager plus background asset / cover-art loader.
//!
//! All disk reads, `.glb` parsing, image decoding, and cover-art decoding run off the 72 Hz
//! OpenXR thread. GPU uploads/frees use `aux_cmd_buf`/`aux_fence` and only wait on
//! `frame_fences` when a resource is actually created, re-uploaded, or destroyed.

use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{self, JoinHandle};

use anyhow::{Context, Result};
use ash::vk;
use base64::Engine as _;
use vr_lobby_assets::{
    decode_image_rgba8, mime_kind, parse_glb, sound_seconds, AlphaMode, DecodedImage, ParsedModel,
    ParsedNode, WorldAssetKind, DEFAULT_MAX_TEXTURE_PX,
};
use vr_lobby_proto::world::WorldAssetMime;

pub const MAX_TEXTURE_SETS: u32 = 2048;

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct PbrVertex {
    pub pos: [f32; 3],
    pub normal: [f32; 3],
    pub uv: [f32; 2],
}

fn find_mem(
    mem_props: &vk::PhysicalDeviceMemoryProperties,
    bits: u32,
    flags: vk::MemoryPropertyFlags,
) -> Option<u32> {
    (0..mem_props.memory_type_count).find(|&i| {
        (bits & (1 << i)) != 0
            && mem_props.memory_types[i as usize]
                .property_flags
                .contains(flags)
    })
}

pub enum LoadRequest {
    WorldAsset {
        hash: String,
        path: String,
        mime: WorldAssetMime,
    },
    CoverArt {
        app_id: u32,
        jpeg_b64: String,
        is_remote: bool,
    },
    Stop,
}

pub enum LoadedAsset {
    Model {
        hash: String,
        model: ParsedModel,
    },
    Image {
        hash: String,
        image: DecodedImage,
    },
    Sound {
        hash: String,
        path: String,
        mime: WorldAssetMime,
        duration_s: f64,
    },
    CoverArt {
        app_id: u32,
        is_remote: bool,
        image: DecodedImage,
    },
    Failed {
        hash: String,
        error: String,
    },
}

pub struct AssetLoader {
    tx: Option<Sender<LoadRequest>>,
    rx: Receiver<LoadedAsset>,
    thread: Option<JoinHandle<()>>,
}

impl AssetLoader {
    pub fn spawn() -> Self {
        let (req_tx, req_rx) = mpsc::channel::<LoadRequest>();
        let (res_tx, res_rx) = mpsc::channel::<LoadedAsset>();
        let thread = thread::Builder::new()
            .name("vr-lobby-asset-loader".into())
            .spawn(move || {
                while let Ok(req) = req_rx.recv() {
                    match req {
                        LoadRequest::Stop => break,
                        LoadRequest::WorldAsset { hash, path, mime } => {
                            let bytes = match std::fs::read(&path) {
                                Ok(b) => b,
                                Err(e) => {
                                    let _ = res_tx.send(LoadedAsset::Failed {
                                        hash,
                                        error: format!("read {path}: {e}"),
                                    });
                                    continue;
                                }
                            };
                            match mime_kind(mime) {
                                WorldAssetKind::Model => match parse_glb(&bytes, DEFAULT_MAX_TEXTURE_PX) {
                                    Ok(model) => {
                                        let _ = res_tx.send(LoadedAsset::Model { hash, model });
                                    }
                                    Err(e) => {
                                        let _ = res_tx.send(LoadedAsset::Failed {
                                            hash,
                                            error: e.message,
                                        });
                                    }
                                },
                                WorldAssetKind::Image => {
                                    match decode_image_rgba8(&bytes, DEFAULT_MAX_TEXTURE_PX) {
                                        Ok(image) => {
                                            let _ = res_tx.send(LoadedAsset::Image { hash, image });
                                        }
                                        Err(e) => {
                                            let _ = res_tx.send(LoadedAsset::Failed {
                                                hash,
                                                error: e.message,
                                            });
                                        }
                                    }
                                }
                                WorldAssetKind::Sound => {
                                    let duration_s = sound_seconds(&bytes, mime).unwrap_or(0.0);
                                    let _ = res_tx.send(LoadedAsset::Sound {
                                        hash,
                                        path,
                                        mime,
                                        duration_s,
                                    });
                                }
                            }
                        }
                        LoadRequest::CoverArt {
                            app_id,
                            jpeg_b64,
                            is_remote,
                        } => {
                            let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&jpeg_b64)
                            else {
                                continue;
                            };
                            if let Ok(image) = decode_image_rgba8(&bytes, 256) {
                                let _ = res_tx.send(LoadedAsset::CoverArt {
                                    app_id,
                                    is_remote,
                                    image,
                                });
                            }
                        }
                    }
                }
            })
            .expect("spawning asset loader thread");
        Self {
            tx: Some(req_tx),
            rx: res_rx,
            thread: Some(thread),
        }
    }

    pub fn request_world_asset(&self, hash: String, path: String, mime: WorldAssetMime) {
        if let Some(ref tx) = self.tx {
            let _ = tx.send(LoadRequest::WorldAsset { hash, path, mime });
        }
    }

    pub fn request_cover_art(&self, app_id: u32, jpeg_b64: String, is_remote: bool) {
        if let Some(ref tx) = self.tx {
            let _ = tx.send(LoadRequest::CoverArt {
                app_id,
                jpeg_b64,
                is_remote,
            });
        }
    }

    pub fn try_recv(&self) -> Option<LoadedAsset> {
        self.rx.try_recv().ok()
    }
}

impl Drop for AssetLoader {
    fn drop(&mut self) {
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(LoadRequest::Stop);
        }
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

pub struct GpuImage {
    pub img: vk::Image,
    pub mem: vk::DeviceMemory,
    pub view: vk::ImageView,
    pub desc_set: vk::DescriptorSet,
    pub width: u32,
    pub height: u32,
    pub has_cutout_alpha: bool,
}

impl GpuImage {
    fn destroy(&mut self, device: &ash::Device, pool: vk::DescriptorPool) {
        unsafe {
            if self.desc_set != vk::DescriptorSet::null() {
                let _ = device.free_descriptor_sets(pool, &[self.desc_set]);
                self.desc_set = vk::DescriptorSet::null();
            }
            if self.view != vk::ImageView::null() {
                device.destroy_image_view(self.view, None);
                self.view = vk::ImageView::null();
            }
            if self.img != vk::Image::null() {
                device.destroy_image(self.img, None);
                self.img = vk::Image::null();
            }
            if self.mem != vk::DeviceMemory::null() {
                device.free_memory(self.mem, None);
                self.mem = vk::DeviceMemory::null();
            }
        }
    }
}

/// Reusable RGBA8 sRGB GPU texture for crisp UI panels, nameplates, labels, and cover art.
pub struct DynamicTexture {
    image: Option<GpuImage>,
    stage_buf: vk::Buffer,
    stage_mem: vk::DeviceMemory,
    stage_cap: usize,
    last_hash: Option<u64>,
}

impl Default for DynamicTexture {
    fn default() -> Self {
        Self::new()
    }
}

impl DynamicTexture {
    pub const fn new() -> Self {
        Self {
            image: None,
            stage_buf: vk::Buffer::null(),
            stage_mem: vk::DeviceMemory::null(),
            stage_cap: 0,
            last_hash: None,
        }
    }

    pub fn desc_set(&self) -> Option<vk::DescriptorSet> {
        self.image.as_ref().map(|i| i.desc_set)
    }

    #[allow(dead_code)]
    pub fn dimensions(&self) -> Option<(u32, u32)> {
        self.image.as_ref().map(|i| (i.width, i.height))
    }

    pub fn last_hash(&self) -> Option<u64> {
        self.last_hash
    }

    pub fn set_last_hash(&mut self, hash: u64) {
        self.last_hash = Some(hash);
    }

    pub fn upload(
        &mut self,
        ctx: &GpuAssets,
        width: u32,
        height: u32,
        rgba: &[u8],
    ) -> Result<vk::DescriptorSet> {
        let needed = (width as usize) * (height as usize) * 4;
        if rgba.len() != needed || width == 0 || height == 0 {
            anyhow::bail!("DynamicTexture size mismatch: {}x{} vs {} bytes", width, height, rgba.len());
        }
        let d = &ctx.device;
        let needs_new_img = self
            .image
            .as_ref()
            .is_none_or(|i| i.width != width || i.height != height);
        if needs_new_img {
            if let Some(mut old) = self.image.take() {
                old.destroy(d, ctx.desc_pool);
            }
            self.image = Some(ctx.create_image_and_set(width, height, 1, false, false)?);
        }
        if self.stage_cap < needed {
            unsafe {
                if self.stage_buf != vk::Buffer::null() {
                    d.destroy_buffer(self.stage_buf, None);
                    self.stage_buf = vk::Buffer::null();
                }
                if self.stage_mem != vk::DeviceMemory::null() {
                    d.free_memory(self.stage_mem, None);
                    self.stage_mem = vk::DeviceMemory::null();
                }
            }
            self.stage_cap = 0;
            let (buf, mem) = ctx.create_staging_buffer(needed)?;
            self.stage_buf = buf;
            self.stage_mem = mem;
            self.stage_cap = needed;
        }
        unsafe {
            let ptr = d.map_memory(
                self.stage_mem,
                0,
                needed as vk::DeviceSize,
                vk::MemoryMapFlags::empty(),
            )?;
            std::ptr::copy_nonoverlapping(rgba.as_ptr(), ptr.cast::<u8>(), needed);
            d.unmap_memory(self.stage_mem);
        }
        let img = self.image.as_ref().unwrap();
        ctx.copy_buffer_to_image(self.stage_buf, img.img, width, height, 1)?;
        Ok(img.desc_set)
    }

    pub fn destroy(&mut self, ctx: &GpuAssets) {
        let d = &ctx.device;
        if let Some(mut img) = self.image.take() {
            img.destroy(d, ctx.desc_pool);
        }
        unsafe {
            if self.stage_buf != vk::Buffer::null() {
                d.destroy_buffer(self.stage_buf, None);
                self.stage_buf = vk::Buffer::null();
            }
            if self.stage_mem != vk::DeviceMemory::null() {
                d.free_memory(self.stage_mem, None);
                self.stage_mem = vk::DeviceMemory::null();
            }
        }
        self.stage_cap = 0;
        self.last_hash = None;
    }
}

pub struct GpuPrimitive {
    pub vbo: vk::Buffer,
    pub vbo_mem: vk::DeviceMemory,
    pub ibo: vk::Buffer,
    pub ibo_mem: vk::DeviceMemory,
    pub index_count: u32,
    pub material: Option<usize>,
}

pub struct GpuMaterial {
    pub base_color_factor: [f32; 4],
    pub base_color_tex: Option<usize>,
    pub metallic: f32,
    pub roughness: f32,
    pub emissive: [f32; 3],
    pub alpha_mode: AlphaMode,
    pub double_sided: bool,
}

pub struct GpuModel {
    pub primitives: Vec<GpuPrimitive>,
    pub materials: Vec<GpuMaterial>,
    pub textures: Vec<GpuImage>,
    pub nodes: Vec<ParsedNode>,
    #[allow(dead_code)]
    pub bounds_min: [f32; 3],
    #[allow(dead_code)]
    pub bounds_max: [f32; 3],
}

impl GpuModel {
    fn destroy(&mut self, device: &ash::Device, pool: vk::DescriptorPool) {
        for prim in &self.primitives {
            unsafe {
                device.destroy_buffer(prim.vbo, None);
                device.free_memory(prim.vbo_mem, None);
                device.destroy_buffer(prim.ibo, None);
                device.free_memory(prim.ibo_mem, None);
            }
        }
        self.primitives.clear();
        for tex in &mut self.textures {
            tex.destroy(device, pool);
        }
        self.textures.clear();
    }
}

/// Manages the shared descriptor pool, samplers, 1×1 white fallback, and cached world assets.
pub struct GpuAssets {
    device: ash::Device,
    mem_props: vk::PhysicalDeviceMemoryProperties,
    queue: vk::Queue,
    aux_cmd: vk::CommandBuffer,
    aux_fence: vk::Fence,
    can_blit_srgb_mips: bool,

    pub desc_pool: vk::DescriptorPool,
    set_layout: vk::DescriptorSetLayout,
    repeat_sampler: vk::Sampler,
    clamp_sampler: vk::Sampler,
    white_tex: GpuImage,

    pub world_textures: HashMap<String, GpuImage>,
    pub world_models: HashMap<String, GpuModel>,
    pub local_cover_art: HashMap<u32, GpuImage>,
    pub remote_cover_art: HashMap<u32, GpuImage>,
}

impl GpuAssets {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        instance: &ash::Instance,
        pdev: vk::PhysicalDevice,
        mem_props: vk::PhysicalDeviceMemoryProperties,
        device: ash::Device,
        queue: vk::Queue,
        aux_cmd: vk::CommandBuffer,
        aux_fence: vk::Fence,
        set_layout: vk::DescriptorSetLayout,
    ) -> Result<Self> {
        let props = unsafe {
            instance.get_physical_device_format_properties(pdev, vk::Format::R8G8B8A8_SRGB)
        };
        let req_feats = vk::FormatFeatureFlags::BLIT_SRC
            | vk::FormatFeatureFlags::BLIT_DST
            | vk::FormatFeatureFlags::SAMPLED_IMAGE_FILTER_LINEAR;
        let can_blit_srgb_mips = props.optimal_tiling_features.contains(req_feats);

        let pool_sizes = [vk::DescriptorPoolSize::default()
            .ty(vk::DescriptorType::COMBINED_IMAGE_SAMPLER)
            .descriptor_count(MAX_TEXTURE_SETS)];
        let desc_pool = unsafe {
            device.create_descriptor_pool(
                &vk::DescriptorPoolCreateInfo::default()
                    .flags(vk::DescriptorPoolCreateFlags::FREE_DESCRIPTOR_SET)
                    .max_sets(MAX_TEXTURE_SETS)
                    .pool_sizes(&pool_sizes),
                None,
            )?
        };
        let repeat_sampler = unsafe {
            device.create_sampler(
                &vk::SamplerCreateInfo::default()
                    .mag_filter(vk::Filter::LINEAR)
                    .min_filter(vk::Filter::LINEAR)
                    .mipmap_mode(vk::SamplerMipmapMode::LINEAR)
                    .max_lod(4.0)
                    .address_mode_u(vk::SamplerAddressMode::REPEAT)
                    .address_mode_v(vk::SamplerAddressMode::REPEAT)
                    .address_mode_w(vk::SamplerAddressMode::REPEAT),
                None,
            )?
        };
        let clamp_sampler = unsafe {
            device.create_sampler(
                &vk::SamplerCreateInfo::default()
                    .mag_filter(vk::Filter::LINEAR)
                    .min_filter(vk::Filter::LINEAR)
                    .mipmap_mode(vk::SamplerMipmapMode::LINEAR)
                    .max_lod(0.0)
                    .address_mode_u(vk::SamplerAddressMode::CLAMP_TO_EDGE)
                    .address_mode_v(vk::SamplerAddressMode::CLAMP_TO_EDGE)
                    .address_mode_w(vk::SamplerAddressMode::CLAMP_TO_EDGE),
                None,
            )?
        };

        let white_tex = GpuImage {
            img: vk::Image::null(),
            mem: vk::DeviceMemory::null(),
            view: vk::ImageView::null(),
            desc_set: vk::DescriptorSet::null(),
            width: 1,
            height: 1,
            has_cutout_alpha: false,
        };
        let mut me = Self {
            device,
            mem_props,
            queue,
            aux_cmd,
            aux_fence,
            can_blit_srgb_mips,
            desc_pool,
            set_layout,
            repeat_sampler,
            clamp_sampler,
            white_tex,
            world_textures: HashMap::new(),
            world_models: HashMap::new(),
            local_cover_art: HashMap::new(),
            remote_cover_art: HashMap::new(),
        };
        me.white_tex = me.upload_decoded_image(
            &DecodedImage {
                width: 1,
                height: 1,
                rgba: vec![255, 255, 255, 255],
                has_cutout_alpha: false,
            },
            false,
            false,
        )?;
        Ok(me)
    }

    pub fn white_set(&self) -> vk::DescriptorSet {
        self.white_tex.desc_set
    }

    fn create_staging_buffer(&self, size: usize) -> Result<(vk::Buffer, vk::DeviceMemory)> {
        let d = &self.device;
        let buf = unsafe {
            d.create_buffer(
                &vk::BufferCreateInfo::default()
                    .size(size as vk::DeviceSize)
                    .usage(vk::BufferUsageFlags::TRANSFER_SRC),
                None,
            )?
        };
        let req = unsafe { d.get_buffer_memory_requirements(buf) };
        let mt = find_mem(
            &self.mem_props,
            req.memory_type_bits,
            vk::MemoryPropertyFlags::HOST_VISIBLE | vk::MemoryPropertyFlags::HOST_COHERENT,
        )
        .context("no host-visible memory for staging buffer")?;
        let mem = unsafe {
            d.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(req.size)
                    .memory_type_index(mt),
                None,
            )?
        };
        unsafe { d.bind_buffer_memory(buf, mem, 0)? };
        Ok((buf, mem))
    }

    fn create_host_buffer(
        &self,
        usage: vk::BufferUsageFlags,
        bytes: &[u8],
    ) -> Result<(vk::Buffer, vk::DeviceMemory)> {
        let d = &self.device;
        let size = bytes.len().max(16) as vk::DeviceSize;
        let buf = unsafe {
            d.create_buffer(
                &vk::BufferCreateInfo::default().size(size).usage(usage),
                None,
            )?
        };
        let req = unsafe { d.get_buffer_memory_requirements(buf) };
        let mt = find_mem(
            &self.mem_props,
            req.memory_type_bits,
            vk::MemoryPropertyFlags::HOST_VISIBLE | vk::MemoryPropertyFlags::HOST_COHERENT,
        )
        .context("no host-visible memory for mesh buffer")?;
        let mem = unsafe {
            d.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(req.size)
                    .memory_type_index(mt),
                None,
            )?
        };
        unsafe {
            d.bind_buffer_memory(buf, mem, 0)?;
            if !bytes.is_empty() {
                let ptr = d.map_memory(mem, 0, bytes.len() as vk::DeviceSize, vk::MemoryMapFlags::empty())?;
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr.cast::<u8>(), bytes.len());
                d.unmap_memory(mem);
            }
        }
        Ok((buf, mem))
    }

    fn create_image_and_set(
        &self,
        width: u32,
        height: u32,
        mip_levels: u32,
        repeat: bool,
        has_cutout_alpha: bool,
    ) -> Result<GpuImage> {
        let d = &self.device;
        let mut usage = vk::ImageUsageFlags::TRANSFER_DST | vk::ImageUsageFlags::SAMPLED;
        if mip_levels > 1 {
            usage |= vk::ImageUsageFlags::TRANSFER_SRC;
        }
        let img = unsafe {
            d.create_image(
                &vk::ImageCreateInfo::default()
                    .image_type(vk::ImageType::TYPE_2D)
                    .format(vk::Format::R8G8B8A8_SRGB)
                    .extent(vk::Extent3D {
                        width,
                        height,
                        depth: 1,
                    })
                    .mip_levels(mip_levels)
                    .array_layers(1)
                    .samples(vk::SampleCountFlags::TYPE_1)
                    .tiling(vk::ImageTiling::OPTIMAL)
                    .usage(usage),
                None,
            )?
        };
        let req = unsafe { d.get_image_memory_requirements(img) };
        let mt = find_mem(
            &self.mem_props,
            req.memory_type_bits,
            vk::MemoryPropertyFlags::DEVICE_LOCAL,
        )
        .context("no device-local memory for texture")?;
        let mem = unsafe {
            d.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(req.size)
                    .memory_type_index(mt),
                None,
            )?
        };
        unsafe { d.bind_image_memory(img, mem, 0)? };
        let view = unsafe {
            d.create_image_view(
                &vk::ImageViewCreateInfo::default()
                    .image(img)
                    .view_type(vk::ImageViewType::TYPE_2D)
                    .format(vk::Format::R8G8B8A8_SRGB)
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
        let desc_set = unsafe {
            d.allocate_descriptor_sets(
                &vk::DescriptorSetAllocateInfo::default()
                    .descriptor_pool(self.desc_pool)
                    .set_layouts(&[self.set_layout]),
            )?[0]
        };
        let sampler = if repeat {
            self.repeat_sampler
        } else {
            self.clamp_sampler
        };
        let img_info = [vk::DescriptorImageInfo::default()
            .sampler(sampler)
            .image_view(view)
            .image_layout(vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL)];
        unsafe {
            d.update_descriptor_sets(
                &[vk::WriteDescriptorSet::default()
                    .dst_set(desc_set)
                    .dst_binding(0)
                    .descriptor_type(vk::DescriptorType::COMBINED_IMAGE_SAMPLER)
                    .image_info(&img_info)],
                &[],
            );
        }
        Ok(GpuImage {
            img,
            mem,
            view,
            desc_set,
            width,
            height,
            has_cutout_alpha,
        })
    }

    fn copy_buffer_to_image(
        &self,
        src_buf: vk::Buffer,
        dst_img: vk::Image,
        width: u32,
        height: u32,
        mip_levels: u32,
    ) -> Result<()> {
        let d = &self.device;
        let cmd = self.aux_cmd;
        unsafe {
            d.reset_command_buffer(cmd, vk::CommandBufferResetFlags::empty())?;
            d.begin_command_buffer(
                cmd,
                &vk::CommandBufferBeginInfo::default()
                    .flags(vk::CommandBufferUsageFlags::ONE_TIME_SUBMIT),
            )?;
            let mip0 = vk::ImageSubresourceRange {
                aspect_mask: vk::ImageAspectFlags::COLOR,
                base_mip_level: 0,
                level_count: 1,
                base_array_layer: 0,
                layer_count: 1,
            };
            let to_dst = [vk::ImageMemoryBarrier::default()
                .old_layout(vk::ImageLayout::UNDEFINED)
                .new_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL)
                .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                .image(dst_img)
                .subresource_range(mip0)
                .src_access_mask(vk::AccessFlags::empty())
                .dst_access_mask(vk::AccessFlags::TRANSFER_WRITE)];
            d.cmd_pipeline_barrier(
                cmd,
                vk::PipelineStageFlags::TOP_OF_PIPE,
                vk::PipelineStageFlags::TRANSFER,
                vk::DependencyFlags::empty(),
                &[],
                &[],
                &to_dst,
            );
            let region = [vk::BufferImageCopy::default()
                .image_subresource(vk::ImageSubresourceLayers {
                    aspect_mask: vk::ImageAspectFlags::COLOR,
                    mip_level: 0,
                    base_array_layer: 0,
                    layer_count: 1,
                })
                .image_extent(vk::Extent3D {
                    width,
                    height,
                    depth: 1,
                })];
            d.cmd_copy_buffer_to_image(
                cmd,
                src_buf,
                dst_img,
                vk::ImageLayout::TRANSFER_DST_OPTIMAL,
                &region,
            );

            if mip_levels <= 1 {
                let to_read = [vk::ImageMemoryBarrier::default()
                    .old_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL)
                    .new_layout(vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL)
                    .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                    .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                    .image(dst_img)
                    .subresource_range(mip0)
                    .src_access_mask(vk::AccessFlags::TRANSFER_WRITE)
                    .dst_access_mask(vk::AccessFlags::SHADER_READ)];
                d.cmd_pipeline_barrier(
                    cmd,
                    vk::PipelineStageFlags::TRANSFER,
                    vk::PipelineStageFlags::FRAGMENT_SHADER,
                    vk::DependencyFlags::empty(),
                    &[],
                    &[],
                    &to_read,
                );
            } else {
                let mut mip_w = width as i32;
                let mut mip_h = height as i32;
                for m in 1..mip_levels {
                    let prev = vk::ImageSubresourceRange {
                        aspect_mask: vk::ImageAspectFlags::COLOR,
                        base_mip_level: m - 1,
                        level_count: 1,
                        base_array_layer: 0,
                        layer_count: 1,
                    };
                    let cur = vk::ImageSubresourceRange {
                        aspect_mask: vk::ImageAspectFlags::COLOR,
                        base_mip_level: m,
                        level_count: 1,
                        base_array_layer: 0,
                        layer_count: 1,
                    };
                    let barriers = [
                        vk::ImageMemoryBarrier::default()
                            .old_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL)
                            .new_layout(vk::ImageLayout::TRANSFER_SRC_OPTIMAL)
                            .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                            .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                            .image(dst_img)
                            .subresource_range(prev)
                            .src_access_mask(vk::AccessFlags::TRANSFER_WRITE)
                            .dst_access_mask(vk::AccessFlags::TRANSFER_READ),
                        vk::ImageMemoryBarrier::default()
                            .old_layout(vk::ImageLayout::UNDEFINED)
                            .new_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL)
                            .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                            .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                            .image(dst_img)
                            .subresource_range(cur)
                            .src_access_mask(vk::AccessFlags::empty())
                            .dst_access_mask(vk::AccessFlags::TRANSFER_WRITE),
                    ];
                    d.cmd_pipeline_barrier(
                        cmd,
                        vk::PipelineStageFlags::TRANSFER,
                        vk::PipelineStageFlags::TRANSFER,
                        vk::DependencyFlags::empty(),
                        &[],
                        &[],
                        &barriers,
                    );
                    let next_w = (mip_w / 2).max(1);
                    let next_h = (mip_h / 2).max(1);
                    let blit = [vk::ImageBlit::default()
                        .src_subresource(vk::ImageSubresourceLayers {
                            aspect_mask: vk::ImageAspectFlags::COLOR,
                            mip_level: m - 1,
                            base_array_layer: 0,
                            layer_count: 1,
                        })
                        .src_offsets([
                            vk::Offset3D::default(),
                            vk::Offset3D {
                                x: mip_w,
                                y: mip_h,
                                z: 1,
                            },
                        ])
                        .dst_subresource(vk::ImageSubresourceLayers {
                            aspect_mask: vk::ImageAspectFlags::COLOR,
                            mip_level: m,
                            base_array_layer: 0,
                            layer_count: 1,
                        })
                        .dst_offsets([
                            vk::Offset3D::default(),
                            vk::Offset3D {
                                x: next_w,
                                y: next_h,
                                z: 1,
                            },
                        ])];
                    d.cmd_blit_image(
                        cmd,
                        dst_img,
                        vk::ImageLayout::TRANSFER_SRC_OPTIMAL,
                        dst_img,
                        vk::ImageLayout::TRANSFER_DST_OPTIMAL,
                        &blit,
                        vk::Filter::LINEAR,
                    );
                    let prev_to_read = [vk::ImageMemoryBarrier::default()
                        .old_layout(vk::ImageLayout::TRANSFER_SRC_OPTIMAL)
                        .new_layout(vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL)
                        .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                        .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                        .image(dst_img)
                        .subresource_range(prev)
                        .src_access_mask(vk::AccessFlags::TRANSFER_READ)
                        .dst_access_mask(vk::AccessFlags::SHADER_READ)];
                    d.cmd_pipeline_barrier(
                        cmd,
                        vk::PipelineStageFlags::TRANSFER,
                        vk::PipelineStageFlags::FRAGMENT_SHADER,
                        vk::DependencyFlags::empty(),
                        &[],
                        &[],
                        &prev_to_read,
                    );
                    mip_w = next_w;
                    mip_h = next_h;
                }
                let last = vk::ImageSubresourceRange {
                    aspect_mask: vk::ImageAspectFlags::COLOR,
                    base_mip_level: mip_levels - 1,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                };
                let last_to_read = [vk::ImageMemoryBarrier::default()
                    .old_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL)
                    .new_layout(vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL)
                    .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                    .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                    .image(dst_img)
                    .subresource_range(last)
                    .src_access_mask(vk::AccessFlags::TRANSFER_WRITE)
                    .dst_access_mask(vk::AccessFlags::SHADER_READ)];
                d.cmd_pipeline_barrier(
                    cmd,
                    vk::PipelineStageFlags::TRANSFER,
                    vk::PipelineStageFlags::FRAGMENT_SHADER,
                    vk::DependencyFlags::empty(),
                    &[],
                    &[],
                    &last_to_read,
                );
            }

            d.end_command_buffer(cmd)?;
            d.reset_fences(&[self.aux_fence])?;
            let cmds = [cmd];
            d.queue_submit(
                self.queue,
                &[vk::SubmitInfo::default().command_buffers(&cmds)],
                self.aux_fence,
            )?;
            d.wait_for_fences(&[self.aux_fence], true, u64::MAX)?;
        }
        Ok(())
    }

    pub fn upload_decoded_image(
        &self,
        img: &DecodedImage,
        repeat: bool,
        want_mips: bool,
    ) -> Result<GpuImage> {
        let mip_levels = if want_mips && self.can_blit_srgb_mips && img.width.max(img.height) >= 4 {
            ((img.width.max(img.height) as f32).log2().floor() as u32 + 1).clamp(1, 4)
        } else {
            1
        };
        let gpu_img = self.create_image_and_set(
            img.width,
            img.height,
            mip_levels,
            repeat,
            img.has_cutout_alpha,
        )?;
        let (stage_buf, stage_mem) = self.create_staging_buffer(img.rgba.len())?;
        let d = &self.device;
        let res = (|| -> Result<()> {
            unsafe {
                let ptr = d.map_memory(
                    stage_mem,
                    0,
                    img.rgba.len() as vk::DeviceSize,
                    vk::MemoryMapFlags::empty(),
                )?;
                std::ptr::copy_nonoverlapping(img.rgba.as_ptr(), ptr.cast::<u8>(), img.rgba.len());
                d.unmap_memory(stage_mem);
            }
            self.copy_buffer_to_image(stage_buf, gpu_img.img, img.width, img.height, mip_levels)
        })();
        unsafe {
            d.destroy_buffer(stage_buf, None);
            d.free_memory(stage_mem, None);
        }
        if let Err(e) = res {
            let mut doomed = gpu_img;
            doomed.destroy(d, self.desc_pool);
            return Err(e);
        }
        Ok(gpu_img)
    }

    pub fn install_world_image(&mut self, hash: String, img: &DecodedImage) -> Result<()> {
        if let Some(mut old) = self.world_textures.remove(&hash) {
            old.destroy(&self.device, self.desc_pool);
        }
        let gpu = self.upload_decoded_image(img, true, true)?;
        self.world_textures.insert(hash, gpu);
        Ok(())
    }

    pub fn install_world_model(&mut self, hash: String, model: &ParsedModel) -> Result<()> {
        if let Some(mut old) = self.world_models.remove(&hash) {
            old.destroy(&self.device, self.desc_pool);
        }
        let mut textures = Vec::with_capacity(model.textures.len());
        for t in &model.textures {
            textures.push(self.upload_decoded_image(t, true, true)?);
        }
        let materials = model
            .materials
            .iter()
            .map(|m| GpuMaterial {
                base_color_factor: m.base_color_factor,
                base_color_tex: m.base_color_texture,
                metallic: m.metallic_factor,
                roughness: m.roughness_factor,
                emissive: m.emissive_factor,
                alpha_mode: m.alpha_mode,
                double_sided: m.double_sided,
            })
            .collect();
        let mut primitives = Vec::with_capacity(model.primitives.len());
        for p in &model.primitives {
            let mut verts = Vec::with_capacity(p.positions.len());
            for i in 0..p.positions.len() {
                verts.push(PbrVertex {
                    pos: p.positions[i],
                    normal: p.normals.get(i).copied().unwrap_or([0.0, 1.0, 0.0]),
                    uv: p.uvs.get(i).copied().unwrap_or([0.0, 0.0]),
                });
            }
            let v_bytes = unsafe {
                std::slice::from_raw_parts(
                    verts.as_ptr().cast::<u8>(),
                    verts.len() * std::mem::size_of::<PbrVertex>(),
                )
            };
            let i_bytes = unsafe {
                std::slice::from_raw_parts(
                    p.indices.as_ptr().cast::<u8>(),
                    p.indices.len() * std::mem::size_of::<u32>(),
                )
            };
            let (vbo, vbo_mem) = self.create_host_buffer(vk::BufferUsageFlags::VERTEX_BUFFER, v_bytes)?;
            let (ibo, ibo_mem) = self.create_host_buffer(vk::BufferUsageFlags::INDEX_BUFFER, i_bytes)?;
            primitives.push(GpuPrimitive {
                vbo,
                vbo_mem,
                ibo,
                ibo_mem,
                index_count: p.indices.len() as u32,
                material: p.material,
            });
        }
        self.world_models.insert(
            hash,
            GpuModel {
                primitives,
                materials,
                textures,
                nodes: model.nodes.clone(),
                bounds_min: model.bounds_min,
                bounds_max: model.bounds_max,
            },
        );
        Ok(())
    }

    pub fn install_cover_art(&mut self, app_id: u32, is_remote: bool, img: &DecodedImage) -> Result<()> {
        let gpu = self.upload_decoded_image(img, false, false)?;
        let map = if is_remote {
            &mut self.remote_cover_art
        } else {
            &mut self.local_cover_art
        };
        if let Some(mut old) = map.remove(&app_id) {
            old.destroy(&self.device, self.desc_pool);
        }
        map.insert(app_id, gpu);
        Ok(())
    }

    /// Frees any cached world textures/models whose hashes are no longer referenced.
    /// Caller must have waited on `frame_fences` before calling if `has_unused_world_assets` is true.
    pub fn has_unused_world_assets(&self, live_hashes: &HashSet<String>) -> bool {
        self.world_textures.keys().any(|h| !live_hashes.contains(h))
            || self.world_models.keys().any(|h| !live_hashes.contains(h))
    }

    pub fn gc_world_assets(&mut self, live_hashes: &HashSet<String>) {
        let dead_tex: Vec<String> = self
            .world_textures
            .keys()
            .filter(|h| !live_hashes.contains(*h))
            .cloned()
            .collect();
        for h in dead_tex {
            if let Some(mut t) = self.world_textures.remove(&h) {
                t.destroy(&self.device, self.desc_pool);
            }
        }
        let dead_models: Vec<String> = self
            .world_models
            .keys()
            .filter(|h| !live_hashes.contains(*h))
            .cloned()
            .collect();
        for h in dead_models {
            if let Some(mut m) = self.world_models.remove(&h) {
                m.destroy(&self.device, self.desc_pool);
            }
        }
    }

    pub fn clear_all_world_assets(&mut self) {
        for (_, mut t) in self.world_textures.drain() {
            t.destroy(&self.device, self.desc_pool);
        }
        for (_, mut m) in self.world_models.drain() {
            m.destroy(&self.device, self.desc_pool);
        }
    }

    pub fn destroy(&mut self) {
        self.clear_all_world_assets();
        for (_, mut t) in self.local_cover_art.drain() {
            t.destroy(&self.device, self.desc_pool);
        }
        for (_, mut t) in self.remote_cover_art.drain() {
            t.destroy(&self.device, self.desc_pool);
        }
        self.white_tex.destroy(&self.device, self.desc_pool);
        unsafe {
            self.device.destroy_sampler(self.repeat_sampler, None);
            self.device.destroy_sampler(self.clamp_sampler, None);
            self.device.destroy_descriptor_pool(self.desc_pool, None);
        }
    }
}
