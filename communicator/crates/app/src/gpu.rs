//! The Vulkan side of an overlay: a device SteamVR accepts and the images overlay pixels are copied into. Ported from
//! `headset/vk_texture.cpp` of frame-perf-overlay.

use std::ffi::{c_void, CString};
use std::rc::Rc;

use anyhow::{anyhow, Context, Result};
use ash::vk::{self, Handle};
use comm_openvr::{Vr, VulkanImage};

const RGBA: vk::Format = vk::Format::R8G8B8A8_UNORM;
const BGRA: vk::Format = vk::Format::B8G8R8A8_UNORM;
const WAIT_NS: u64 = 1_000_000_000;

pub struct Gpu {
    // Declared first: the library stays loaded until the instance and device are destroyed in `drop`.
    _entry: ash::Entry,
    instance: ash::Instance,
    physical: vk::PhysicalDevice,
    device: ash::Device,
    queue: vk::Queue,
    family: u32,
    pool: vk::CommandPool,
}

/// The pixel order of what is uploaded.
#[derive(Clone, Copy, Debug)]
pub enum Pixels {
    /// Straight alpha.
    Rgba,
    /// Cairo's ARGB32 on a little-endian machine (premultiplied).
    Bgra,
}

/// The names SteamVR asks for that `available` has.
fn supported(wanted: Vec<String>, available: &[String]) -> Vec<CString> {
    wanted
        .into_iter()
        .filter(|name| {
            let found = available.contains(name);
            if !found {
                log::warn!("vulkan: no extension {name}");
            }
            found
        })
        .filter_map(|name| CString::new(name).ok())
        .collect()
}

fn names(properties: &[vk::ExtensionProperties]) -> Vec<String> {
    properties
        .iter()
        .filter_map(|p| p.extension_name_as_c_str().ok().map(|n| n.to_string_lossy().into_owned()))
        .collect()
}

impl Gpu {
    pub fn new(vr: &Vr) -> Result<Rc<Gpu>> {
        // SAFETY: loads the system's Vulkan loader.
        let entry = unsafe { ash::Entry::load() }.context("loading Vulkan")?;
        // SAFETY: (this function) every call passes objects created here, and structures that outlive the call.
        unsafe {
            let available = names(&entry.enumerate_instance_extension_properties(None)?);
            let extensions = supported(vr.vulkan_instance_extensions(), &available);
            let pointers: Vec<_> = extensions.iter().map(|e| e.as_ptr()).collect();
            let app =
                vk::ApplicationInfo::default().application_name(c"frame-communicator").api_version(vk::API_VERSION_1_1);
            let info = vk::InstanceCreateInfo::default().application_info(&app).enabled_extension_names(&pointers);
            let instance = entry.create_instance(&info, None).context("vkCreateInstance")?;
            match Self::device(vr, &instance) {
                Ok((physical, device, family, pool)) => {
                    let queue = device.get_device_queue(family, 0);
                    Ok(Rc::new(Gpu { _entry: entry, instance, physical, device, queue, family, pool }))
                }
                Err(error) => {
                    instance.destroy_instance(None);
                    Err(error)
                }
            }
        }
    }

    /// # Safety
    /// `instance` must be live.
    unsafe fn device(
        vr: &Vr,
        instance: &ash::Instance,
    ) -> Result<(vk::PhysicalDevice, ash::Device, u32, vk::CommandPool)> {
        // The GPU the headset is driven by, or the first.
        let output = vr.vulkan_output_device(instance.handle().as_raw() as *mut c_void);
        let physical = match output {
            0 => *instance.enumerate_physical_devices()?.first().context("no Vulkan GPU")?,
            handle => vk::PhysicalDevice::from_raw(handle),
        };
        let family = instance
            .get_physical_device_queue_family_properties(physical)
            .iter()
            .position(|f| f.queue_flags.contains(vk::QueueFlags::GRAPHICS))
            .context("no graphics queue")? as u32;
        let available = names(&instance.enumerate_device_extension_properties(physical)?);
        let wanted = vr.vulkan_device_extensions(physical.as_raw() as *mut c_void);
        let extensions = supported(wanted, &available);
        let pointers: Vec<_> = extensions.iter().map(|e| e.as_ptr()).collect();
        let priorities = [1.0];
        let queues = [vk::DeviceQueueCreateInfo::default().queue_family_index(family).queue_priorities(&priorities)];
        let info = vk::DeviceCreateInfo::default().queue_create_infos(&queues).enabled_extension_names(&pointers);
        let device = instance.create_device(physical, &info, None).context("vkCreateDevice")?;
        let pool_info = vk::CommandPoolCreateInfo::default()
            .flags(vk::CommandPoolCreateFlags::RESET_COMMAND_BUFFER)
            .queue_family_index(family);
        match device.create_command_pool(&pool_info, None) {
            Ok(pool) => Ok((physical, device, family, pool)),
            Err(error) => {
                device.destroy_device(None);
                Err(anyhow!("vkCreateCommandPool: {error}"))
            }
        }
    }

    fn memory_type(&self, bits: u32, wanted: vk::MemoryPropertyFlags) -> Result<u32> {
        // SAFETY: the physical device belongs to the instance.
        let memory = unsafe { self.instance.get_physical_device_memory_properties(self.physical) };
        memory.memory_types[..memory.memory_type_count as usize]
            .iter()
            .enumerate()
            .find(|(i, t)| bits & (1 << i) != 0 && t.property_flags.contains(wanted))
            .map(|(i, _)| i as u32)
            .context("no suitable GPU memory")
    }
}

impl Drop for Gpu {
    fn drop(&mut self) {
        // SAFETY: every texture holds an `Rc` of this, so none is left.
        unsafe {
            let _ = self.device.device_wait_idle();
            self.device.destroy_command_pool(self.pool, None);
            self.device.destroy_device(None);
            self.instance.destroy_instance(None);
        }
    }
}

/// The two images of one overlay, filled in turn so SteamVR never reads the one being written.
pub struct Texture {
    gpu: Rc<Gpu>,
    images: [vk::Image; 2],
    memory: [vk::DeviceMemory; 2],
    used: [bool; 2],
    next: usize,
    staging: vk::Buffer,
    staging_memory: vk::DeviceMemory,
    mapped: *mut u8,
    command: vk::CommandBuffer,
    fence: vk::Fence,
    format: vk::Format,
    pub width: u32,
    pub height: u32,
}

impl Texture {
    pub fn new(gpu: &Rc<Gpu>, width: u32, height: u32, pixels: Pixels) -> Result<Texture> {
        let format = match pixels {
            Pixels::Rgba => RGBA,
            Pixels::Bgra => BGRA,
        };
        // Everything starts null, so `drop` can clean up after a failure part way.
        let mut texture = Texture {
            gpu: gpu.clone(),
            images: [vk::Image::null(); 2],
            memory: [vk::DeviceMemory::null(); 2],
            used: [false; 2],
            next: 0,
            staging: vk::Buffer::null(),
            staging_memory: vk::DeviceMemory::null(),
            mapped: std::ptr::null_mut(),
            command: vk::CommandBuffer::null(),
            fence: vk::Fence::null(),
            format,
            width,
            height,
        };
        texture.create()?;
        Ok(texture)
    }

    fn create(&mut self) -> Result<()> {
        let gpu = self.gpu.clone();
        let device = &gpu.device;
        let info = vk::ImageCreateInfo::default()
            .image_type(vk::ImageType::TYPE_2D)
            .format(self.format)
            .extent(vk::Extent3D { width: self.width, height: self.height, depth: 1 })
            .mip_levels(1)
            .array_layers(1)
            .samples(vk::SampleCountFlags::TYPE_1)
            .tiling(vk::ImageTiling::OPTIMAL)
            .usage(vk::ImageUsageFlags::TRANSFER_DST | vk::ImageUsageFlags::TRANSFER_SRC | vk::ImageUsageFlags::SAMPLED)
            .initial_layout(vk::ImageLayout::UNDEFINED);
        // SAFETY: (this function) objects of one live device, each bound to memory of the size it asks for.
        unsafe {
            for i in 0..2 {
                self.images[i] = device.create_image(&info, None).context("vkCreateImage")?;
                let needs = device.get_image_memory_requirements(self.images[i]);
                let kind = gpu.memory_type(needs.memory_type_bits, vk::MemoryPropertyFlags::DEVICE_LOCAL)?;
                let alloc = vk::MemoryAllocateInfo::default().allocation_size(needs.size).memory_type_index(kind);
                self.memory[i] = device.allocate_memory(&alloc, None).context("image memory")?;
                device.bind_image_memory(self.images[i], self.memory[i], 0)?;
            }
            let buffer = vk::BufferCreateInfo::default().size(self.bytes()).usage(vk::BufferUsageFlags::TRANSFER_SRC);
            self.staging = device.create_buffer(&buffer, None).context("vkCreateBuffer")?;
            let needs = device.get_buffer_memory_requirements(self.staging);
            let visible = vk::MemoryPropertyFlags::HOST_VISIBLE | vk::MemoryPropertyFlags::HOST_COHERENT;
            let kind = gpu.memory_type(needs.memory_type_bits, visible)?;
            let alloc = vk::MemoryAllocateInfo::default().allocation_size(needs.size).memory_type_index(kind);
            self.staging_memory = device.allocate_memory(&alloc, None).context("staging memory")?;
            device.bind_buffer_memory(self.staging, self.staging_memory, 0)?;
            let mapped = device.map_memory(self.staging_memory, 0, self.bytes(), vk::MemoryMapFlags::empty())?;
            self.mapped = mapped.cast();
            let commands = vk::CommandBufferAllocateInfo::default()
                .command_pool(gpu.pool)
                .level(vk::CommandBufferLevel::PRIMARY)
                .command_buffer_count(1);
            self.command = device.allocate_command_buffers(&commands)?[0];
            self.fence = device.create_fence(&vk::FenceCreateInfo::default(), None)?;
        }
        Ok(())
    }

    fn bytes(&self) -> vk::DeviceSize {
        vk::DeviceSize::from(self.width) * vk::DeviceSize::from(self.height) * 4
    }

    /// Copies `pixels` (rows without padding) into the next image and waits for it. The image is ready to hand to
    /// SteamVR and stays untouched until the call after the next.
    pub fn upload(&mut self, pixels: &[u8]) -> Result<VulkanImage> {
        anyhow::ensure!(pixels.len() as u64 == self.bytes(), "the picture is not {}x{}", self.width, self.height);
        let index = self.next;
        self.next = 1 - self.next;
        let image = self.images[index];
        let gpu = &self.gpu;
        let device = &gpu.device;
        let range = vk::ImageSubresourceRange {
            aspect_mask: vk::ImageAspectFlags::COLOR,
            base_mip_level: 0,
            level_count: 1,
            base_array_layer: 0,
            layer_count: 1,
        };
        let barrier = vk::ImageMemoryBarrier::default()
            .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
            .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
            .image(image)
            .subresource_range(range);
        let before = if self.used[index] {
            (vk::AccessFlags::TRANSFER_READ, vk::ImageLayout::TRANSFER_SRC_OPTIMAL)
        } else {
            (vk::AccessFlags::empty(), vk::ImageLayout::UNDEFINED)
        };
        let to_write = barrier
            .src_access_mask(before.0)
            .dst_access_mask(vk::AccessFlags::TRANSFER_WRITE)
            .old_layout(before.1)
            .new_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL);
        // OpenVR takes textures in TRANSFER_SRC_OPTIMAL.
        let to_read = barrier
            .src_access_mask(vk::AccessFlags::TRANSFER_WRITE)
            .dst_access_mask(vk::AccessFlags::TRANSFER_READ | vk::AccessFlags::SHADER_READ)
            .old_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL)
            .new_layout(vk::ImageLayout::TRANSFER_SRC_OPTIMAL);
        let region = vk::BufferImageCopy::default()
            .image_subresource(vk::ImageSubresourceLayers {
                aspect_mask: vk::ImageAspectFlags::COLOR,
                mip_level: 0,
                base_array_layer: 0,
                layer_count: 1,
            })
            .image_extent(vk::Extent3D { width: self.width, height: self.height, depth: 1 });
        // SAFETY: the mapped staging buffer holds `bytes()` bytes, and nothing reads it between uploads (the fence).
        unsafe {
            std::ptr::copy_nonoverlapping(pixels.as_ptr(), self.mapped, pixels.len());
            device.reset_command_buffer(self.command, vk::CommandBufferResetFlags::empty())?;
            let begin = vk::CommandBufferBeginInfo::default().flags(vk::CommandBufferUsageFlags::ONE_TIME_SUBMIT);
            device.begin_command_buffer(self.command, &begin)?;
            let all = vk::PipelineStageFlags::ALL_COMMANDS;
            let transfer = vk::PipelineStageFlags::TRANSFER;
            let none = vk::DependencyFlags::empty();
            device.cmd_pipeline_barrier(self.command, all, transfer, none, &[], &[], &[to_write]);
            device.cmd_copy_buffer_to_image(
                self.command,
                self.staging,
                image,
                vk::ImageLayout::TRANSFER_DST_OPTIMAL,
                &[region],
            );
            device.cmd_pipeline_barrier(self.command, transfer, all, none, &[], &[], &[to_read]);
            device.end_command_buffer(self.command)?;
            device.reset_fences(&[self.fence])?;
            let commands = [self.command];
            let submit = vk::SubmitInfo::default().command_buffers(&commands);
            device.queue_submit(gpu.queue, &[submit], self.fence).context("vkQueueSubmit")?;
            device.wait_for_fences(&[self.fence], true, WAIT_NS).context("vkWaitForFences")?;
        }
        self.used[index] = true;
        Ok(VulkanImage {
            image: image.as_raw(),
            device: device.handle().as_raw() as *mut c_void,
            physical_device: gpu.physical.as_raw() as *mut c_void,
            instance: gpu.instance.handle().as_raw() as *mut c_void,
            queue: gpu.queue.as_raw() as *mut c_void,
            queue_family: gpu.family,
            width: self.width,
            height: self.height,
            format: self.format.as_raw() as u32,
        })
    }
}

impl Drop for Texture {
    fn drop(&mut self) {
        let device = &self.gpu.device;
        // SAFETY: destroying a null handle does nothing, and the GPU is idle after the wait.
        unsafe {
            let _ = device.device_wait_idle();
            device.destroy_fence(self.fence, None);
            if self.command != vk::CommandBuffer::null() {
                device.free_command_buffers(self.gpu.pool, &[self.command]);
            }
            // Freeing mapped memory unmaps it.
            device.destroy_buffer(self.staging, None);
            device.free_memory(self.staging_memory, None);
            for i in 0..2 {
                device.destroy_image(self.images[i], None);
                device.free_memory(self.memory[i], None);
            }
        }
    }
}
