//! Vulkan compute path converting SteamVR `IVROverlayView` images or
//! DRI3 UBWC DMA-BUFs directly into encoder-owned NV12 DMA-BUF buffers.

use std::ffi::{c_char, CStr, CString};
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd, RawFd};
use std::time::Duration;

#[repr(C)]
struct DmaBufSync {
    flags: u64,
}

const DMA_BUF_IOCTL_SYNC: libc::c_ulong = 0x4008_6200; // _IOW('b', 0, u64) on Linux aarch64
const DMA_BUF_SYNC_READ: u64 = 1 << 0;
const DMA_BUF_SYNC_START: u64 = 0 << 2;
const DMA_BUF_SYNC_END: u64 = 1 << 2;

fn dma_buf_sync(fd: RawFd, flags: u64) {
    let sync = DmaBufSync { flags };
    let rc = unsafe { libc::ioctl(fd, DMA_BUF_IOCTL_SYNC as _, &sync) };
    if rc != 0 {
        log::warn!(
            "DMA_BUF_IOCTL_SYNC(fd={fd}, flags={flags:#x}) failed: {}",
            std::io::Error::last_os_error()
        );
    }
}

use anyhow::{bail, Context, Result};
use ash::vk;

use crate::x11_dri3::Dri3Dmabuf;

const SHADER: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/rgba_to_nv12.spv"));

#[repr(C)]
#[derive(Clone, Copy)]
struct Params {
    out_size: [u32; 2],
    uv_min: [f32; 2],
    uv_max: [f32; 2],
    y_stride: u32,
    uv_offset: u32,
    flags: u32,
}

#[derive(Clone, Copy, Debug)]
pub struct Nv12Layout {
    pub width: u32,
    pub height: u32,
    pub y_stride: u32,
    pub uv_offset: u32,
    pub size: u32,
}

#[derive(Clone, Copy, Debug)]
pub struct LumaStats {
    pub samples: usize,
    pub nonzero_pct: f32,
    pub min: u8,
    pub max: u8,
    pub mean: f32,
}

#[derive(Clone, Copy, Debug)]
pub struct ModifierProps {
    pub modifier: u64,
    pub plane_count: u32,
    pub tiling_features: vk::FormatFeatureFlags,
}

pub struct Extensions {
    pub instance: Vec<CString>,
    pub device: Box<dyn Fn(vk::PhysicalDevice) -> Vec<CString>>,
}

pub struct NativeHandles {
    pub instance: vk::Instance,
    pub device: vk::Device,
    pub physical_device: vk::PhysicalDevice,
    pub queue: vk::Queue,
    pub queue_family: u32,
}

pub struct Target {
    buffer: vk::Buffer,
    memory: vk::DeviceMemory,
    pub fd: OwnedFd,
    set: vk::DescriptorSet,
    cmd: vk::CommandBuffer,
}

struct StagingSource {
    image: vk::Image,
    memory: vk::DeviceMemory,
    view: vk::ImageView,
    format: vk::Format,
    width: u32,
    height: u32,
}

pub struct Gpu {
    _entry: ash::Entry,
    instance: ash::Instance,
    physical_device: vk::PhysicalDevice,
    device: ash::Device,
    ext_fd: ash::khr::external_memory_fd::Device,
    mem_props: vk::PhysicalDeviceMemoryProperties,
    queue: vk::Queue,
    queue_family: u32,
    cmd_pool: vk::CommandPool,
    desc_pool: vk::DescriptorPool,
    set_layout: vk::DescriptorSetLayout,
    pipeline_layout: vk::PipelineLayout,
    pipeline: vk::Pipeline,
    shader: vk::ShaderModule,
    sampler: vk::Sampler,
    fence: vk::Fence,
    queries: vk::QueryPool,
    timestamp_ns: f64,
    layout: Nv12Layout,
    targets: Vec<Target>,
    staging: Option<StagingSource>,
}

impl Gpu {
    pub fn new(layout: Nv12Layout, target_count: usize, extra: Option<&Extensions>) -> Result<Self> {
        let entry = unsafe { ash::Entry::load() }.context("loading libvulkan.so.1")?;
        let app = vk::ApplicationInfo::default()
            .application_name(c"vr-lobby-capture")
            .api_version(vk::API_VERSION_1_1);
        let mut instance_exts: Vec<*const c_char> = Vec::new();
        if let Some(e) = extra {
            for name in &e.instance {
                instance_exts.push(name.as_ptr());
            }
        }
        let instance = unsafe {
            entry.create_instance(
                &vk::InstanceCreateInfo::default()
                    .application_info(&app)
                    .enabled_extension_names(&instance_exts),
                None,
            )
        }
        .context("creating Vulkan instance")?;

        let pdev = unsafe { instance.enumerate_physical_devices() }?
            .into_iter()
            .next()
            .context("no Vulkan physical device found")?;
        let props = unsafe { instance.get_physical_device_properties(pdev) };
        let dev_name = unsafe { CStr::from_ptr(props.device_name.as_ptr()) }.to_string_lossy();
        log::info!("Vulkan GPU: {dev_name}");

        let queue_family = unsafe { instance.get_physical_device_queue_family_properties(pdev) }
            .iter()
            .position(|q| q.queue_flags.contains(vk::QueueFlags::COMPUTE))
            .context("no Vulkan compute queue family")? as u32;

        let mut exts: Vec<*const c_char> = vec![
            ash::khr::external_memory_fd::NAME.as_ptr(),
            ash::ext::external_memory_dma_buf::NAME.as_ptr(),
            ash::ext::image_drm_format_modifier::NAME.as_ptr(),
            ash::khr::image_format_list::NAME.as_ptr(),
            ash::ext::queue_family_foreign::NAME.as_ptr(),
        ];
        let extra_dev = extra.map(|e| (e.device)(pdev)).unwrap_or_default();
        for name in &extra_dev {
            if !exts.iter().any(|&p| unsafe { CStr::from_ptr(p) } == name.as_c_str()) {
                exts.push(name.as_ptr());
            }
        }

        let priorities = [1.0f32];
        let qinfo = [vk::DeviceQueueCreateInfo::default()
            .queue_family_index(queue_family)
            .queue_priorities(&priorities)];
        let dinfo = vk::DeviceCreateInfo::default()
            .queue_create_infos(&qinfo)
            .enabled_extension_names(&exts);
        let device = unsafe { instance.create_device(pdev, &dinfo, None) }.context("creating Vulkan device")?;

        let ext_fd = ash::khr::external_memory_fd::Device::new(&instance, &device);
        let mem_props = unsafe { instance.get_physical_device_memory_properties(pdev) };
        let queue = unsafe { device.get_device_queue(queue_family, 0) };

        let mut gpu = Self {
            _entry: entry,
            instance,
            physical_device: pdev,
            device,
            ext_fd,
            mem_props,
            queue,
            queue_family,
            cmd_pool: vk::CommandPool::null(),
            desc_pool: vk::DescriptorPool::null(),
            set_layout: vk::DescriptorSetLayout::null(),
            pipeline_layout: vk::PipelineLayout::null(),
            pipeline: vk::Pipeline::null(),
            shader: vk::ShaderModule::null(),
            sampler: vk::Sampler::null(),
            fence: vk::Fence::null(),
            queries: vk::QueryPool::null(),
            timestamp_ns: props.limits.timestamp_period as f64,
            layout,
            targets: Vec::new(),
            staging: None,
        };
        gpu.create_pipeline(target_count)?;
        for _ in 0..target_count {
            let t = gpu.create_target()?;
            gpu.targets.push(t);
        }
        Ok(gpu)
    }

    pub fn native_handles(&self) -> NativeHandles {
        NativeHandles {
            instance: self.instance.handle(),
            device: self.device.handle(),
            physical_device: self.physical_device,
            queue: self.queue,
            queue_family: self.queue_family,
        }
    }

    pub fn targets(&self) -> &[Target] {
        &self.targets
    }

    pub fn query_drm_modifier_props(&self, format: vk::Format, target_modifier: u64) -> Option<ModifierProps> {
        unsafe {
            let mut list_count = vk::DrmFormatModifierPropertiesListEXT::default();
            let mut fp2 = vk::FormatProperties2::default().push_next(&mut list_count);
            self.instance
                .get_physical_device_format_properties2(self.physical_device, format, &mut fp2);
            if list_count.drm_format_modifier_count == 0 {
                return None;
            }
            let mut mods = vec![vk::DrmFormatModifierPropertiesEXT::default(); list_count.drm_format_modifier_count as usize];
            let mut list = vk::DrmFormatModifierPropertiesListEXT::default().drm_format_modifier_properties(&mut mods);
            let mut fp2 = vk::FormatProperties2::default().push_next(&mut list);
            self.instance
                .get_physical_device_format_properties2(self.physical_device, format, &mut fp2);
            mods.into_iter()
                .find(|m| m.drm_format_modifier == target_modifier)
                .map(|m| ModifierProps {
                    modifier: m.drm_format_modifier,
                    plane_count: m.drm_format_modifier_plane_count,
                    tiling_features: m.drm_format_modifier_tiling_features,
                })
        }
    }

    fn create_pipeline(&mut self, target_count: usize) -> Result<()> {
        let d = &self.device;
        unsafe {
            let code = ash::util::read_spv(&mut std::io::Cursor::new(SHADER))?;
            self.shader = d.create_shader_module(&vk::ShaderModuleCreateInfo::default().code(&code), None)?;

            let bindings = [
                vk::DescriptorSetLayoutBinding::default()
                    .binding(0)
                    .descriptor_type(vk::DescriptorType::COMBINED_IMAGE_SAMPLER)
                    .descriptor_count(1)
                    .stage_flags(vk::ShaderStageFlags::COMPUTE),
                vk::DescriptorSetLayoutBinding::default()
                    .binding(1)
                    .descriptor_type(vk::DescriptorType::STORAGE_BUFFER)
                    .descriptor_count(1)
                    .stage_flags(vk::ShaderStageFlags::COMPUTE),
            ];
            self.set_layout = d.create_descriptor_set_layout(
                &vk::DescriptorSetLayoutCreateInfo::default().bindings(&bindings),
                None,
            )?;

            let ranges = [vk::PushConstantRange::default()
                .stage_flags(vk::ShaderStageFlags::COMPUTE)
                .size(std::mem::size_of::<Params>() as u32)];
            let set_layouts = [self.set_layout];
            self.pipeline_layout = d.create_pipeline_layout(
                &vk::PipelineLayoutCreateInfo::default()
                    .set_layouts(&set_layouts)
                    .push_constant_ranges(&ranges),
                None,
            )?;

            let stage = vk::PipelineShaderStageCreateInfo::default()
                .stage(vk::ShaderStageFlags::COMPUTE)
                .module(self.shader)
                .name(c"main");
            let info = vk::ComputePipelineCreateInfo::default()
                .stage(stage)
                .layout(self.pipeline_layout);
            self.pipeline = d
                .create_compute_pipelines(vk::PipelineCache::null(), &[info], None)
                .map_err(|(_, e)| e)?[0];

            self.sampler = d.create_sampler(
                &vk::SamplerCreateInfo::default()
                    .mag_filter(vk::Filter::LINEAR)
                    .min_filter(vk::Filter::LINEAR)
                    .mipmap_mode(vk::SamplerMipmapMode::NEAREST)
                    .address_mode_u(vk::SamplerAddressMode::CLAMP_TO_EDGE)
                    .address_mode_v(vk::SamplerAddressMode::CLAMP_TO_EDGE)
                    .address_mode_w(vk::SamplerAddressMode::CLAMP_TO_EDGE),
                None,
            )?;

            let sizes = [
                vk::DescriptorPoolSize::default()
                    .ty(vk::DescriptorType::COMBINED_IMAGE_SAMPLER)
                    .descriptor_count(target_count as u32),
                vk::DescriptorPoolSize::default()
                    .ty(vk::DescriptorType::STORAGE_BUFFER)
                    .descriptor_count(target_count as u32),
            ];
            self.desc_pool = d.create_descriptor_pool(
                &vk::DescriptorPoolCreateInfo::default()
                    .max_sets(target_count as u32)
                    .pool_sizes(&sizes),
                None,
            )?;

            self.cmd_pool = d.create_command_pool(
                &vk::CommandPoolCreateInfo::default()
                    .queue_family_index(self.queue_family)
                    .flags(vk::CommandPoolCreateFlags::RESET_COMMAND_BUFFER),
                None,
            )?;
            self.fence = d.create_fence(&vk::FenceCreateInfo::default(), None)?;
            self.queries = d.create_query_pool(
                &vk::QueryPoolCreateInfo::default()
                    .query_type(vk::QueryType::TIMESTAMP)
                    .query_count(2),
                None,
            )?;
        }
        Ok(())
    }

    fn find_memory_type(&self, bits: u32, want: vk::MemoryPropertyFlags) -> Option<u32> {
        (0..self.mem_props.memory_type_count).find(|&i| {
            bits & (1 << i) != 0 && self.mem_props.memory_types[i as usize].property_flags.contains(want)
        })
    }

    fn find_target_memory_type(&self, bits: u32) -> Option<u32> {
        // Adreno 750 (dma-coherent=NO) writes to DRAM while iris (dma-coherent=YES)
        // snoops CPU caches. Prefer HOST_CACHED (type 1) so DMA_BUF_SYNC_START|READ
        // / vkInvalidateMappedMemoryRanges invalidates stale CPU zero-page lines.
        let cached = (0..self.mem_props.memory_type_count).find(|&i| {
            if bits & (1 << i) == 0 {
                return false;
            }
            let flags = self.mem_props.memory_types[i as usize].property_flags;
            flags.contains(
                vk::MemoryPropertyFlags::DEVICE_LOCAL
                    | vk::MemoryPropertyFlags::HOST_VISIBLE
                    | vk::MemoryPropertyFlags::HOST_CACHED,
            )
        });
        cached.or_else(|| self.find_memory_type(bits, vk::MemoryPropertyFlags::DEVICE_LOCAL))
    }

    fn create_target(&self) -> Result<Target> {
        let d = &self.device;
        let handle = vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT;
        unsafe {
            let mut ext = vk::ExternalMemoryBufferCreateInfo::default().handle_types(handle);
            let buffer = d.create_buffer(
                &vk::BufferCreateInfo::default()
                    .size(self.layout.size as u64)
                    .usage(vk::BufferUsageFlags::STORAGE_BUFFER | vk::BufferUsageFlags::TRANSFER_SRC)
                    .push_next(&mut ext),
                None,
            )?;
            let req = d.get_buffer_memory_requirements(buffer);
            let ty = self
                .find_target_memory_type(req.memory_type_bits)
                .context("no DEVICE_LOCAL memory for NV12 target buffer")?;
            let ty_flags = self.mem_props.memory_types[ty as usize].property_flags;
            if self.targets.is_empty() {
                log::info!("NV12 DMA-BUF target memory type={ty} flags={ty_flags:?}");
            }
            let mut export = vk::ExportMemoryAllocateInfo::default().handle_types(handle);
            let mut dedicated = vk::MemoryDedicatedAllocateInfo::default().buffer(buffer);
            let memory = d.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(req.size)
                    .memory_type_index(ty)
                    .push_next(&mut export)
                    .push_next(&mut dedicated),
                None,
            )?;
            d.bind_buffer_memory(buffer, memory, 0)?;
            // Map target so vkInvalidateMappedMemoryRanges is spec-valid after GPU writes.
            let _ = d.map_memory(memory, 0, vk::WHOLE_SIZE, vk::MemoryMapFlags::empty())?;
            let fd = self
                .ext_fd
                .get_memory_fd(&vk::MemoryGetFdInfoKHR::default().memory(memory).handle_type(handle))?;

            let set = d.allocate_descriptor_sets(
                &vk::DescriptorSetAllocateInfo::default()
                    .descriptor_pool(self.desc_pool)
                    .set_layouts(&[self.set_layout]),
            )?[0];
            let cmd = d.allocate_command_buffers(
                &vk::CommandBufferAllocateInfo::default()
                    .command_pool(self.cmd_pool)
                    .level(vk::CommandBufferLevel::PRIMARY)
                    .command_buffer_count(1),
            )?[0];

            Ok(Target {
                buffer,
                memory,
                fd: OwnedFd::from_raw_fd(fd),
                set,
                cmd,
            })
        }
    }

    fn ensure_staging(&mut self, width: u32, height: u32, src_format: vk::Format) -> Result<()> {
        let format = match src_format {
            vk::Format::B8G8R8A8_UNORM | vk::Format::B8G8R8A8_SRGB => vk::Format::B8G8R8A8_UNORM,
            _ => vk::Format::R8G8B8A8_UNORM,
        };
        if let Some(s) = &self.staging {
            if s.width == width && s.height == height && s.format == format {
                return Ok(());
            }
        }
        if let Some(old) = self.staging.take() {
            unsafe {
                let _ = self.device.device_wait_idle();
                self.device.destroy_image_view(old.view, None);
                self.device.destroy_image(old.image, None);
                self.device.free_memory(old.memory, None);
            }
        }
        let d = &self.device;
        unsafe {
            let image = d.create_image(
                &vk::ImageCreateInfo::default()
                    .image_type(vk::ImageType::TYPE_2D)
                    .format(format)
                    .extent(vk::Extent3D { width, height, depth: 1 })
                    .mip_levels(1)
                    .array_layers(1)
                    .samples(vk::SampleCountFlags::TYPE_1)
                    .tiling(vk::ImageTiling::OPTIMAL)
                    .usage(vk::ImageUsageFlags::SAMPLED | vk::ImageUsageFlags::TRANSFER_DST)
                    .initial_layout(vk::ImageLayout::UNDEFINED),
                None,
            )?;
            let req = d.get_image_memory_requirements(image);
            let ty = self
                .find_memory_type(req.memory_type_bits, vk::MemoryPropertyFlags::DEVICE_LOCAL)
                .context("no memory for staging image")?;
            let memory = d.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(req.size)
                    .memory_type_index(ty),
                None,
            )?;
            d.bind_image_memory(image, memory, 0)?;
            let view = d.create_image_view(
                &vk::ImageViewCreateInfo::default()
                    .image(image)
                    .view_type(vk::ImageViewType::TYPE_2D)
                    .format(format)
                    .subresource_range(color_range()),
                None,
            )?;
            self.staging = Some(StagingSource {
                image,
                memory,
                view,
                format,
                width,
                height,
            });
        }
        Ok(())
    }

    fn update_descriptor(&self, set: vk::DescriptorSet, view: vk::ImageView, buffer: vk::Buffer) {
        let img = [vk::DescriptorImageInfo::default()
            .sampler(self.sampler)
            .image_view(view)
            .image_layout(vk::ImageLayout::GENERAL)];
        let buf = [vk::DescriptorBufferInfo::default().buffer(buffer).range(vk::WHOLE_SIZE)];
        let writes = [
            vk::WriteDescriptorSet::default()
                .dst_set(set)
                .dst_binding(0)
                .descriptor_type(vk::DescriptorType::COMBINED_IMAGE_SAMPLER)
                .image_info(&img),
            vk::WriteDescriptorSet::default()
                .dst_set(set)
                .dst_binding(1)
                .descriptor_type(vk::DescriptorType::STORAGE_BUFFER)
                .buffer_info(&buf),
        ];
        unsafe { self.device.update_descriptor_sets(&writes, &[]) };
    }

    /// Path A: Copy from SteamVR `IVROverlayView` image (`TRANSFER_SRC_OPTIMAL`)
    /// into our staging image, then run `rgba_to_nv12.comp` into `targets[target_index]`.
    #[allow(clippy::too_many_arguments)]
    pub fn convert_overlay_image(
        &mut self,
        src_image: vk::Image,
        src_format: vk::Format,
        origin: (i32, i32),
        src_w: u32,
        src_h: u32,
        flip_y: bool,
        target_index: usize,
    ) -> Result<Duration> {
        self.ensure_staging(src_w, src_h, src_format)?;
        let st = self.staging.as_ref().unwrap();
        let (st_image, st_view) = (st.image, st.view);
        let t = &self.targets[target_index];
        self.update_descriptor(t.set, st_view, t.buffer);

        let params = Params {
            out_size: [self.layout.width, self.layout.height],
            uv_min: [0.0, 0.0],
            uv_max: [1.0, 1.0],
            y_stride: self.layout.y_stride,
            uv_offset: self.layout.uv_offset,
            flags: if flip_y { 2 } else { 0 },
        };

        let d = &self.device;
        let cmd = t.cmd;
        let foreign = vk::QUEUE_FAMILY_FOREIGN_EXT;
        let ours = self.queue_family;
        unsafe {
            d.reset_command_buffer(cmd, vk::CommandBufferResetFlags::empty())?;
            d.begin_command_buffer(
                cmd,
                &vk::CommandBufferBeginInfo::default().flags(vk::CommandBufferUsageFlags::ONE_TIME_SUBMIT),
            )?;
            let to_dst = vk::ImageMemoryBarrier::default()
                .old_layout(vk::ImageLayout::UNDEFINED)
                .new_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL)
                .src_access_mask(vk::AccessFlags::SHADER_READ)
                .dst_access_mask(vk::AccessFlags::TRANSFER_WRITE)
                .image(st_image)
                .subresource_range(color_range());
            d.cmd_pipeline_barrier(
                cmd,
                vk::PipelineStageFlags::COMPUTE_SHADER,
                vk::PipelineStageFlags::TRANSFER,
                vk::DependencyFlags::empty(),
                &[],
                &[],
                &[to_dst],
            );
            let layers = vk::ImageSubresourceLayers {
                aspect_mask: vk::ImageAspectFlags::COLOR,
                mip_level: 0,
                base_array_layer: 0,
                layer_count: 1,
            };
            let region = vk::ImageCopy::default()
                .src_subresource(layers)
                .src_offset(vk::Offset3D {
                    x: origin.0,
                    y: origin.1,
                    z: 0,
                })
                .dst_subresource(layers)
                .extent(vk::Extent3D {
                    width: src_w,
                    height: src_h,
                    depth: 1,
                });
            d.cmd_copy_image(
                cmd,
                src_image,
                vk::ImageLayout::TRANSFER_SRC_OPTIMAL,
                st_image,
                vk::ImageLayout::TRANSFER_DST_OPTIMAL,
                &[region],
            );
            let to_general = vk::ImageMemoryBarrier::default()
                .old_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL)
                .new_layout(vk::ImageLayout::GENERAL)
                .src_access_mask(vk::AccessFlags::TRANSFER_WRITE)
                .dst_access_mask(vk::AccessFlags::SHADER_READ)
                .image(st_image)
                .subresource_range(color_range());
            let acq_buf = vk::BufferMemoryBarrier::default()
                .src_queue_family_index(foreign)
                .dst_queue_family_index(ours)
                .dst_access_mask(vk::AccessFlags::SHADER_WRITE)
                .buffer(t.buffer)
                .size(vk::WHOLE_SIZE);
            d.cmd_pipeline_barrier(
                cmd,
                vk::PipelineStageFlags::TRANSFER,
                vk::PipelineStageFlags::COMPUTE_SHADER,
                vk::DependencyFlags::empty(),
                &[],
                &[acq_buf],
                &[to_general],
            );

            self.record_dispatch(cmd, t.set, params);

            let flush_mem = vk::MemoryBarrier::default()
                .src_access_mask(vk::AccessFlags::SHADER_WRITE)
                .dst_access_mask(vk::AccessFlags::MEMORY_READ);
            let rel_buf = vk::BufferMemoryBarrier::default()
                .src_queue_family_index(ours)
                .dst_queue_family_index(foreign)
                .src_access_mask(vk::AccessFlags::SHADER_WRITE)
                .buffer(t.buffer)
                .size(vk::WHOLE_SIZE);
            d.cmd_pipeline_barrier(
                cmd,
                vk::PipelineStageFlags::COMPUTE_SHADER,
                vk::PipelineStageFlags::BOTTOM_OF_PIPE,
                vk::DependencyFlags::empty(),
                &[flush_mem],
                &[rel_buf],
                &[],
            );
            d.end_command_buffer(cmd)?;
        }
        let dt = self.submit_and_time(cmd)?;
        // Adreno 750 (3d00000.gpu) is dma-coherent=NO while iris (aa00000.video-codec)
        // is dma-coherent=YES and snoops CPU caches. Invalidate CPU cache lines after
        // GPU writes so iris reads fresh DRAM bytes instead of stale zeroed lines.
        let t = &self.targets[target_index];
        let range = [vk::MappedMemoryRange::default()
            .memory(t.memory)
            .offset(0)
            .size(vk::WHOLE_SIZE)];
        let _ = unsafe { self.device.invalidate_mapped_memory_ranges(&range) };
        let fd = t.fd.as_raw_fd();
        dma_buf_sync(fd, DMA_BUF_SYNC_START | DMA_BUF_SYNC_READ);
        dma_buf_sync(fd, DMA_BUF_SYNC_END | DMA_BUF_SYNC_READ);
        Ok(dt)
    }

    /// Path B: Import XComposite + DRI3 v1.2 DMA-BUF (incl. Adreno UBWC modifier)
    /// and convert directly into `targets[target_index]`.
    pub fn convert_dri3_dmabuf(&mut self, mut dmabuf: Dri3Dmabuf, target_index: usize) -> Result<Duration> {
        if dmabuf.planes.len() != 1 {
            bail!(
                "expected 1 DMA-BUF fd from DRI3, got {} (modifier {:#x})",
                dmabuf.planes.len(),
                dmabuf.modifier
            );
        }
        let plane = dmabuf.planes.remove(0);
        let format = vk::Format::B8G8R8A8_UNORM;
        let handle = vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT;
        let d = &self.device;

        let (image, memory, view) = unsafe {
            let planes = [vk::SubresourceLayout {
                offset: plane.offset as u64,
                size: 0,
                row_pitch: plane.stride as u64,
                array_pitch: 0,
                depth_pitch: 0,
            }];
            let mut mod_info = vk::ImageDrmFormatModifierExplicitCreateInfoEXT::default()
                .drm_format_modifier(dmabuf.modifier)
                .plane_layouts(&planes);
            let mut ext = vk::ExternalMemoryImageCreateInfo::default().handle_types(handle);
            let image = d
                .create_image(
                    &vk::ImageCreateInfo::default()
                        .image_type(vk::ImageType::TYPE_2D)
                        .format(format)
                        .extent(vk::Extent3D {
                            width: dmabuf.width,
                            height: dmabuf.height,
                            depth: 1,
                        })
                        .mip_levels(1)
                        .array_layers(1)
                        .samples(vk::SampleCountFlags::TYPE_1)
                        .tiling(vk::ImageTiling::DRM_FORMAT_MODIFIER_EXT)
                        .usage(vk::ImageUsageFlags::SAMPLED)
                        .sharing_mode(vk::SharingMode::EXCLUSIVE)
                        .initial_layout(vk::ImageLayout::UNDEFINED)
                        .push_next(&mut mod_info)
                        .push_next(&mut ext),
                    None,
                )
                .with_context(|| {
                    format!(
                        "creating Vulkan image for DRI3 {}x{} modifier {:#x}",
                        dmabuf.width, dmabuf.height, dmabuf.modifier
                    )
                })?;

            let mut fd_props = vk::MemoryFdPropertiesKHR::default();
            if let Err(e) = self
                .ext_fd
                .get_memory_fd_properties(handle, plane.fd.as_raw_fd(), &mut fd_props)
            {
                d.destroy_image(image, None);
                return Err(e).context("get_memory_fd_properties(DRI3 dmabuf)");
            }
            let req = d.get_image_memory_requirements(image);
            let Some(ty) = self.find_memory_type(req.memory_type_bits & fd_props.memory_type_bits, vk::MemoryPropertyFlags::empty())
            else {
                d.destroy_image(image, None);
                bail!("no compatible Vulkan memory type for DRI3 DMA-BUF");
            };

            let raw_fd = plane.fd.into_raw_fd();
            let mut import = vk::ImportMemoryFdInfoKHR::default().handle_type(handle).fd(raw_fd);
            let mut dedicated = vk::MemoryDedicatedAllocateInfo::default().image(image);
            let memory = match d.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(req.size)
                    .memory_type_index(ty)
                    .push_next(&mut import)
                    .push_next(&mut dedicated),
                None,
            ) {
                Ok(m) => m,
                Err(e) => {
                    libc::close(raw_fd);
                    d.destroy_image(image, None);
                    return Err(e).context("importing DRI3 DMA-BUF memory");
                }
            };
            if let Err(e) = d.bind_image_memory(image, memory, 0) {
                d.destroy_image(image, None);
                d.free_memory(memory, None);
                return Err(e).context("bind_image_memory(DRI3 dmabuf)");
            }
            let view = match d.create_image_view(
                &vk::ImageViewCreateInfo::default()
                    .image(image)
                    .view_type(vk::ImageViewType::TYPE_2D)
                    .format(format)
                    .subresource_range(color_range()),
                None,
            ) {
                Ok(v) => v,
                Err(e) => {
                    d.destroy_image(image, None);
                    d.free_memory(memory, None);
                    return Err(e).context("create_image_view(DRI3 dmabuf)");
                }
            };
            (image, memory, view)
        };

        let t = &self.targets[target_index];
        self.update_descriptor(t.set, view, t.buffer);
        let params = Params {
            out_size: [self.layout.width, self.layout.height],
            uv_min: [0.0, 0.0],
            uv_max: [1.0, 1.0],
            y_stride: self.layout.y_stride,
            uv_offset: self.layout.uv_offset,
            flags: 0,
        };

        let cmd = t.cmd;
        let foreign = vk::QUEUE_FAMILY_FOREIGN_EXT;
        let ours = self.queue_family;
        let res = (|| unsafe {
            d.reset_command_buffer(cmd, vk::CommandBufferResetFlags::empty())?;
            d.begin_command_buffer(
                cmd,
                &vk::CommandBufferBeginInfo::default().flags(vk::CommandBufferUsageFlags::ONE_TIME_SUBMIT),
            )?;
            let acq_img = vk::ImageMemoryBarrier::default()
                .src_queue_family_index(foreign)
                .dst_queue_family_index(ours)
                .old_layout(vk::ImageLayout::GENERAL)
                .new_layout(vk::ImageLayout::GENERAL)
                .dst_access_mask(vk::AccessFlags::SHADER_READ)
                .image(image)
                .subresource_range(color_range());
            let acq_buf = vk::BufferMemoryBarrier::default()
                .src_queue_family_index(foreign)
                .dst_queue_family_index(ours)
                .dst_access_mask(vk::AccessFlags::SHADER_WRITE)
                .buffer(t.buffer)
                .size(vk::WHOLE_SIZE);
            d.cmd_pipeline_barrier(
                cmd,
                vk::PipelineStageFlags::TOP_OF_PIPE,
                vk::PipelineStageFlags::COMPUTE_SHADER,
                vk::DependencyFlags::empty(),
                &[],
                &[acq_buf],
                &[acq_img],
            );

            self.record_dispatch(cmd, t.set, params);

            let flush_mem = vk::MemoryBarrier::default()
                .src_access_mask(vk::AccessFlags::SHADER_WRITE)
                .dst_access_mask(vk::AccessFlags::MEMORY_READ);
            let rel_img = vk::ImageMemoryBarrier::default()
                .src_queue_family_index(ours)
                .dst_queue_family_index(foreign)
                .old_layout(vk::ImageLayout::GENERAL)
                .new_layout(vk::ImageLayout::GENERAL)
                .src_access_mask(vk::AccessFlags::SHADER_READ)
                .image(image)
                .subresource_range(color_range());
            let rel_buf = vk::BufferMemoryBarrier::default()
                .src_queue_family_index(ours)
                .dst_queue_family_index(foreign)
                .src_access_mask(vk::AccessFlags::SHADER_WRITE)
                .buffer(t.buffer)
                .size(vk::WHOLE_SIZE);
            d.cmd_pipeline_barrier(
                cmd,
                vk::PipelineStageFlags::COMPUTE_SHADER,
                vk::PipelineStageFlags::BOTTOM_OF_PIPE,
                vk::DependencyFlags::empty(),
                &[flush_mem],
                &[rel_buf],
                &[rel_img],
            );
            d.end_command_buffer(cmd)?;
            let dt = self.submit_and_time(cmd)?;
            let t = &self.targets[target_index];
            let range = [vk::MappedMemoryRange::default()
                .memory(t.memory)
                .offset(0)
                .size(vk::WHOLE_SIZE)];
            let _ = self.device.invalidate_mapped_memory_ranges(&range);
            let fd = t.fd.as_raw_fd();
            dma_buf_sync(fd, DMA_BUF_SYNC_START | DMA_BUF_SYNC_READ);
            dma_buf_sync(fd, DMA_BUF_SYNC_END | DMA_BUF_SYNC_READ);
            Ok(dt)
        })();

        unsafe {
            d.destroy_image_view(view, None);
            d.destroy_image(image, None);
            d.free_memory(memory, None);
        }
        res
    }

    unsafe fn record_dispatch(&self, cmd: vk::CommandBuffer, set: vk::DescriptorSet, params: Params) {
        let d = &self.device;
        d.cmd_reset_query_pool(cmd, self.queries, 0, 2);
        d.cmd_bind_pipeline(cmd, vk::PipelineBindPoint::COMPUTE, self.pipeline);
        d.cmd_bind_descriptor_sets(cmd, vk::PipelineBindPoint::COMPUTE, self.pipeline_layout, 0, &[set], &[]);
        let bytes: [u8; std::mem::size_of::<Params>()] = std::mem::transmute(params);
        d.cmd_push_constants(cmd, self.pipeline_layout, vk::ShaderStageFlags::COMPUTE, 0, &bytes);
        let gx = (self.layout.width / 4).div_ceil(8);
        let gy = (self.layout.height / 2).div_ceil(8);
        d.cmd_write_timestamp(cmd, vk::PipelineStageFlags::TOP_OF_PIPE, self.queries, 0);
        d.cmd_dispatch(cmd, gx, gy, 1);
        d.cmd_write_timestamp(cmd, vk::PipelineStageFlags::BOTTOM_OF_PIPE, self.queries, 1);
    }

    fn submit_and_time(&self, cmd: vk::CommandBuffer) -> Result<Duration> {
        unsafe {
            self.device.queue_submit(
                self.queue,
                &[vk::SubmitInfo::default().command_buffers(&[cmd])],
                self.fence,
            )?;
            self.device.wait_for_fences(&[self.fence], true, 1_000_000_000)?;
            self.device.reset_fences(&[self.fence])?;
            let mut stamps = [0u64; 2];
            self.device
                .get_query_pool_results(self.queries, 0, &mut stamps, vk::QueryResultFlags::TYPE_64)?;
            let ns = stamps[1].saturating_sub(stamps[0]) as f64 * self.timestamp_ns;
            Ok(Duration::from_nanos(ns as u64))
        }
    }

    /// One-shot diagnostic readback of the luma plane in `targets[index]` to
    /// verify non-black pixels on frame 0 without altering target memory flags.
    pub fn sample_nv12_target_stats(&self, index: usize) -> Result<LumaStats> {
        let size = (self.layout.y_stride * self.layout.height) as u64;
        let d = &self.device;
        let t = &self.targets[index];
        unsafe {
            let host_buf = d.create_buffer(
                &vk::BufferCreateInfo::default()
                    .size(size)
                    .usage(vk::BufferUsageFlags::TRANSFER_DST),
                None,
            )?;
            let req = d.get_buffer_memory_requirements(host_buf);
            let ty = self
                .find_memory_type(
                    req.memory_type_bits,
                    vk::MemoryPropertyFlags::HOST_VISIBLE | vk::MemoryPropertyFlags::HOST_COHERENT,
                )
                .context("no HOST_VISIBLE memory for luma readback")?;
            let host_mem = d.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(req.size)
                    .memory_type_index(ty),
                None,
            )?;
            d.bind_buffer_memory(host_buf, host_mem, 0)?;

            let cmd = d.allocate_command_buffers(
                &vk::CommandBufferAllocateInfo::default()
                    .command_pool(self.cmd_pool)
                    .level(vk::CommandBufferLevel::PRIMARY)
                    .command_buffer_count(1),
            )?[0];
            d.begin_command_buffer(
                cmd,
                &vk::CommandBufferBeginInfo::default().flags(vk::CommandBufferUsageFlags::ONE_TIME_SUBMIT),
            )?;
            let acq = vk::BufferMemoryBarrier::default()
                .src_queue_family_index(vk::QUEUE_FAMILY_FOREIGN_EXT)
                .dst_queue_family_index(self.queue_family)
                .dst_access_mask(vk::AccessFlags::TRANSFER_READ)
                .buffer(t.buffer)
                .size(size);
            d.cmd_pipeline_barrier(
                cmd,
                vk::PipelineStageFlags::TOP_OF_PIPE,
                vk::PipelineStageFlags::TRANSFER,
                vk::DependencyFlags::empty(),
                &[],
                &[acq],
                &[],
            );
            d.cmd_copy_buffer(cmd, t.buffer, host_buf, &[vk::BufferCopy { src_offset: 0, dst_offset: 0, size }]);
            let rel = vk::BufferMemoryBarrier::default()
                .src_queue_family_index(self.queue_family)
                .dst_queue_family_index(vk::QUEUE_FAMILY_FOREIGN_EXT)
                .src_access_mask(vk::AccessFlags::TRANSFER_READ)
                .buffer(t.buffer)
                .size(size);
            d.cmd_pipeline_barrier(
                cmd,
                vk::PipelineStageFlags::TRANSFER,
                vk::PipelineStageFlags::BOTTOM_OF_PIPE,
                vk::DependencyFlags::empty(),
                &[],
                &[rel],
                &[],
            );
            d.end_command_buffer(cmd)?;
            d.queue_submit(self.queue, &[vk::SubmitInfo::default().command_buffers(&[cmd])], self.fence)?;
            d.wait_for_fences(&[self.fence], true, 1_000_000_000)?;
            d.reset_fences(&[self.fence])?;

            let ptr = d.map_memory(host_mem, 0, size, vk::MemoryMapFlags::empty())? as *const u8;
            let mut min_y = 255u8;
            let mut max_y = 0u8;
            let mut sum = 0u64;
            let mut nonzero = 0usize;
            let mut samples = 0usize;
            for y in (0..self.layout.height).step_by(4) {
                let row = (y * self.layout.y_stride) as usize;
                for x in (0..self.layout.width).step_by(4) {
                    let v = *ptr.add(row + x as usize);
                    if v > 16 {
                        nonzero += 1;
                    }
                    min_y = min_y.min(v);
                    max_y = max_y.max(v);
                    sum += v as u64;
                    samples += 1;
                }
            }
            d.unmap_memory(host_mem);
            d.free_command_buffers(self.cmd_pool, &[cmd]);
            d.destroy_buffer(host_buf, None);
            d.free_memory(host_mem, None);

            Ok(LumaStats {
                samples,
                nonzero_pct: if samples > 0 { 100.0 * nonzero as f32 / samples as f32 } else { 0.0 },
                min: min_y,
                max: max_y,
                mean: if samples > 0 { sum as f32 / samples as f32 } else { 0.0 },
            })
        }
    }
}

fn color_range() -> vk::ImageSubresourceRange {
    vk::ImageSubresourceRange {
        aspect_mask: vk::ImageAspectFlags::COLOR,
        base_mip_level: 0,
        level_count: 1,
        base_array_layer: 0,
        layer_count: 1,
    }
}

impl Drop for Gpu {
    fn drop(&mut self) {
        unsafe {
            let d = &self.device;
            let _ = d.device_wait_idle();
            if let Some(st) = self.staging.take() {
                d.destroy_image_view(st.view, None);
                d.destroy_image(st.image, None);
                d.free_memory(st.memory, None);
            }
            for t in self.targets.drain(..) {
                d.destroy_buffer(t.buffer, None);
                d.free_memory(t.memory, None);
            }
            d.destroy_query_pool(self.queries, None);
            d.destroy_fence(self.fence, None);
            d.destroy_command_pool(self.cmd_pool, None);
            d.destroy_descriptor_pool(self.desc_pool, None);
            d.destroy_sampler(self.sampler, None);
            d.destroy_pipeline(self.pipeline, None);
            d.destroy_pipeline_layout(self.pipeline_layout, None);
            d.destroy_descriptor_set_layout(self.set_layout, None);
            d.destroy_shader_module(self.shader, None);
            d.destroy_device(None);
            self.instance.destroy_instance(None);
        }
    }
}
