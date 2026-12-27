//! Vulkan 1.2 multiview 4x MSAA tile-resolved renderer for Steam Frame:
//! - Baked 1024x1024 cubemap skies (all 7 heavy backdrops) + live cheap Night Void
//! - Anti-aliased procedural floor + grid
//! - Lit unit box/sphere/cylinder primitive pass (opaque + alpha-blended)
//! - Depth-writing alpha=0 punch-through quad for OpenXR Quad underlay video

use std::io::Cursor;

use anyhow::{Context, Result};
use ash::vk;
use glam::{Mat4, Quat, Vec3};
use vr_lobby_avatar::{PrimitiveKind, RenderPrimitive};

use crate::backdrops::{BackdropDef, DEFAULT_BACKDROP_ID, find_backdrop};

const SKY_VERT_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/sky.vert.spv"));
const SKY_VOID_FRAG_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/sky_void.frag.spv"));
const SKY_CUBE_FRAG_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/sky_cube.frag.spv"));
const SKY_BAKE_VERT_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/sky_bake.vert.spv"));
const SKY_BAKE_FRAG_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/sky_bake.frag.spv"));
const FLOOR_VERT_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/floor.vert.spv"));
const FLOOR_FRAG_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/floor.frag.spv"));
const MESH_VERT_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/mesh.vert.spv"));
const MESH_FRAG_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/mesh.frag.spv"));
const PUNCH_FRAG_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/punch.frag.spv"));

const CUBE_SIZE: u32 = 1024;
const MSAA_SAMPLES: vk::SampleCountFlags = vk::SampleCountFlags::TYPE_4;

#[repr(C)]
#[derive(Clone, Copy)]
struct Vertex {
    pos: [f32; 3],
    normal: [f32; 3],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct SkyPc {
    inv_vp: [[[f32; 4]; 4]; 2],
    time: f32,
    pad: [i32; 3],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct BakePc {
    face: i32,
    backdrop_id: i32,
    time: f32,
    pad: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct FloorPc {
    vp: [[[f32; 4]; 4]; 2],
    floor_color: [f32; 4],
    grid_center_color: [f32; 4],
    grid_color: [f32; 4],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct MeshPc {
    mvp: [[[f32; 4]; 4]; 2],
    model: [[f32; 4]; 4],
    color: [f32; 4],
}

struct MeshRange {
    first_vertex: u32,
    vertex_count: u32,
}

pub struct VkRenderer {
    device: ash::Device,
    queue: vk::Queue,
    width: u32,
    height: u32,
    has_depth_resolve: bool,

    render_pass: vk::RenderPass,
    msaa_color_img: vk::Image,
    msaa_color_mem: vk::DeviceMemory,
    msaa_color_view: vk::ImageView,
    msaa_depth_img: vk::Image,
    msaa_depth_mem: vk::DeviceMemory,
    msaa_depth_view: vk::ImageView,

    color_views: Vec<vk::ImageView>,
    depth_views: Vec<vk::ImageView>,
    framebuffers: Vec<vk::Framebuffer>,

    cmd_pool: vk::CommandPool,
    cmd_buf: vk::CommandBuffer,
    fence: vk::Fence,

    // Baked cubemap
    bake_rp: vk::RenderPass,
    bake_pipe_layout: vk::PipelineLayout,
    bake_pipe: vk::Pipeline,
    cube_img: vk::Image,
    cube_mem: vk::DeviceMemory,
    cube_view: vk::ImageView,
    cube_face_views: [vk::ImageView; 6],
    cube_fbs: [vk::Framebuffer; 6],
    cube_sampler: vk::Sampler,
    cube_desc_pool: vk::DescriptorPool,
    cube_set_layout: vk::DescriptorSetLayout,
    cube_set: vk::DescriptorSet,
    baked_id: i32,

    // Scene pipelines
    sky_layout: vk::PipelineLayout,
    sky_void_pipe: vk::Pipeline,
    sky_cube_pipe: vk::Pipeline,
    floor_layout: vk::PipelineLayout,
    floor_pipe: vk::Pipeline,
    mesh_layout: vk::PipelineLayout,
    mesh_opaque_pipe: vk::Pipeline,
    mesh_alpha_pipe: vk::Pipeline,
    punch_pipe: vk::Pipeline,

    // Shared unit geometry VBO
    vbo: vk::Buffer,
    vbo_mem: vk::DeviceMemory,
    box_range: MeshRange,
    sphere_range: MeshRange,
    cyl_range: MeshRange,
    quad_range: MeshRange,

    current_backdrop: &'static BackdropDef,
}

fn load_shader(device: &ash::Device, spv: &[u8]) -> Result<vk::ShaderModule> {
    let code = ash::util::read_spv(&mut Cursor::new(spv))?;
    Ok(unsafe {
        device.create_shader_module(&vk::ShaderModuleCreateInfo::default().code(&code), None)?
    })
}

fn push_tri(verts: &mut Vec<Vertex>, a: Vec3, b: Vec3, c: Vec3, n: Vec3) {
    verts.push(Vertex { pos: a.to_array(), normal: n.to_array() });
    verts.push(Vertex { pos: b.to_array(), normal: n.to_array() });
    verts.push(Vertex { pos: c.to_array(), normal: n.to_array() });
}

fn build_unit_geometry() -> (Vec<Vertex>, MeshRange, MeshRange, MeshRange, MeshRange) {
    let mut verts = Vec::with_capacity(2048);

    // 1. Unit box [-0.5, +0.5]
    let box_start = verts.len() as u32;
    let faces = [
        ([0.0, 0.0, 1.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]),
        ([0.0, 0.0, -1.0], [-1.0, 0.0, 0.0], [0.0, 1.0, 0.0]),
        ([1.0, 0.0, 0.0], [0.0, 0.0, -1.0], [0.0, 1.0, 0.0]),
        ([-1.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, 1.0, 0.0]),
        ([0.0, 1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, -1.0]),
        ([0.0, -1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]),
    ];
    for (n, u, v) in faces {
        let nv = Vec3::from_array(n);
        let uv = Vec3::from_array(u) * 0.5;
        let vv = Vec3::from_array(v) * 0.5;
        let c = nv * 0.5;
        let p00 = c - uv - vv;
        let p10 = c + uv - vv;
        let p11 = c + uv + vv;
        let p01 = c - uv + vv;
        push_tri(&mut verts, p00, p10, p11, nv);
        push_tri(&mut verts, p00, p11, p01, nv);
    }
    let box_range = MeshRange {
        first_vertex: box_start,
        vertex_count: verts.len() as u32 - box_start,
    };

    // 2. Unit UV sphere (diameter 1.0, radius 0.5)
    let sph_start = verts.len() as u32;
    let stacks = 8;
    let slices = 12;
    for i in 0..stacks {
        let t0 = std::f32::consts::PI * (i as f32 / stacks as f32);
        let t1 = std::f32::consts::PI * ((i + 1) as f32 / stacks as f32);
        for j in 0..slices {
            let p0 = 2.0 * std::f32::consts::PI * (j as f32 / slices as f32);
            let p1 = 2.0 * std::f32::consts::PI * ((j + 1) as f32 / slices as f32);
            let pt = |t: f32, p: f32| {
                let n = Vec3::new(t.sin() * p.cos(), t.cos(), t.sin() * p.sin());
                (n * 0.5, n)
            };
            let (v00, n00) = pt(t0, p0);
            let (v10, n10) = pt(t1, p0);
            let (v11, n11) = pt(t1, p1);
            let (v01, n01) = pt(t0, p1);
            verts.push(Vertex { pos: v00.to_array(), normal: n00.to_array() });
            verts.push(Vertex { pos: v10.to_array(), normal: n10.to_array() });
            verts.push(Vertex { pos: v11.to_array(), normal: n11.to_array() });
            verts.push(Vertex { pos: v00.to_array(), normal: n00.to_array() });
            verts.push(Vertex { pos: v11.to_array(), normal: n11.to_array() });
            verts.push(Vertex { pos: v01.to_array(), normal: n01.to_array() });
        }
    }
    let sphere_range = MeshRange {
        first_vertex: sph_start,
        vertex_count: verts.len() as u32 - sph_start,
    };

    // 3. Unit cylinder (diameter 1.0, height 1.0 along +Y)
    let cyl_start = verts.len() as u32;
    let segs = 10;
    for j in 0..segs {
        let a0 = 2.0 * std::f32::consts::PI * (j as f32 / segs as f32);
        let a1 = 2.0 * std::f32::consts::PI * ((j + 1) as f32 / segs as f32);
        let n0 = Vec3::new(a0.cos(), 0.0, a0.sin());
        let n1 = Vec3::new(a1.cos(), 0.0, a1.sin());
        let b0 = n0 * 0.5 + Vec3::new(0.0, -0.5, 0.0);
        let t0 = n0 * 0.5 + Vec3::new(0.0, 0.5, 0.0);
        let b1 = n1 * 0.5 + Vec3::new(0.0, -0.5, 0.0);
        let t1 = n1 * 0.5 + Vec3::new(0.0, 0.5, 0.0);
        verts.push(Vertex { pos: b0.to_array(), normal: n0.to_array() });
        verts.push(Vertex { pos: b1.to_array(), normal: n1.to_array() });
        verts.push(Vertex { pos: t1.to_array(), normal: n1.to_array() });
        verts.push(Vertex { pos: b0.to_array(), normal: n0.to_array() });
        verts.push(Vertex { pos: t1.to_array(), normal: n1.to_array() });
        verts.push(Vertex { pos: t0.to_array(), normal: n0.to_array() });
    }
    let cyl_range = MeshRange {
        first_vertex: cyl_start,
        vertex_count: verts.len() as u32 - cyl_start,
    };

    // 4. Unit quad facing +Z ([-0.5,+0.5])
    let quad_start = verts.len() as u32;
    let qn = Vec3::Z;
    push_tri(&mut verts, Vec3::new(-0.5, -0.5, 0.0), Vec3::new(0.5, -0.5, 0.0), Vec3::new(0.5, 0.5, 0.0), qn);
    push_tri(&mut verts, Vec3::new(-0.5, -0.5, 0.0), Vec3::new(0.5, 0.5, 0.0), Vec3::new(-0.5, 0.5, 0.0), qn);
    let quad_range = MeshRange {
        first_vertex: quad_start,
        vertex_count: verts.len() as u32 - quad_start,
    };

    (verts, box_range, sphere_range, cyl_range, quad_range)
}

impl VkRenderer {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        mem_props: &vk::PhysicalDeviceMemoryProperties,
        device: ash::Device,
        queue: vk::Queue,
        queue_family: u32,
        width: u32,
        height: u32,
        color_images: &[vk::Image],
        depth_images: &[vk::Image],
        initial_backdrop: &str,
    ) -> Result<Self> {
        let find_mem = |bits: u32, flags: vk::MemoryPropertyFlags| -> Option<u32> {
            (0..mem_props.memory_type_count).find(|&i| {
                (bits & (1 << i)) != 0
                    && mem_props.memory_types[i as usize]
                        .property_flags
                        .contains(flags)
            })
        };
        let has_depth_resolve = !depth_images.is_empty();

        // Multiview 4x MSAA RenderPass2 (resolves color & optionally depth in tile memory).
        let view_mask = [0b11u32];

        let mut attachments = vec![
            // 0: transient 4x MSAA color
            vk::AttachmentDescription2::default()
                .format(vk::Format::R8G8B8A8_SRGB)
                .samples(MSAA_SAMPLES)
                .load_op(vk::AttachmentLoadOp::CLEAR)
                .store_op(vk::AttachmentStoreOp::DONT_CARE)
                .initial_layout(vk::ImageLayout::UNDEFINED)
                .final_layout(vk::ImageLayout::COLOR_ATTACHMENT_OPTIMAL),
            // 1: resolve target (OpenXR color swapchain array_size=2)
            vk::AttachmentDescription2::default()
                .format(vk::Format::R8G8B8A8_SRGB)
                .samples(vk::SampleCountFlags::TYPE_1)
                .load_op(vk::AttachmentLoadOp::DONT_CARE)
                .store_op(vk::AttachmentStoreOp::STORE)
                .initial_layout(vk::ImageLayout::UNDEFINED)
                .final_layout(vk::ImageLayout::COLOR_ATTACHMENT_OPTIMAL),
            // 2: transient 4x MSAA depth
            vk::AttachmentDescription2::default()
                .format(vk::Format::D32_SFLOAT)
                .samples(MSAA_SAMPLES)
                .load_op(vk::AttachmentLoadOp::CLEAR)
                .store_op(vk::AttachmentStoreOp::DONT_CARE)
                .initial_layout(vk::ImageLayout::UNDEFINED)
                .final_layout(vk::ImageLayout::DEPTH_STENCIL_ATTACHMENT_OPTIMAL),
        ];
        if has_depth_resolve {
            attachments.push(
                // 3: resolved depth (OpenXR depth swapchain array_size=2)
                vk::AttachmentDescription2::default()
                    .format(vk::Format::D32_SFLOAT)
                    .samples(vk::SampleCountFlags::TYPE_1)
                    .load_op(vk::AttachmentLoadOp::DONT_CARE)
                    .store_op(vk::AttachmentStoreOp::STORE)
                    .initial_layout(vk::ImageLayout::UNDEFINED)
                    .final_layout(vk::ImageLayout::DEPTH_STENCIL_ATTACHMENT_OPTIMAL),
            );
        }

        let color_ref = [vk::AttachmentReference2::default()
            .attachment(0)
            .layout(vk::ImageLayout::COLOR_ATTACHMENT_OPTIMAL)];
        let resolve_ref = [vk::AttachmentReference2::default()
            .attachment(1)
            .layout(vk::ImageLayout::COLOR_ATTACHMENT_OPTIMAL)];
        let depth_ref = vk::AttachmentReference2::default()
            .attachment(2)
            .layout(vk::ImageLayout::DEPTH_STENCIL_ATTACHMENT_OPTIMAL);
        let depth_resolve_ref = vk::AttachmentReference2::default()
            .attachment(3)
            .layout(vk::ImageLayout::DEPTH_STENCIL_ATTACHMENT_OPTIMAL);

        let mut ds_resolve = vk::SubpassDescriptionDepthStencilResolve::default()
            .depth_resolve_mode(vk::ResolveModeFlags::SAMPLE_ZERO)
            .depth_stencil_resolve_attachment(&depth_resolve_ref);

        let mut subpass = vk::SubpassDescription2::default()
            .pipeline_bind_point(vk::PipelineBindPoint::GRAPHICS)
            .view_mask(0b11)
            .color_attachments(&color_ref)
            .resolve_attachments(&resolve_ref)
            .depth_stencil_attachment(&depth_ref);
        if has_depth_resolve {
            subpass = subpass.push_next(&mut ds_resolve);
        }
        let subpasses = [subpass];
        let rp_ci = vk::RenderPassCreateInfo2::default()
            .attachments(&attachments)
            .subpasses(&subpasses)
            .correlated_view_masks(&view_mask);
        let render_pass = unsafe { device.create_render_pass2(&rp_ci, None) }
            .context("creating multiview 4x MSAA render pass")?;

        // Transient 4x MSAA color & depth images (2 array layers).
        let create_arr_img = |format: vk::Format,
                              samples: vk::SampleCountFlags,
                              usage: vk::ImageUsageFlags,
                              aspect: vk::ImageAspectFlags|
         -> Result<(vk::Image, vk::DeviceMemory, vk::ImageView)> {
            let img = unsafe {
                device.create_image(
                    &vk::ImageCreateInfo::default()
                        .image_type(vk::ImageType::TYPE_2D)
                        .format(format)
                        .extent(vk::Extent3D { width, height, depth: 1 })
                        .mip_levels(1)
                        .array_layers(2)
                        .samples(samples)
                        .tiling(vk::ImageTiling::OPTIMAL)
                        .usage(usage),
                    None,
                )?
            };
            let req = unsafe { device.get_image_memory_requirements(img) };
            let mt = find_mem(req.memory_type_bits, vk::MemoryPropertyFlags::DEVICE_LOCAL)
                .context("no device-local memory for MSAA attachment")?;
            let mem = unsafe {
                device.allocate_memory(
                    &vk::MemoryAllocateInfo::default()
                        .allocation_size(req.size)
                        .memory_type_index(mt),
                    None,
                )?
            };
            unsafe { device.bind_image_memory(img, mem, 0)? };
            let view = unsafe {
                device.create_image_view(
                    &vk::ImageViewCreateInfo::default()
                        .image(img)
                        .view_type(vk::ImageViewType::TYPE_2D_ARRAY)
                        .format(format)
                        .subresource_range(vk::ImageSubresourceRange {
                            aspect_mask: aspect,
                            base_mip_level: 0,
                            level_count: 1,
                            base_array_layer: 0,
                            layer_count: 2,
                        }),
                    None,
                )?
            };
            Ok((img, mem, view))
        };

        let (msaa_color_img, msaa_color_mem, msaa_color_view) = create_arr_img(
            vk::Format::R8G8B8A8_SRGB,
            MSAA_SAMPLES,
            vk::ImageUsageFlags::COLOR_ATTACHMENT | vk::ImageUsageFlags::TRANSIENT_ATTACHMENT,
            vk::ImageAspectFlags::COLOR,
        )?;
        let (msaa_depth_img, msaa_depth_mem, msaa_depth_view) = create_arr_img(
            vk::Format::D32_SFLOAT,
            MSAA_SAMPLES,
            vk::ImageUsageFlags::DEPTH_STENCIL_ATTACHMENT
                | vk::ImageUsageFlags::TRANSIENT_ATTACHMENT,
            vk::ImageAspectFlags::DEPTH,
        )?;

        let color_views: Vec<vk::ImageView> = color_images
            .iter()
            .map(|&img| unsafe {
                device.create_image_view(
                    &vk::ImageViewCreateInfo::default()
                        .image(img)
                        .view_type(vk::ImageViewType::TYPE_2D_ARRAY)
                        .format(vk::Format::R8G8B8A8_SRGB)
                        .subresource_range(vk::ImageSubresourceRange {
                            aspect_mask: vk::ImageAspectFlags::COLOR,
                            base_mip_level: 0,
                            level_count: 1,
                            base_array_layer: 0,
                            layer_count: 2,
                        }),
                    None,
                )
            })
            .collect::<std::result::Result<_, _>>()?;

        let depth_views: Vec<vk::ImageView> = depth_images
            .iter()
            .map(|&img| unsafe {
                device.create_image_view(
                    &vk::ImageViewCreateInfo::default()
                        .image(img)
                        .view_type(vk::ImageViewType::TYPE_2D_ARRAY)
                        .format(vk::Format::D32_SFLOAT)
                        .subresource_range(vk::ImageSubresourceRange {
                            aspect_mask: vk::ImageAspectFlags::DEPTH,
                            base_mip_level: 0,
                            level_count: 1,
                            base_array_layer: 0,
                            layer_count: 2,
                        }),
                    None,
                )
            })
            .collect::<std::result::Result<_, _>>()?;

        let mut framebuffers = Vec::with_capacity(color_views.len());
        for (i, &cv) in color_views.iter().enumerate() {
            let mut atts = vec![msaa_color_view, cv, msaa_depth_view];
            if has_depth_resolve {
                atts.push(depth_views[i.min(depth_views.len() - 1)]);
            }
            let fb = unsafe {
                device.create_framebuffer(
                    &vk::FramebufferCreateInfo::default()
                        .render_pass(render_pass)
                        .attachments(&atts)
                        .width(width)
                        .height(height)
                        .layers(1),
                    None,
                )?
            };
            framebuffers.push(fb);
        }

        let cmd_pool = unsafe {
            device.create_command_pool(
                &vk::CommandPoolCreateInfo::default()
                    .queue_family_index(queue_family)
                    .flags(vk::CommandPoolCreateFlags::RESET_COMMAND_BUFFER),
                None,
            )?
        };
        let cmd_buf = unsafe {
            device.allocate_command_buffers(
                &vk::CommandBufferAllocateInfo::default()
                    .command_pool(cmd_pool)
                    .level(vk::CommandBufferLevel::PRIMARY)
                    .command_buffer_count(1),
            )?[0]
        };
        let fence = unsafe { device.create_fence(&vk::FenceCreateInfo::default(), None)? };

        // Cubemap baker setup (1024x1024 RGBA8_SRGB, 6 faces).
        let cube_img = unsafe {
            device.create_image(
                &vk::ImageCreateInfo::default()
                    .flags(vk::ImageCreateFlags::CUBE_COMPATIBLE)
                    .image_type(vk::ImageType::TYPE_2D)
                    .format(vk::Format::R8G8B8A8_SRGB)
                    .extent(vk::Extent3D { width: CUBE_SIZE, height: CUBE_SIZE, depth: 1 })
                    .mip_levels(1)
                    .array_layers(6)
                    .samples(vk::SampleCountFlags::TYPE_1)
                    .tiling(vk::ImageTiling::OPTIMAL)
                    .usage(vk::ImageUsageFlags::COLOR_ATTACHMENT | vk::ImageUsageFlags::SAMPLED),
                None,
            )?
        };
        let cube_req = unsafe { device.get_image_memory_requirements(cube_img) };
        let cube_mt = find_mem(cube_req.memory_type_bits, vk::MemoryPropertyFlags::DEVICE_LOCAL)
            .context("no memory for sky cubemap")?;
        let cube_mem = unsafe {
            device.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(cube_req.size)
                    .memory_type_index(cube_mt),
                None,
            )?
        };
        unsafe { device.bind_image_memory(cube_img, cube_mem, 0)? };

        let cube_view = unsafe {
            device.create_image_view(
                &vk::ImageViewCreateInfo::default()
                    .image(cube_img)
                    .view_type(vk::ImageViewType::CUBE)
                    .format(vk::Format::R8G8B8A8_SRGB)
                    .subresource_range(vk::ImageSubresourceRange {
                        aspect_mask: vk::ImageAspectFlags::COLOR,
                        base_mip_level: 0,
                        level_count: 1,
                        base_array_layer: 0,
                        layer_count: 6,
                    }),
                None,
            )?
        };

        let bake_att = [vk::AttachmentDescription::default()
            .format(vk::Format::R8G8B8A8_SRGB)
            .samples(vk::SampleCountFlags::TYPE_1)
            .load_op(vk::AttachmentLoadOp::DONT_CARE)
            .store_op(vk::AttachmentStoreOp::STORE)
            .initial_layout(vk::ImageLayout::UNDEFINED)
            .final_layout(vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL)];
        let bake_ref = [vk::AttachmentReference::default()
            .attachment(0)
            .layout(vk::ImageLayout::COLOR_ATTACHMENT_OPTIMAL)];
        let bake_sub = [vk::SubpassDescription::default()
            .pipeline_bind_point(vk::PipelineBindPoint::GRAPHICS)
            .color_attachments(&bake_ref)];
        let bake_rp = unsafe {
            device.create_render_pass(
                &vk::RenderPassCreateInfo::default()
                    .attachments(&bake_att)
                    .subpasses(&bake_sub),
                None,
            )?
        };

        let mut cube_face_views = [vk::ImageView::null(); 6];
        let mut cube_fbs = [vk::Framebuffer::null(); 6];
        for f in 0..6u32 {
            let fv = unsafe {
                device.create_image_view(
                    &vk::ImageViewCreateInfo::default()
                        .image(cube_img)
                        .view_type(vk::ImageViewType::TYPE_2D)
                        .format(vk::Format::R8G8B8A8_SRGB)
                        .subresource_range(vk::ImageSubresourceRange {
                            aspect_mask: vk::ImageAspectFlags::COLOR,
                            base_mip_level: 0,
                            level_count: 1,
                            base_array_layer: f,
                            layer_count: 1,
                        }),
                    None,
                )?
            };
            let fbs = [fv];
            let fb = unsafe {
                device.create_framebuffer(
                    &vk::FramebufferCreateInfo::default()
                        .render_pass(bake_rp)
                        .attachments(&fbs)
                        .width(CUBE_SIZE)
                        .height(CUBE_SIZE)
                        .layers(1),
                    None,
                )?
            };
            cube_face_views[f as usize] = fv;
            cube_fbs[f as usize] = fb;
        }

        let cube_sampler = unsafe {
            device.create_sampler(
                &vk::SamplerCreateInfo::default()
                    .mag_filter(vk::Filter::LINEAR)
                    .min_filter(vk::Filter::LINEAR)
                    .address_mode_u(vk::SamplerAddressMode::CLAMP_TO_EDGE)
                    .address_mode_v(vk::SamplerAddressMode::CLAMP_TO_EDGE)
                    .address_mode_w(vk::SamplerAddressMode::CLAMP_TO_EDGE),
                None,
            )?
        };

        let cube_binding = [vk::DescriptorSetLayoutBinding::default()
            .binding(0)
            .descriptor_type(vk::DescriptorType::COMBINED_IMAGE_SAMPLER)
            .descriptor_count(1)
            .stage_flags(vk::ShaderStageFlags::FRAGMENT)];
        let cube_set_layout = unsafe {
            device.create_descriptor_set_layout(
                &vk::DescriptorSetLayoutCreateInfo::default().bindings(&cube_binding),
                None,
            )?
        };
        let pool_sizes = [vk::DescriptorPoolSize::default()
            .ty(vk::DescriptorType::COMBINED_IMAGE_SAMPLER)
            .descriptor_count(1)];
        let cube_desc_pool = unsafe {
            device.create_descriptor_pool(
                &vk::DescriptorPoolCreateInfo::default()
                    .max_sets(1)
                    .pool_sizes(&pool_sizes),
                None,
            )?
        };
        let cube_set = unsafe {
            device.allocate_descriptor_sets(
                &vk::DescriptorSetAllocateInfo::default()
                    .descriptor_pool(cube_desc_pool)
                    .set_layouts(&[cube_set_layout]),
            )?[0]
        };
        let img_info = [vk::DescriptorImageInfo::default()
            .sampler(cube_sampler)
            .image_view(cube_view)
            .image_layout(vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL)];
        unsafe {
            device.update_descriptor_sets(
                &[vk::WriteDescriptorSet::default()
                    .dst_set(cube_set)
                    .dst_binding(0)
                    .descriptor_type(vk::DescriptorType::COMBINED_IMAGE_SAMPLER)
                    .image_info(&img_info)],
                &[],
            );
        }

        // Bake pipeline.
        let bake_pc_range = [vk::PushConstantRange::default()
            .stage_flags(vk::ShaderStageFlags::VERTEX | vk::ShaderStageFlags::FRAGMENT)
            .size(std::mem::size_of::<BakePc>() as u32)];
        let bake_pipe_layout = unsafe {
            device.create_pipeline_layout(
                &vk::PipelineLayoutCreateInfo::default().push_constant_ranges(&bake_pc_range),
                None,
            )?
        };
        let bake_vert = load_shader(&device, SKY_BAKE_VERT_SPV)?;
        let bake_frag = load_shader(&device, SKY_BAKE_FRAG_SPV)?;
        let bake_pipe = Self::create_simple_pipeline(
            &device,
            bake_pipe_layout,
            bake_rp,
            bake_vert,
            bake_frag,
            CUBE_SIZE,
            CUBE_SIZE,
            vk::SampleCountFlags::TYPE_1,
            false,
            false,
            false,
            vk::CompareOp::ALWAYS,
            false,
            false,
        )?;
        unsafe {
            device.destroy_shader_module(bake_vert, None);
            device.destroy_shader_module(bake_frag, None);
        }

        // Scene pipelines.
        let sky_pc_range = [vk::PushConstantRange::default()
            .stage_flags(vk::ShaderStageFlags::VERTEX)
            .size(std::mem::size_of::<SkyPc>() as u32)];
        let sky_layout = unsafe {
            device.create_pipeline_layout(
                &vk::PipelineLayoutCreateInfo::default()
                    .set_layouts(&[cube_set_layout])
                    .push_constant_ranges(&sky_pc_range),
                None,
            )?
        };
        let sky_vert = load_shader(&device, SKY_VERT_SPV)?;
        let sky_void_frag = load_shader(&device, SKY_VOID_FRAG_SPV)?;
        let sky_cube_frag = load_shader(&device, SKY_CUBE_FRAG_SPV)?;
        let sky_void_pipe = Self::create_simple_pipeline(
            &device,
            sky_layout,
            render_pass,
            sky_vert,
            sky_void_frag,
            width,
            height,
            MSAA_SAMPLES,
            false,
            true,
            false,
            vk::CompareOp::LESS_OR_EQUAL,
            false,
            false,
        )?;
        let sky_cube_pipe = Self::create_simple_pipeline(
            &device,
            sky_layout,
            render_pass,
            sky_vert,
            sky_cube_frag,
            width,
            height,
            MSAA_SAMPLES,
            false,
            true,
            false,
            vk::CompareOp::LESS_OR_EQUAL,
            false,
            false,
        )?;
        unsafe {
            device.destroy_shader_module(sky_vert, None);
            device.destroy_shader_module(sky_void_frag, None);
            device.destroy_shader_module(sky_cube_frag, None);
        }

        let floor_pc_range = [vk::PushConstantRange::default()
            .stage_flags(vk::ShaderStageFlags::VERTEX | vk::ShaderStageFlags::FRAGMENT)
            .size(std::mem::size_of::<FloorPc>() as u32)];
        let floor_layout = unsafe {
            device.create_pipeline_layout(
                &vk::PipelineLayoutCreateInfo::default().push_constant_ranges(&floor_pc_range),
                None,
            )?
        };
        let floor_vert = load_shader(&device, FLOOR_VERT_SPV)?;
        let floor_frag = load_shader(&device, FLOOR_FRAG_SPV)?;
        let floor_pipe = Self::create_simple_pipeline(
            &device,
            floor_layout,
            render_pass,
            floor_vert,
            floor_frag,
            width,
            height,
            MSAA_SAMPLES,
            false,
            true,
            true,
            vk::CompareOp::LESS,
            false,
            false,
        )?;
        unsafe {
            device.destroy_shader_module(floor_vert, None);
            device.destroy_shader_module(floor_frag, None);
        }

        let mesh_pc_range = [vk::PushConstantRange::default()
            .stage_flags(vk::ShaderStageFlags::VERTEX)
            .size(std::mem::size_of::<MeshPc>() as u32)];
        let mesh_layout = unsafe {
            device.create_pipeline_layout(
                &vk::PipelineLayoutCreateInfo::default().push_constant_ranges(&mesh_pc_range),
                None,
            )?
        };
        let mesh_vert = load_shader(&device, MESH_VERT_SPV)?;
        let mesh_frag = load_shader(&device, MESH_FRAG_SPV)?;
        let punch_frag = load_shader(&device, PUNCH_FRAG_SPV)?;
        let mesh_opaque_pipe = Self::create_simple_pipeline(
            &device,
            mesh_layout,
            render_pass,
            mesh_vert,
            mesh_frag,
            width,
            height,
            MSAA_SAMPLES,
            true,
            true,
            true,
            vk::CompareOp::LESS,
            false,
            true,
        )?;
        let mesh_alpha_pipe = Self::create_simple_pipeline(
            &device,
            mesh_layout,
            render_pass,
            mesh_vert,
            mesh_frag,
            width,
            height,
            MSAA_SAMPLES,
            true,
            true,
            false,
            vk::CompareOp::LESS,
            true,
            true,
        )?;
        let punch_pipe = Self::create_simple_pipeline(
            &device,
            mesh_layout,
            render_pass,
            mesh_vert,
            punch_frag,
            width,
            height,
            MSAA_SAMPLES,
            true,
            true,
            true,
            vk::CompareOp::LESS,
            false,
            false,
        )?;
        unsafe {
            device.destroy_shader_module(mesh_vert, None);
            device.destroy_shader_module(mesh_frag, None);
            device.destroy_shader_module(punch_frag, None);
        }

        // Upload shared unit geometry VBO.
        let (verts, box_range, sphere_range, cyl_range, quad_range) = build_unit_geometry();
        let vbo_bytes = (verts.len() * std::mem::size_of::<Vertex>()) as vk::DeviceSize;
        let vbo = unsafe {
            device.create_buffer(
                &vk::BufferCreateInfo::default()
                    .size(vbo_bytes)
                    .usage(vk::BufferUsageFlags::VERTEX_BUFFER),
                None,
            )?
        };
        let vbo_req = unsafe { device.get_buffer_memory_requirements(vbo) };
        let vbo_mt = find_mem(
            vbo_req.memory_type_bits,
            vk::MemoryPropertyFlags::HOST_VISIBLE | vk::MemoryPropertyFlags::HOST_COHERENT,
        )
        .context("no host-visible memory for geometry VBO")?;
        let vbo_mem = unsafe {
            device.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(vbo_req.size)
                    .memory_type_index(vbo_mt),
                None,
            )?
        };
        unsafe {
            device.bind_buffer_memory(vbo, vbo_mem, 0)?;
            let ptr = device.map_memory(vbo_mem, 0, vbo_bytes, vk::MemoryMapFlags::empty())?;
            std::ptr::copy_nonoverlapping(verts.as_ptr(), ptr.cast::<Vertex>(), verts.len());
            device.unmap_memory(vbo_mem);
        }

        let current_backdrop =
            find_backdrop(initial_backdrop).unwrap_or_else(|| find_backdrop(DEFAULT_BACKDROP_ID).unwrap());

        let mut renderer = Self {
            device,
            queue,
            width,
            height,
            has_depth_resolve,
            render_pass,
            msaa_color_img,
            msaa_color_mem,
            msaa_color_view,
            msaa_depth_img,
            msaa_depth_mem,
            msaa_depth_view,
            color_views,
            depth_views,
            framebuffers,
            cmd_pool,
            cmd_buf,
            fence,
            bake_rp,
            bake_pipe_layout,
            bake_pipe,
            cube_img,
            cube_mem,
            cube_view,
            cube_face_views,
            cube_fbs,
            cube_sampler,
            cube_desc_pool,
            cube_set_layout,
            cube_set,
            baked_id: -1,
            sky_layout,
            sky_void_pipe,
            sky_cube_pipe,
            floor_layout,
            floor_pipe,
            mesh_layout,
            mesh_opaque_pipe,
            mesh_alpha_pipe,
            punch_pipe,
            vbo,
            vbo_mem,
            box_range,
            sphere_range,
            cyl_range,
            quad_range,
            current_backdrop,
        };
        if !current_backdrop.cheap_sky {
            renderer.bake_sky(current_backdrop.shader_id, 0.0)?;
        }
        Ok(renderer)
    }

    #[allow(clippy::too_many_arguments)]
    fn create_simple_pipeline(
        device: &ash::Device,
        layout: vk::PipelineLayout,
        render_pass: vk::RenderPass,
        vert: vk::ShaderModule,
        frag: vk::ShaderModule,
        width: u32,
        height: u32,
        samples: vk::SampleCountFlags,
        has_vertex_input: bool,
        depth_test: bool,
        depth_write: bool,
        depth_op: vk::CompareOp,
        alpha_blend: bool,
        cull_back: bool,
    ) -> Result<vk::Pipeline> {
        let stages = [
            vk::PipelineShaderStageCreateInfo::default()
                .stage(vk::ShaderStageFlags::VERTEX)
                .module(vert)
                .name(c"main"),
            vk::PipelineShaderStageCreateInfo::default()
                .stage(vk::ShaderStageFlags::FRAGMENT)
                .module(frag)
                .name(c"main"),
        ];
        let v_bindings = [vk::VertexInputBindingDescription::default()
            .binding(0)
            .stride(std::mem::size_of::<Vertex>() as u32)
            .input_rate(vk::VertexInputRate::VERTEX)];
        let v_attrs = [
            vk::VertexInputAttributeDescription::default()
                .location(0)
                .binding(0)
                .format(vk::Format::R32G32B32_SFLOAT)
                .offset(0),
            vk::VertexInputAttributeDescription::default()
                .location(1)
                .binding(0)
                .format(vk::Format::R32G32B32_SFLOAT)
                .offset(12),
        ];
        let vi = if has_vertex_input {
            vk::PipelineVertexInputStateCreateInfo::default()
                .vertex_binding_descriptions(&v_bindings)
                .vertex_attribute_descriptions(&v_attrs)
        } else {
            vk::PipelineVertexInputStateCreateInfo::default()
        };
        let ia = vk::PipelineInputAssemblyStateCreateInfo::default()
            .topology(vk::PrimitiveTopology::TRIANGLE_LIST);
        let vp = [vk::Viewport {
            x: 0.0,
            y: 0.0,
            width: width as f32,
            height: height as f32,
            min_depth: 0.0,
            max_depth: 1.0,
        }];
        let sc = [vk::Rect2D {
            offset: vk::Offset2D { x: 0, y: 0 },
            extent: vk::Extent2D { width, height },
        }];
        let vps = vk::PipelineViewportStateCreateInfo::default()
            .viewports(&vp)
            .scissors(&sc);
        let rs = vk::PipelineRasterizationStateCreateInfo::default()
            .polygon_mode(vk::PolygonMode::FILL)
            .cull_mode(if cull_back {
                vk::CullModeFlags::BACK
            } else {
                vk::CullModeFlags::NONE
            })
            .front_face(vk::FrontFace::COUNTER_CLOCKWISE)
            .line_width(1.0);
        let ms = vk::PipelineMultisampleStateCreateInfo::default().rasterization_samples(samples);
        let ds = vk::PipelineDepthStencilStateCreateInfo::default()
            .depth_test_enable(depth_test)
            .depth_write_enable(depth_write)
            .depth_compare_op(depth_op);
        let cb_att = [vk::PipelineColorBlendAttachmentState::default()
            .blend_enable(alpha_blend)
            .src_color_blend_factor(vk::BlendFactor::SRC_ALPHA)
            .dst_color_blend_factor(vk::BlendFactor::ONE_MINUS_SRC_ALPHA)
            .color_blend_op(vk::BlendOp::ADD)
            .src_alpha_blend_factor(vk::BlendFactor::ONE)
            .dst_alpha_blend_factor(vk::BlendFactor::ONE_MINUS_SRC_ALPHA)
            .alpha_blend_op(vk::BlendOp::ADD)
            .color_write_mask(vk::ColorComponentFlags::RGBA)];
        let cb = vk::PipelineColorBlendStateCreateInfo::default().attachments(&cb_att);

        let ci = [vk::GraphicsPipelineCreateInfo::default()
            .stages(&stages)
            .vertex_input_state(&vi)
            .input_assembly_state(&ia)
            .viewport_state(&vps)
            .rasterization_state(&rs)
            .multisample_state(&ms)
            .depth_stencil_state(&ds)
            .color_blend_state(&cb)
            .layout(layout)
            .render_pass(render_pass)
            .subpass(0)];
        let pipes = unsafe {
            device
                .create_graphics_pipelines(vk::PipelineCache::null(), &ci, None)
                .map_err(|(_, e)| e)?
        };
        Ok(pipes[0])
    }

    pub fn set_backdrop(&mut self, id: &str) -> Result<bool> {
        let Some(def) = find_backdrop(id) else {
            return Ok(false);
        };
        self.current_backdrop = def;
        if !def.cheap_sky && self.baked_id != def.shader_id {
            self.bake_sky(def.shader_id, 0.0)?;
        }
        Ok(true)
    }

    fn bake_sky(&mut self, backdrop_id: i32, time: f32) -> Result<()> {
        let d = &self.device;
        unsafe {
            d.reset_command_buffer(self.cmd_buf, vk::CommandBufferResetFlags::empty())?;
            d.begin_command_buffer(
                self.cmd_buf,
                &vk::CommandBufferBeginInfo::default()
                    .flags(vk::CommandBufferUsageFlags::ONE_TIME_SUBMIT),
            )?;
            d.cmd_bind_pipeline(self.cmd_buf, vk::PipelineBindPoint::GRAPHICS, self.bake_pipe);
            for (face, &fb) in self.cube_fbs.iter().enumerate() {
                d.cmd_begin_render_pass(
                    self.cmd_buf,
                    &vk::RenderPassBeginInfo::default()
                        .render_pass(self.bake_rp)
                        .framebuffer(fb)
                        .render_area(vk::Rect2D {
                            offset: vk::Offset2D { x: 0, y: 0 },
                            extent: vk::Extent2D {
                                width: CUBE_SIZE,
                                height: CUBE_SIZE,
                            },
                        }),
                    vk::SubpassContents::INLINE,
                );
                let pc = BakePc {
                    face: face as i32,
                    backdrop_id,
                    time,
                    pad: 0,
                };
                let bytes = std::slice::from_raw_parts(
                    (&pc as *const BakePc).cast::<u8>(),
                    std::mem::size_of::<BakePc>(),
                );
                d.cmd_push_constants(
                    self.cmd_buf,
                    self.bake_pipe_layout,
                    vk::ShaderStageFlags::VERTEX | vk::ShaderStageFlags::FRAGMENT,
                    0,
                    bytes,
                );
                d.cmd_draw(self.cmd_buf, 3, 1, 0, 0);
                d.cmd_end_render_pass(self.cmd_buf);
            }
            d.end_command_buffer(self.cmd_buf)?;
            d.reset_fences(&[self.fence])?;
            let cmds = [self.cmd_buf];
            d.queue_submit(
                self.queue,
                &[vk::SubmitInfo::default().command_buffers(&cmds)],
                self.fence,
            )?;
            d.wait_for_fences(&[self.fence], true, u64::MAX)?;
        }
        self.baked_id = backdrop_id;
        log::info!("Baked cubemap sky for backdrop_id={backdrop_id}");
        Ok(())
    }

    pub fn backdrop_id(&self) -> &'static str {
        self.current_backdrop.id
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render_frame(
        &self,
        swapchain_index: usize,
        view_mats: [Mat4; 2],
        proj_mats: [Mat4; 2],
        primitives: &[RenderPrimitive],
        punch_through_model: Option<Mat4>,
        elapsed_sec: f32,
    ) -> Result<()> {
        let d = &self.device;
        let vp = [proj_mats[0] * view_mats[0], proj_mats[1] * view_mats[1]];
        let inv_rot_vp = [
            (proj_mats[0] * Mat4::from_mat3(glam::Mat3::from_mat4(view_mats[0]))).inverse(),
            (proj_mats[1] * Mat4::from_mat3(glam::Mat3::from_mat4(view_mats[1]))).inverse(),
        ];

        unsafe {
            d.reset_command_buffer(self.cmd_buf, vk::CommandBufferResetFlags::empty())?;
            d.begin_command_buffer(
                self.cmd_buf,
                &vk::CommandBufferBeginInfo::default()
                    .flags(vk::CommandBufferUsageFlags::ONE_TIME_SUBMIT),
            )?;

            let mut clears = vec![
                vk::ClearValue {
                    color: vk::ClearColorValue {
                        float32: [0.002, 0.006, 0.015, 1.0],
                    },
                },
                vk::ClearValue::default(),
                vk::ClearValue {
                    depth_stencil: vk::ClearDepthStencilValue { depth: 1.0, stencil: 0 },
                },
            ];
            if self.has_depth_resolve {
                clears.push(vk::ClearValue::default());
            }

            d.cmd_begin_render_pass(
                self.cmd_buf,
                &vk::RenderPassBeginInfo::default()
                    .render_pass(self.render_pass)
                    .framebuffer(self.framebuffers[swapchain_index])
                    .render_area(vk::Rect2D {
                        offset: vk::Offset2D { x: 0, y: 0 },
                        extent: vk::Extent2D {
                            width: self.width,
                            height: self.height,
                        },
                    })
                    .clear_values(&clears),
                vk::SubpassContents::INLINE,
            );

            // 1. Floor + anti-aliased grid.
            d.cmd_bind_pipeline(self.cmd_buf, vk::PipelineBindPoint::GRAPHICS, self.floor_pipe);
            let fpc = FloorPc {
                vp: [vp[0].to_cols_array_2d(), vp[1].to_cols_array_2d()],
                floor_color: self.current_backdrop.floor_color(),
                grid_center_color: self.current_backdrop.grid_center_color(),
                grid_color: self.current_backdrop.grid_color(),
            };
            d.cmd_push_constants(
                self.cmd_buf,
                self.floor_layout,
                vk::ShaderStageFlags::VERTEX | vk::ShaderStageFlags::FRAGMENT,
                0,
                std::slice::from_raw_parts(
                    (&fpc as *const FloorPc).cast::<u8>(),
                    std::mem::size_of::<FloorPc>(),
                ),
            );
            d.cmd_draw(self.cmd_buf, 6, 1, 0, 0);

            // 2. Unit geometry VBO bound once for opaque meshes, punch-through, and alpha meshes.
            d.cmd_bind_vertex_buffers(self.cmd_buf, 0, &[self.vbo], &[0]);

            let draw_prim = |prim: &RenderPrimitive| {
                let model = Mat4::from_scale_rotation_translation(
                    Vec3::from_array(prim.scale),
                    Quat::from_xyzw(
                        prim.rotation[0],
                        prim.rotation[1],
                        prim.rotation[2],
                        prim.rotation[3],
                    )
                    .normalize(),
                    Vec3::from_array(prim.position),
                );
                let pc = MeshPc {
                    mvp: [(vp[0] * model).to_cols_array_2d(), (vp[1] * model).to_cols_array_2d()],
                    model: model.to_cols_array_2d(),
                    color: prim.color,
                };
                d.cmd_push_constants(
                    self.cmd_buf,
                    self.mesh_layout,
                    vk::ShaderStageFlags::VERTEX,
                    0,
                    std::slice::from_raw_parts(
                        (&pc as *const MeshPc).cast::<u8>(),
                        std::mem::size_of::<MeshPc>(),
                    ),
                );
                let r = match prim.kind {
                    PrimitiveKind::Box => &self.box_range,
                    PrimitiveKind::Sphere => &self.sphere_range,
                    PrimitiveKind::Cylinder => &self.cyl_range,
                };
                d.cmd_draw(self.cmd_buf, r.vertex_count, 1, r.first_vertex, 0);
            };

            d.cmd_bind_pipeline(
                self.cmd_buf,
                vk::PipelineBindPoint::GRAPHICS,
                self.mesh_opaque_pipe,
            );
            for prim in primitives.iter().filter(|p| !p.alpha_blend) {
                draw_prim(prim);
            }

            // 3. Underlay alpha=0 punch-through quad (writes depth + transparent hole).
            if let Some(model) = punch_through_model {
                d.cmd_bind_pipeline(self.cmd_buf, vk::PipelineBindPoint::GRAPHICS, self.punch_pipe);
                let pc = MeshPc {
                    mvp: [(vp[0] * model).to_cols_array_2d(), (vp[1] * model).to_cols_array_2d()],
                    model: model.to_cols_array_2d(),
                    color: [0.0; 4],
                };
                d.cmd_push_constants(
                    self.cmd_buf,
                    self.mesh_layout,
                    vk::ShaderStageFlags::VERTEX,
                    0,
                    std::slice::from_raw_parts(
                        (&pc as *const MeshPc).cast::<u8>(),
                        std::mem::size_of::<MeshPc>(),
                    ),
                );
                d.cmd_draw(
                    self.cmd_buf,
                    self.quad_range.vertex_count,
                    1,
                    self.quad_range.first_vertex,
                    0,
                );
            }

            // 4. Sky drawn after solids (depth LESS_OR_EQUAL at z=1.0 skips occluded pixels!).
            let sky_pipe = if self.current_backdrop.cheap_sky {
                self.sky_void_pipe
            } else {
                self.sky_cube_pipe
            };
            d.cmd_bind_pipeline(self.cmd_buf, vk::PipelineBindPoint::GRAPHICS, sky_pipe);
            if !self.current_backdrop.cheap_sky {
                d.cmd_bind_descriptor_sets(
                    self.cmd_buf,
                    vk::PipelineBindPoint::GRAPHICS,
                    self.sky_layout,
                    0,
                    &[self.cube_set],
                    &[],
                );
            }
            let spc = SkyPc {
                inv_vp: [inv_rot_vp[0].to_cols_array_2d(), inv_rot_vp[1].to_cols_array_2d()],
                time: elapsed_sec,
                pad: [0; 3],
            };
            d.cmd_push_constants(
                self.cmd_buf,
                self.sky_layout,
                vk::ShaderStageFlags::VERTEX,
                0,
                std::slice::from_raw_parts(
                    (&spc as *const SkyPc).cast::<u8>(),
                    std::mem::size_of::<SkyPc>(),
                ),
            );
            d.cmd_draw(self.cmd_buf, 3, 1, 0, 0);

            // 5. Alpha-blended primitives (translucent bust shoulders, badges, lasers).
            d.cmd_bind_pipeline(
                self.cmd_buf,
                vk::PipelineBindPoint::GRAPHICS,
                self.mesh_alpha_pipe,
            );
            for prim in primitives.iter().filter(|p| p.alpha_blend) {
                draw_prim(prim);
            }

            d.cmd_end_render_pass(self.cmd_buf);
            d.end_command_buffer(self.cmd_buf)?;
            d.reset_fences(&[self.fence])?;
            let cmds = [self.cmd_buf];
            d.queue_submit(
                self.queue,
                &[vk::SubmitInfo::default().command_buffers(&cmds)],
                self.fence,
            )?;
            d.wait_for_fences(&[self.fence], true, u64::MAX)?;
        }
        Ok(())
    }
}

impl Drop for VkRenderer {
    fn drop(&mut self) {
        let d = &self.device;
        unsafe {
            let _ = d.device_wait_idle();
            d.destroy_buffer(self.vbo, None);
            d.free_memory(self.vbo_mem, None);
            for p in [
                self.sky_void_pipe,
                self.sky_cube_pipe,
                self.floor_pipe,
                self.mesh_opaque_pipe,
                self.mesh_alpha_pipe,
                self.punch_pipe,
                self.bake_pipe,
            ] {
                d.destroy_pipeline(p, None);
            }
            for l in [
                self.sky_layout,
                self.floor_layout,
                self.mesh_layout,
                self.bake_pipe_layout,
            ] {
                d.destroy_pipeline_layout(l, None);
            }
            d.destroy_descriptor_pool(self.cube_desc_pool, None);
            d.destroy_descriptor_set_layout(self.cube_set_layout, None);
            d.destroy_sampler(self.cube_sampler, None);
            for fb in self.cube_fbs {
                d.destroy_framebuffer(fb, None);
            }
            for v in self.cube_face_views {
                d.destroy_image_view(v, None);
            }
            d.destroy_image_view(self.cube_view, None);
            d.destroy_image(self.cube_img, None);
            d.free_memory(self.cube_mem, None);
            d.destroy_render_pass(self.bake_rp, None);

            d.destroy_fence(self.fence, None);
            d.destroy_command_pool(self.cmd_pool, None);
            for fb in &self.framebuffers {
                d.destroy_framebuffer(*fb, None);
            }
            for v in &self.color_views {
                d.destroy_image_view(*v, None);
            }
            for v in &self.depth_views {
                d.destroy_image_view(*v, None);
            }
            d.destroy_image_view(self.msaa_color_view, None);
            d.destroy_image(self.msaa_color_img, None);
            d.free_memory(self.msaa_color_mem, None);
            d.destroy_image_view(self.msaa_depth_view, None);
            d.destroy_image(self.msaa_depth_img, None);
            d.free_memory(self.msaa_depth_mem, None);
            d.destroy_render_pass(self.render_pass, None);
        }
    }
}
