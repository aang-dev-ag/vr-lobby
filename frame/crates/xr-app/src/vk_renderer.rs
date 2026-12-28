//! Vulkan 1.2 multiview 4x MSAA tile-resolved renderer for Steam Frame:
//! - Baked 1024x1024 cubemap skies (all 7 heavy backdrops) + live cheap Night Void
//! - Anti-aliased procedural floor + grid
//! - Lit unit geometry pass (Box, Sphere, Cylinder, Cone, Capsule, Torus) with UVs
//! - Multiview PBR-ish textured mesh pass (opaque, double-sided, alpha-mask cutout, alpha-blend)
//! - Inline mipmapped video quads welded into the main projection layer (`3bf8e32` zero-stall path)
//! - Depth-tested UI/sign quads + depth-disabled overlay quads (CaptionPanel, TalkIndicator, dots)
//! - Privacy-safe single-view offscreen scene capture helper (structurally omits video!)

use std::io::Cursor;

use anyhow::{Context, Result};
use ash::vk;
use glam::{Mat4, Quat, Vec3};
use vr_lobby_avatar::{PrimitiveKind, RenderPrimitive};

use crate::backdrops::{find_backdrop, BackdropDef, DEFAULT_BACKDROP_ID};
use crate::gpu_assets::PbrVertex;
use crate::ui_text::{SignQuad, ATLAS_BYTES, ATLAS_HEIGHT, ATLAS_WIDTH};
use crate::video_layer::VideoLayer;
use crate::xr::XrContext;

const SKY_VERT_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/sky.vert.spv"));
const SKY_VOID_FRAG_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/sky_void.frag.spv"));
const SKY_CUBE_FRAG_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/sky_cube.frag.spv"));
const SKY_BAKE_VERT_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/sky_bake.vert.spv"));
const SKY_BAKE_FRAG_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/sky_bake.frag.spv"));
const FLOOR_VERT_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/floor.vert.spv"));
const FLOOR_FRAG_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/floor.frag.spv"));
const MESH_VERT_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/mesh.vert.spv"));
const MESH_FRAG_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/mesh.frag.spv"));
const MESH_PBR_VERT_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/mesh_pbr.vert.spv"));
const MESH_PBR_FRAG_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/mesh_pbr.frag.spv"));
const SIGN_VERT_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/sign.vert.spv"));
const SIGN_FRAG_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/sign.frag.spv"));
const VIDEO_FRAG_SPV: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/video.frag.spv"));

pub struct VideoQuadInput<'a> {
    pub layer: &'a mut VideoLayer,
    pub visible: bool,
    pub model: Mat4,
}

#[derive(Clone, Copy, Debug)]
pub struct TexturedQuadDraw {
    pub model: Mat4,
    pub tex_set: vk::DescriptorSet,
    pub uv_rect: [f32; 4],
    pub tint: [f32; 4],
    pub depth_test: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct PbrMeshDraw {
    pub model: Mat4,
    pub vbo: vk::Buffer,
    pub ibo: Option<vk::Buffer>,
    pub first_or_index_offset: u32,
    pub count: u32,
    pub tex_set: vk::DescriptorSet,
    pub base_color: [f32; 4],
    pub emissive: [f32; 4],
    /// `[metallic, roughness, alpha_cutoff, has_texture]`
    pub params: [f32; 4],
    pub alpha_blend: bool,
    pub double_sided: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct MeshRange {
    pub first_vertex: u32,
    pub vertex_count: u32,
}

#[derive(Clone, Copy, Debug)]
pub struct UnitMeshRanges {
    pub box_range: MeshRange,
    pub sphere_range: MeshRange,
    pub cyl_range: MeshRange,
    pub cone_range: MeshRange,
    pub capsule_range: MeshRange,
    pub torus_range: MeshRange,
}

/// Graphics pipelines for a given render pass and resolution — intentionally omits `video_pipe`
/// so offscreen screenshot captures cannot accidentally draw shared desktop video.
pub struct ScenePipes {
    pub sky_void_pipe: vk::Pipeline,
    pub sky_cube_pipe: vk::Pipeline,
    pub floor_pipe: vk::Pipeline,
    pub mesh_opaque_pipe: vk::Pipeline,
    pub mesh_alpha_pipe: vk::Pipeline,
    pub mesh_pbr_opaque_pipe: vk::Pipeline,
    pub mesh_pbr_opaque_ds_pipe: vk::Pipeline,
    pub mesh_pbr_mask_pipe: vk::Pipeline,
    pub mesh_pbr_alpha_pipe: vk::Pipeline,
    pub ui_quad_pipe: vk::Pipeline,
    pub ui_overlay_pipe: vk::Pipeline,
}

impl ScenePipes {
    pub fn destroy(&mut self, d: &ash::Device) {
        unsafe {
            for p in [
                self.sky_void_pipe,
                self.sky_cube_pipe,
                self.floor_pipe,
                self.mesh_opaque_pipe,
                self.mesh_alpha_pipe,
                self.mesh_pbr_opaque_pipe,
                self.mesh_pbr_opaque_ds_pipe,
                self.mesh_pbr_mask_pipe,
                self.mesh_pbr_alpha_pipe,
                self.ui_quad_pipe,
                self.ui_overlay_pipe,
            ] {
                d.destroy_pipeline(p, None);
            }
        }
    }
}

const CUBE_SIZE: u32 = 1024;
const MSAA_SAMPLES: vk::SampleCountFlags = vk::SampleCountFlags::TYPE_4;
const FRAMES_IN_FLIGHT: usize = 2;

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
    emissive: [f32; 4],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct MeshPbrPc {
    mvp: [[[f32; 4]; 4]; 2],
    model: [[f32; 4]; 4],
    base_color: [f32; 4],
    emissive: [f32; 4],
    params: [f32; 4], // [metallic, roughness, alpha_cutoff, has_texture]
}

#[repr(C)]
#[derive(Clone, Copy)]
struct SignPc {
    mvp: [[[f32; 4]; 4]; 2],
    uv_rect: [f32; 4],
    tint: [f32; 4],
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
    frame_cmd_bufs: [vk::CommandBuffer; FRAMES_IN_FLIGHT],
    frame_fences: [vk::Fence; FRAMES_IN_FLIGHT],
    frame_slot: usize,
    aux_cmd_buf: vk::CommandBuffer,
    aux_fence: vk::Fence,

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

    // Shared pipeline layouts
    sky_layout: vk::PipelineLayout,
    floor_layout: vk::PipelineLayout,
    mesh_layout: vk::PipelineLayout,
    mesh_pbr_layout: vk::PipelineLayout,
    sign_layout: vk::PipelineLayout,

    // Main HMD render-pass pipelines (no video_pipe inside ScenePipes)
    main_pipes: ScenePipes,

    // Sign atlas (VR fallback notice board & floating cards)
    sign_img: vk::Image,
    sign_mem: vk::DeviceMemory,
    sign_view: vk::ImageView,
    sign_sampler: vk::Sampler,
    sign_set: vk::DescriptorSet,
    sign_stage_buf: vk::Buffer,
    sign_stage_mem: vk::DeviceMemory,

    // Inline textured video quads (welded into main projection layer — 3bf8e32)
    video_pipe: vk::Pipeline,
    video_sampler: vk::Sampler,
    video_sets: [vk::DescriptorSet; 2],
    bound_video_views: [vk::ImageView; 2],

    // Shared unit geometry VBO
    vbo: vk::Buffer,
    vbo_mem: vk::DeviceMemory,
    unit_ranges: UnitMeshRanges,

    current_backdrop: &'static BackdropDef,
}

fn load_shader(device: &ash::Device, spv: &[u8]) -> Result<vk::ShaderModule> {
    let code = ash::util::read_spv(&mut Cursor::new(spv))?;
    Ok(unsafe {
        device.create_shader_module(&vk::ShaderModuleCreateInfo::default().code(&code), None)?
    })
}

fn push_tri(
    verts: &mut Vec<PbrVertex>,
    (a, uva): (Vec3, [f32; 2]),
    (b, uvb): (Vec3, [f32; 2]),
    (c, uvc): (Vec3, [f32; 2]),
    n: Vec3,
) {
    verts.push(PbrVertex {
        pos: a.to_array(),
        normal: n.to_array(),
        uv: uva,
    });
    verts.push(PbrVertex {
        pos: b.to_array(),
        normal: n.to_array(),
        uv: uvb,
    });
    verts.push(PbrVertex {
        pos: c.to_array(),
        normal: n.to_array(),
        uv: uvc,
    });
}

fn build_unit_geometry() -> (Vec<PbrVertex>, UnitMeshRanges) {
    let mut verts = Vec::with_capacity(4096);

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
        push_tri(&mut verts, (p00, [0.0, 1.0]), (p10, [1.0, 1.0]), (p11, [1.0, 0.0]), nv);
        push_tri(&mut verts, (p00, [0.0, 1.0]), (p11, [1.0, 0.0]), (p01, [0.0, 0.0]), nv);
    }
    let box_range = MeshRange {
        first_vertex: box_start,
        vertex_count: verts.len() as u32 - box_start,
    };

    // 2. Unit UV sphere (diameter 1.0, radius 0.5)
    let sph_start = verts.len() as u32;
    let stacks = 12;
    let slices = 16;
    for i in 0..stacks {
        let v0 = i as f32 / stacks as f32;
        let v1 = (i + 1) as f32 / stacks as f32;
        let t0 = std::f32::consts::PI * v0;
        let t1 = std::f32::consts::PI * v1;
        for j in 0..slices {
            let u0 = j as f32 / slices as f32;
            let u1 = (j + 1) as f32 / slices as f32;
            let p0 = std::f32::consts::TAU * u0;
            let p1 = std::f32::consts::TAU * u1;
            let pt = |t: f32, p: f32, u: f32, v: f32| {
                let n = Vec3::new(t.sin() * p.cos(), t.cos(), t.sin() * p.sin());
                PbrVertex {
                    pos: (n * 0.5).to_array(),
                    normal: n.to_array(),
                    uv: [u, v],
                }
            };
            let v00 = pt(t0, p0, u0, v0);
            let v10 = pt(t1, p0, u0, v1);
            let v11 = pt(t1, p1, u1, v1);
            let v01 = pt(t0, p1, u1, v0);
            verts.extend_from_slice(&[v00, v10, v11, v00, v11, v01]);
        }
    }
    let sphere_range = MeshRange {
        first_vertex: sph_start,
        vertex_count: verts.len() as u32 - sph_start,
    };

    // 3. Unit cylinder (diameter 1.0, height 1.0 along +Y) with top & bottom caps
    let cyl_start = verts.len() as u32;
    let segs = 16;
    let top_c = Vec3::new(0.0, 0.5, 0.0);
    let bot_c = Vec3::new(0.0, -0.5, 0.0);
    for j in 0..segs {
        let u0 = j as f32 / segs as f32;
        let u1 = (j + 1) as f32 / segs as f32;
        let a0 = std::f32::consts::TAU * u0;
        let a1 = std::f32::consts::TAU * u1;
        let n0 = Vec3::new(a0.cos(), 0.0, a0.sin());
        let n1 = Vec3::new(a1.cos(), 0.0, a1.sin());
        let b0 = n0 * 0.5 + bot_c;
        let t0 = n0 * 0.5 + top_c;
        let b1 = n1 * 0.5 + bot_c;
        let t1 = n1 * 0.5 + top_c;
        verts.push(PbrVertex { pos: b0.to_array(), normal: n0.to_array(), uv: [u0, 1.0] });
        verts.push(PbrVertex { pos: b1.to_array(), normal: n1.to_array(), uv: [u1, 1.0] });
        verts.push(PbrVertex { pos: t1.to_array(), normal: n1.to_array(), uv: [u1, 0.0] });
        verts.push(PbrVertex { pos: b0.to_array(), normal: n0.to_array(), uv: [u0, 1.0] });
        verts.push(PbrVertex { pos: t1.to_array(), normal: n1.to_array(), uv: [u1, 0.0] });
        verts.push(PbrVertex { pos: t0.to_array(), normal: n0.to_array(), uv: [u0, 0.0] });
        // Caps
        let uv0 = [a0.cos() * 0.5 + 0.5, a0.sin() * 0.5 + 0.5];
        let uv1 = [a1.cos() * 0.5 + 0.5, a1.sin() * 0.5 + 0.5];
        push_tri(&mut verts, (top_c, [0.5, 0.5]), (t0, uv0), (t1, uv1), Vec3::Y);
        push_tri(&mut verts, (bot_c, [0.5, 0.5]), (b1, uv1), (b0, uv0), Vec3::NEG_Y);
    }
    let cyl_range = MeshRange {
        first_vertex: cyl_start,
        vertex_count: verts.len() as u32 - cyl_start,
    };

    // 4. Unit cone (diameter 1.0, height 1.0 along +Y, apex at +0.5)
    let cone_start = verts.len() as u32;
    let cone_segs = 16;
    let apex = Vec3::new(0.0, 0.5, 0.0);
    let base_center = Vec3::new(0.0, -0.5, 0.0);
    for j in 0..cone_segs {
        let u0 = j as f32 / cone_segs as f32;
        let u1 = (j + 1) as f32 / cone_segs as f32;
        let a0 = std::f32::consts::TAU * u0;
        let a1 = std::f32::consts::TAU * u1;
        let p0 = Vec3::new(a0.cos() * 0.5, -0.5, a0.sin() * 0.5);
        let p1 = Vec3::new(a1.cos() * 0.5, -0.5, a1.sin() * 0.5);
        let n_mid = ((p1 - apex).cross(p0 - apex)).normalize();
        push_tri(&mut verts, (p0, [u0, 1.0]), (p1, [u1, 1.0]), (apex, [(u0 + u1) * 0.5, 0.0]), n_mid);
        let uv0 = [a0.cos() * 0.5 + 0.5, a0.sin() * 0.5 + 0.5];
        let uv1 = [a1.cos() * 0.5 + 0.5, a1.sin() * 0.5 + 0.5];
        push_tri(&mut verts, (base_center, [0.5, 0.5]), (p1, uv1), (p0, uv0), Vec3::NEG_Y);
    }
    let cone_range = MeshRange {
        first_vertex: cone_start,
        vertex_count: verts.len() as u32 - cone_start,
    };

    // 5. Unit capsule (diameter 0.5, total height 1.0 along +Y: radius 0.25, cylinder mid_h 0.5)
    let cap_start = verts.len() as u32;
    let cap_r = 0.25f32;
    let cap_half_mid = 0.25f32;
    let cap_rings = 6usize;
    let cap_segs = 16usize;
    let mut ring_lats = Vec::with_capacity(cap_rings * 2 + 2);
    for i in 0..=cap_rings {
        let theta = std::f32::consts::FRAC_PI_2 * (i as f32 / cap_rings as f32);
        ring_lats.push((cap_half_mid + theta.cos() * cap_r, theta.sin() * cap_r, theta.cos(), theta.sin()));
    }
    for i in 0..=cap_rings {
        let theta = std::f32::consts::FRAC_PI_2 + std::f32::consts::FRAC_PI_2 * (i as f32 / cap_rings as f32);
        ring_lats.push((-cap_half_mid + theta.cos() * cap_r, theta.sin() * cap_r, theta.cos(), theta.sin()));
    }
    for ri in 0..(ring_lats.len() - 1) {
        let (y0, rad0, ny0, nr0) = ring_lats[ri];
        let (y1, rad1, ny1, nr1) = ring_lats[ri + 1];
        let v0 = ri as f32 / (ring_lats.len() - 1) as f32;
        let v1 = (ri + 1) as f32 / (ring_lats.len() - 1) as f32;
        for j in 0..cap_segs {
            let u0 = j as f32 / cap_segs as f32;
            let u1 = (j + 1) as f32 / cap_segs as f32;
            let a0 = std::f32::consts::TAU * u0;
            let a1 = std::f32::consts::TAU * u1;
            let mk = |y: f32, rad: f32, ny: f32, nr: f32, a: f32, u: f32, v: f32| PbrVertex {
                pos: [a.cos() * rad, y, a.sin() * rad],
                normal: Vec3::new(a.cos() * nr, ny, a.sin() * nr).normalize_or_zero().to_array(),
                uv: [u, v],
            };
            let v00 = mk(y0, rad0, ny0, nr0, a0, u0, v0);
            let v10 = mk(y1, rad1, ny1, nr1, a0, u0, v1);
            let v11 = mk(y1, rad1, ny1, nr1, a1, u1, v1);
            let v01 = mk(y0, rad0, ny0, nr0, a1, u1, v0);
            verts.extend_from_slice(&[v00, v10, v11, v00, v11, v01]);
        }
    }
    let capsule_range = MeshRange {
        first_vertex: cap_start,
        vertex_count: verts.len() as u32 - cap_start,
    };

    // 6. Unit torus (major radius 0.5, tube radius 0.15, lying in XZ plane around +Y)
    let torus_start = verts.len() as u32;
    let major = 0.5f32;
    let minor = 0.15f32;
    let u_segs = 24usize;
    let v_segs = 12usize;
    for i in 0..u_segs {
        let u0 = i as f32 / u_segs as f32;
        let u1 = (i + 1) as f32 / u_segs as f32;
        let phi0 = std::f32::consts::TAU * u0;
        let phi1 = std::f32::consts::TAU * u1;
        for j in 0..v_segs {
            let v0 = j as f32 / v_segs as f32;
            let v1 = (j + 1) as f32 / v_segs as f32;
            let th0 = std::f32::consts::TAU * v0;
            let th1 = std::f32::consts::TAU * v1;
            let mk = |phi: f32, th: f32, u: f32, v: f32| {
                let c_phi = phi.cos();
                let s_phi = phi.sin();
                let c_th = th.cos();
                let s_th = th.sin();
                let ring_r = major + minor * c_th;
                let pos = [ring_r * c_phi, minor * s_th, ring_r * s_phi];
                let normal = [c_th * c_phi, s_th, c_th * s_phi];
                PbrVertex {
                    pos,
                    normal,
                    uv: [u, v],
                }
            };
            let p00 = mk(phi0, th0, u0, v0);
            let p10 = mk(phi1, th0, u1, v0);
            let p11 = mk(phi1, th1, u1, v1);
            let p01 = mk(phi0, th1, u0, v1);
            verts.extend_from_slice(&[p00, p01, p11, p00, p11, p10]);
        }
    }
    let torus_range = MeshRange {
        first_vertex: torus_start,
        vertex_count: verts.len() as u32 - torus_start,
    };

    (
        verts,
        UnitMeshRanges {
            box_range,
            sphere_range,
            cyl_range,
            cone_range,
            capsule_range,
            torus_range,
        },
    )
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
            vk::AttachmentDescription2::default()
                .format(vk::Format::R8G8B8A8_SRGB)
                .samples(MSAA_SAMPLES)
                .load_op(vk::AttachmentLoadOp::CLEAR)
                .store_op(vk::AttachmentStoreOp::DONT_CARE)
                .initial_layout(vk::ImageLayout::UNDEFINED)
                .final_layout(vk::ImageLayout::COLOR_ATTACHMENT_OPTIMAL),
            vk::AttachmentDescription2::default()
                .format(vk::Format::R8G8B8A8_SRGB)
                .samples(vk::SampleCountFlags::TYPE_1)
                .load_op(vk::AttachmentLoadOp::DONT_CARE)
                .store_op(vk::AttachmentStoreOp::STORE)
                .initial_layout(vk::ImageLayout::UNDEFINED)
                .final_layout(vk::ImageLayout::COLOR_ATTACHMENT_OPTIMAL),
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
        let dependencies = [vk::SubpassDependency2::default()
            .src_subpass(vk::SUBPASS_EXTERNAL)
            .dst_subpass(0)
            .src_stage_mask(
                vk::PipelineStageFlags::COLOR_ATTACHMENT_OUTPUT
                    | vk::PipelineStageFlags::EARLY_FRAGMENT_TESTS
                    | vk::PipelineStageFlags::LATE_FRAGMENT_TESTS,
            )
            .dst_stage_mask(
                vk::PipelineStageFlags::COLOR_ATTACHMENT_OUTPUT
                    | vk::PipelineStageFlags::EARLY_FRAGMENT_TESTS
                    | vk::PipelineStageFlags::LATE_FRAGMENT_TESTS,
            )
            .src_access_mask(
                vk::AccessFlags::COLOR_ATTACHMENT_WRITE
                    | vk::AccessFlags::DEPTH_STENCIL_ATTACHMENT_WRITE,
            )
            .dst_access_mask(
                vk::AccessFlags::COLOR_ATTACHMENT_WRITE
                    | vk::AccessFlags::DEPTH_STENCIL_ATTACHMENT_WRITE,
            )];
        let rp_ci = vk::RenderPassCreateInfo2::default()
            .attachments(&attachments)
            .subpasses(&subpasses)
            .dependencies(&dependencies)
            .correlated_view_masks(&view_mask);
        let render_pass = unsafe { device.create_render_pass2(&rp_ci, None) }
            .context("creating multiview 4x MSAA render pass")?;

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
        let cmd_bufs = unsafe {
            device.allocate_command_buffers(
                &vk::CommandBufferAllocateInfo::default()
                    .command_pool(cmd_pool)
                    .level(vk::CommandBufferLevel::PRIMARY)
                    .command_buffer_count((FRAMES_IN_FLIGHT + 1) as u32),
            )?
        };
        let frame_cmd_bufs: [vk::CommandBuffer; FRAMES_IN_FLIGHT] = cmd_bufs[..FRAMES_IN_FLIGHT]
            .try_into()
            .expect("frame command buffer count");
        let aux_cmd_buf = cmd_bufs[FRAMES_IN_FLIGHT];
        let frame_fences = [
            unsafe {
                device.create_fence(
                    &vk::FenceCreateInfo::default().flags(vk::FenceCreateFlags::SIGNALED),
                    None,
                )?
            },
            unsafe {
                device.create_fence(
                    &vk::FenceCreateInfo::default().flags(vk::FenceCreateFlags::SIGNALED),
                    None,
                )?
            },
        ];
        let aux_fence = unsafe { device.create_fence(&vk::FenceCreateInfo::default(), None)? };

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
            .descriptor_count(4)];
        let cube_desc_pool = unsafe {
            device.create_descriptor_pool(
                &vk::DescriptorPoolCreateInfo::default()
                    .max_sets(4)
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
        let bake_pipe = Self::create_pipeline_inner(
            &device,
            bake_pipe_layout,
            bake_rp,
            bake_vert,
            bake_frag,
            CUBE_SIZE,
            CUBE_SIZE,
            vk::SampleCountFlags::TYPE_1,
            0,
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

        // Shared pipeline layouts.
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
        let floor_pc_range = [vk::PushConstantRange::default()
            .stage_flags(vk::ShaderStageFlags::VERTEX | vk::ShaderStageFlags::FRAGMENT)
            .size(std::mem::size_of::<FloorPc>() as u32)];
        let floor_layout = unsafe {
            device.create_pipeline_layout(
                &vk::PipelineLayoutCreateInfo::default().push_constant_ranges(&floor_pc_range),
                None,
            )?
        };
        let mesh_pc_range = [vk::PushConstantRange::default()
            .stage_flags(vk::ShaderStageFlags::VERTEX)
            .size(std::mem::size_of::<MeshPc>() as u32)];
        let mesh_layout = unsafe {
            device.create_pipeline_layout(
                &vk::PipelineLayoutCreateInfo::default().push_constant_ranges(&mesh_pc_range),
                None,
            )?
        };
        let mesh_pbr_pc_range = [vk::PushConstantRange::default()
            .stage_flags(vk::ShaderStageFlags::VERTEX | vk::ShaderStageFlags::FRAGMENT)
            .size(std::mem::size_of::<MeshPbrPc>() as u32)];
        let mesh_pbr_layout = unsafe {
            device.create_pipeline_layout(
                &vk::PipelineLayoutCreateInfo::default()
                    .set_layouts(&[cube_set_layout])
                    .push_constant_ranges(&mesh_pbr_pc_range),
                None,
            )?
        };
        let sign_pc_range = [vk::PushConstantRange::default()
            .stage_flags(vk::ShaderStageFlags::VERTEX)
            .size(std::mem::size_of::<SignPc>() as u32)];
        let sign_layout = unsafe {
            device.create_pipeline_layout(
                &vk::PipelineLayoutCreateInfo::default()
                    .set_layouts(&[cube_set_layout])
                    .push_constant_ranges(&sign_pc_range),
                None,
            )?
        };

        let main_pipes = Self::create_scene_pipelines_with_layouts(
            &device,
            render_pass,
            width,
            height,
            MSAA_SAMPLES,
            sky_layout,
            floor_layout,
            mesh_layout,
            mesh_pbr_layout,
            sign_layout,
        )?;

        // Sign atlas image, staging buffer, descriptor set.
        let sign_img = unsafe {
            device.create_image(
                &vk::ImageCreateInfo::default()
                    .image_type(vk::ImageType::TYPE_2D)
                    .format(vk::Format::R8G8B8A8_SRGB)
                    .extent(vk::Extent3D {
                        width: ATLAS_WIDTH as u32,
                        height: ATLAS_HEIGHT as u32,
                        depth: 1,
                    })
                    .mip_levels(1)
                    .array_layers(1)
                    .samples(vk::SampleCountFlags::TYPE_1)
                    .tiling(vk::ImageTiling::OPTIMAL)
                    .usage(vk::ImageUsageFlags::TRANSFER_DST | vk::ImageUsageFlags::SAMPLED),
                None,
            )?
        };
        let sign_req = unsafe { device.get_image_memory_requirements(sign_img) };
        let sign_mt = find_mem(sign_req.memory_type_bits, vk::MemoryPropertyFlags::DEVICE_LOCAL)
            .context("no device-local memory for sign atlas")?;
        let sign_mem = unsafe {
            device.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(sign_req.size)
                    .memory_type_index(sign_mt),
                None,
            )?
        };
        unsafe { device.bind_image_memory(sign_img, sign_mem, 0)? };
        let sign_view = unsafe {
            device.create_image_view(
                &vk::ImageViewCreateInfo::default()
                    .image(sign_img)
                    .view_type(vk::ImageViewType::TYPE_2D)
                    .format(vk::Format::R8G8B8A8_SRGB)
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
        let sign_sampler = unsafe {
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
        let sign_stage_buf = unsafe {
            device.create_buffer(
                &vk::BufferCreateInfo::default()
                    .size(ATLAS_BYTES as vk::DeviceSize)
                    .usage(vk::BufferUsageFlags::TRANSFER_SRC),
                None,
            )?
        };
        let st_req = unsafe { device.get_buffer_memory_requirements(sign_stage_buf) };
        let st_mt = find_mem(
            st_req.memory_type_bits,
            vk::MemoryPropertyFlags::HOST_VISIBLE | vk::MemoryPropertyFlags::HOST_COHERENT,
        )
        .context("no host-visible memory for sign staging buffer")?;
        let sign_stage_mem = unsafe {
            device.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(st_req.size)
                    .memory_type_index(st_mt),
                None,
            )?
        };
        unsafe { device.bind_buffer_memory(sign_stage_buf, sign_stage_mem, 0)? };

        let sign_set = unsafe {
            device.allocate_descriptor_sets(
                &vk::DescriptorSetAllocateInfo::default()
                    .descriptor_pool(cube_desc_pool)
                    .set_layouts(&[cube_set_layout]),
            )?[0]
        };
        let sign_img_info = [vk::DescriptorImageInfo::default()
            .sampler(sign_sampler)
            .image_view(sign_view)
            .image_layout(vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL)];
        unsafe {
            device.update_descriptor_sets(
                &[vk::WriteDescriptorSet::default()
                    .dst_set(sign_set)
                    .dst_binding(0)
                    .descriptor_type(vk::DescriptorType::COMBINED_IMAGE_SAMPLER)
                    .image_info(&sign_img_info)],
                &[],
            );
        }

        // Inline video pipeline (exact 3bf8e32 behavior).
        let sign_vert = load_shader(&device, SIGN_VERT_SPV)?;
        let video_frag = load_shader(&device, VIDEO_FRAG_SPV)?;
        let video_pipe = Self::create_pipeline_inner(
            &device,
            sign_layout,
            render_pass,
            sign_vert,
            video_frag,
            width,
            height,
            MSAA_SAMPLES,
            0,
            true,
            true,
            vk::CompareOp::LESS,
            false,
            false,
        )?;
        unsafe {
            device.destroy_shader_module(sign_vert, None);
            device.destroy_shader_module(video_frag, None);
        }
        let video_sampler = unsafe {
            device.create_sampler(
                &vk::SamplerCreateInfo::default()
                    .mag_filter(vk::Filter::LINEAR)
                    .min_filter(vk::Filter::LINEAR)
                    .mipmap_mode(vk::SamplerMipmapMode::LINEAR)
                    .max_lod(4.0)
                    .address_mode_u(vk::SamplerAddressMode::CLAMP_TO_EDGE)
                    .address_mode_v(vk::SamplerAddressMode::CLAMP_TO_EDGE)
                    .address_mode_w(vk::SamplerAddressMode::CLAMP_TO_EDGE),
                None,
            )?
        };
        let video_set_layouts = [cube_set_layout; 2];
        let video_sets_vec = unsafe {
            device.allocate_descriptor_sets(
                &vk::DescriptorSetAllocateInfo::default()
                    .descriptor_pool(cube_desc_pool)
                    .set_layouts(&video_set_layouts),
            )?
        };
        let video_sets = [video_sets_vec[0], video_sets_vec[1]];

        // Upload shared unit geometry VBO.
        let (verts, unit_ranges) = build_unit_geometry();
        let vbo_bytes = (verts.len() * std::mem::size_of::<PbrVertex>()) as vk::DeviceSize;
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
            std::ptr::copy_nonoverlapping(verts.as_ptr(), ptr.cast::<PbrVertex>(), verts.len());
            device.unmap_memory(vbo_mem);
        }

        let current_backdrop = find_backdrop(initial_backdrop)
            .unwrap_or_else(|| find_backdrop(DEFAULT_BACKDROP_ID).unwrap());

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
            frame_cmd_bufs,
            frame_fences,
            frame_slot: 0,
            aux_cmd_buf,
            aux_fence,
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
            floor_layout,
            mesh_layout,
            mesh_pbr_layout,
            sign_layout,
            main_pipes,
            sign_img,
            sign_mem,
            sign_view,
            sign_sampler,
            sign_set,
            sign_stage_buf,
            sign_stage_mem,
            video_pipe,
            video_sampler,
            video_sets,
            bound_video_views: [vk::ImageView::null(); 2],
            vbo,
            vbo_mem,
            unit_ranges,
            current_backdrop,
        };
        renderer.upload_sign_atlas(&vec![0u8; ATLAS_BYTES])?;
        if !current_backdrop.cheap_sky {
            renderer.bake_sky(current_backdrop.shader_id, 0.0)?;
        }
        Ok(renderer)
    }

    pub fn device(&self) -> &ash::Device {
        &self.device
    }

    pub fn aux_handles(&self) -> (vk::CommandBuffer, vk::Fence, vk::DescriptorSetLayout) {
        (self.aux_cmd_buf, self.aux_fence, self.cube_set_layout)
    }

    pub fn unit_vbo(&self) -> vk::Buffer {
        self.vbo
    }

    pub fn unit_ranges(&self) -> UnitMeshRanges {
        self.unit_ranges
    }

    pub fn create_scene_pipelines(
        &self,
        render_pass: vk::RenderPass,
        width: u32,
        height: u32,
        samples: vk::SampleCountFlags,
    ) -> Result<ScenePipes> {
        Self::create_scene_pipelines_with_layouts(
            &self.device,
            render_pass,
            width,
            height,
            samples,
            self.sky_layout,
            self.floor_layout,
            self.mesh_layout,
            self.mesh_pbr_layout,
            self.sign_layout,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn create_scene_pipelines_with_layouts(
        device: &ash::Device,
        render_pass: vk::RenderPass,
        width: u32,
        height: u32,
        samples: vk::SampleCountFlags,
        sky_layout: vk::PipelineLayout,
        floor_layout: vk::PipelineLayout,
        mesh_layout: vk::PipelineLayout,
        mesh_pbr_layout: vk::PipelineLayout,
        sign_layout: vk::PipelineLayout,
    ) -> Result<ScenePipes> {
        let sky_vert = load_shader(device, SKY_VERT_SPV)?;
        let sky_void_frag = load_shader(device, SKY_VOID_FRAG_SPV)?;
        let sky_cube_frag = load_shader(device, SKY_CUBE_FRAG_SPV)?;
        let floor_vert = load_shader(device, FLOOR_VERT_SPV)?;
        let floor_frag = load_shader(device, FLOOR_FRAG_SPV)?;
        let mesh_vert = load_shader(device, MESH_VERT_SPV)?;
        let mesh_frag = load_shader(device, MESH_FRAG_SPV)?;
        let mesh_pbr_vert = load_shader(device, MESH_PBR_VERT_SPV)?;
        let mesh_pbr_frag = load_shader(device, MESH_PBR_FRAG_SPV)?;
        let sign_vert = load_shader(device, SIGN_VERT_SPV)?;
        let sign_frag = load_shader(device, SIGN_FRAG_SPV)?;

        let sky_void_pipe = Self::create_pipeline_inner(
            device, sky_layout, render_pass, sky_vert, sky_void_frag, width, height, samples, 0,
            true, false, vk::CompareOp::LESS_OR_EQUAL, false, false,
        )?;
        let sky_cube_pipe = Self::create_pipeline_inner(
            device, sky_layout, render_pass, sky_vert, sky_cube_frag, width, height, samples, 0,
            true, false, vk::CompareOp::LESS_OR_EQUAL, false, false,
        )?;
        let floor_pipe = Self::create_pipeline_inner(
            device, floor_layout, render_pass, floor_vert, floor_frag, width, height, samples, 0,
            true, true, vk::CompareOp::LESS, false, false,
        )?;
        let mesh_opaque_pipe = Self::create_pipeline_inner(
            device, mesh_layout, render_pass, mesh_vert, mesh_frag, width, height, samples, 2,
            true, true, vk::CompareOp::LESS, false, true,
        )?;
        let mesh_alpha_pipe = Self::create_pipeline_inner(
            device, mesh_layout, render_pass, mesh_vert, mesh_frag, width, height, samples, 2,
            true, false, vk::CompareOp::LESS, true, true,
        )?;
        let mesh_pbr_opaque_pipe = Self::create_pipeline_inner(
            device, mesh_pbr_layout, render_pass, mesh_pbr_vert, mesh_pbr_frag, width, height,
            samples, 3, true, true, vk::CompareOp::LESS, false, true,
        )?;
        let mesh_pbr_opaque_ds_pipe = Self::create_pipeline_inner(
            device, mesh_pbr_layout, render_pass, mesh_pbr_vert, mesh_pbr_frag, width, height,
            samples, 3, true, true, vk::CompareOp::LESS, false, false,
        )?;
        // Alpha cutout via discard: writes depth and renders double-sided for foliage/planes.
        let mesh_pbr_mask_pipe = Self::create_pipeline_inner(
            device, mesh_pbr_layout, render_pass, mesh_pbr_vert, mesh_pbr_frag, width, height,
            samples, 3, true, true, vk::CompareOp::LESS, false, false,
        )?;
        let mesh_pbr_alpha_pipe = Self::create_pipeline_inner(
            device, mesh_pbr_layout, render_pass, mesh_pbr_vert, mesh_pbr_frag, width, height,
            samples, 3, true, false, vk::CompareOp::LESS, true, false,
        )?;
        let ui_quad_pipe = Self::create_pipeline_inner(
            device, sign_layout, render_pass, sign_vert, sign_frag, width, height, samples, 0,
            true, false, vk::CompareOp::LESS_OR_EQUAL, true, false,
        )?;
        let ui_overlay_pipe = Self::create_pipeline_inner(
            device, sign_layout, render_pass, sign_vert, sign_frag, width, height, samples, 0,
            false, false, vk::CompareOp::ALWAYS, true, false,
        )?;

        unsafe {
            for m in [
                sky_vert,
                sky_void_frag,
                sky_cube_frag,
                floor_vert,
                floor_frag,
                mesh_vert,
                mesh_frag,
                mesh_pbr_vert,
                mesh_pbr_frag,
                sign_vert,
                sign_frag,
            ] {
                device.destroy_shader_module(m, None);
            }
        }

        Ok(ScenePipes {
            sky_void_pipe,
            sky_cube_pipe,
            floor_pipe,
            mesh_opaque_pipe,
            mesh_alpha_pipe,
            mesh_pbr_opaque_pipe,
            mesh_pbr_opaque_ds_pipe,
            mesh_pbr_mask_pipe,
            mesh_pbr_alpha_pipe,
            ui_quad_pipe,
            ui_overlay_pipe,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn create_pipeline_inner(
        device: &ash::Device,
        layout: vk::PipelineLayout,
        render_pass: vk::RenderPass,
        vert: vk::ShaderModule,
        frag: vk::ShaderModule,
        width: u32,
        height: u32,
        samples: vk::SampleCountFlags,
        vertex_attrs: usize, // 0 = none, 2 = pos+normal, 3 = pos+normal+uv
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
            .stride(std::mem::size_of::<PbrVertex>() as u32)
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
            vk::VertexInputAttributeDescription::default()
                .location(2)
                .binding(0)
                .format(vk::Format::R32G32_SFLOAT)
                .offset(24),
        ];
        let vi = if vertex_attrs > 0 {
            vk::PipelineVertexInputStateCreateInfo::default()
                .vertex_binding_descriptions(&v_bindings)
                .vertex_attribute_descriptions(&v_attrs[..vertex_attrs])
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

    pub fn wait_all_in_flight(&self) -> Result<()> {
        unsafe {
            self.device
                .wait_for_fences(&self.frame_fences, true, u64::MAX)?;
        }
        Ok(())
    }

    fn bake_sky(&mut self, backdrop_id: i32, time: f32) -> Result<()> {
        self.wait_all_in_flight()?;
        let d = &self.device;
        let cmd_buf = self.aux_cmd_buf;
        unsafe {
            d.reset_command_buffer(cmd_buf, vk::CommandBufferResetFlags::empty())?;
            d.begin_command_buffer(
                cmd_buf,
                &vk::CommandBufferBeginInfo::default()
                    .flags(vk::CommandBufferUsageFlags::ONE_TIME_SUBMIT),
            )?;
            d.cmd_bind_pipeline(cmd_buf, vk::PipelineBindPoint::GRAPHICS, self.bake_pipe);
            for (face, &fb) in self.cube_fbs.iter().enumerate() {
                d.cmd_begin_render_pass(
                    cmd_buf,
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
                    cmd_buf,
                    self.bake_pipe_layout,
                    vk::ShaderStageFlags::VERTEX | vk::ShaderStageFlags::FRAGMENT,
                    0,
                    bytes,
                );
                d.cmd_draw(cmd_buf, 3, 1, 0, 0);
                d.cmd_end_render_pass(cmd_buf);
            }
            d.end_command_buffer(cmd_buf)?;
            d.reset_fences(&[self.aux_fence])?;
            let cmds = [cmd_buf];
            d.queue_submit(
                self.queue,
                &[vk::SubmitInfo::default().command_buffers(&cmds)],
                self.aux_fence,
            )?;
            d.wait_for_fences(&[self.aux_fence], true, u64::MAX)?;
        }
        self.baked_id = backdrop_id;
        log::info!("Baked cubemap sky for backdrop_id={backdrop_id}");
        Ok(())
    }

    pub fn upload_sign_atlas(&self, rgba: &[u8]) -> Result<()> {
        if rgba.len() != ATLAS_BYTES {
            anyhow::bail!("sign atlas size mismatch: {}", rgba.len());
        }
        self.wait_all_in_flight()?;
        let d = &self.device;
        let cmd_buf = self.aux_cmd_buf;
        unsafe {
            let ptr = d.map_memory(
                self.sign_stage_mem,
                0,
                ATLAS_BYTES as vk::DeviceSize,
                vk::MemoryMapFlags::empty(),
            )?;
            std::ptr::copy_nonoverlapping(rgba.as_ptr(), ptr.cast::<u8>(), ATLAS_BYTES);
            d.unmap_memory(self.sign_stage_mem);

            d.reset_command_buffer(cmd_buf, vk::CommandBufferResetFlags::empty())?;
            d.begin_command_buffer(
                cmd_buf,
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
            let to_dst = [vk::ImageMemoryBarrier::default()
                .old_layout(vk::ImageLayout::UNDEFINED)
                .new_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL)
                .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                .image(self.sign_img)
                .subresource_range(subrange)
                .src_access_mask(vk::AccessFlags::empty())
                .dst_access_mask(vk::AccessFlags::TRANSFER_WRITE)];
            d.cmd_pipeline_barrier(
                cmd_buf,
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
                    width: ATLAS_WIDTH as u32,
                    height: ATLAS_HEIGHT as u32,
                    depth: 1,
                })];
            d.cmd_copy_buffer_to_image(
                cmd_buf,
                self.sign_stage_buf,
                self.sign_img,
                vk::ImageLayout::TRANSFER_DST_OPTIMAL,
                &region,
            );
            let to_read = [vk::ImageMemoryBarrier::default()
                .old_layout(vk::ImageLayout::TRANSFER_DST_OPTIMAL)
                .new_layout(vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL)
                .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                .image(self.sign_img)
                .subresource_range(subrange)
                .src_access_mask(vk::AccessFlags::TRANSFER_WRITE)
                .dst_access_mask(vk::AccessFlags::SHADER_READ)];
            d.cmd_pipeline_barrier(
                cmd_buf,
                vk::PipelineStageFlags::TRANSFER,
                vk::PipelineStageFlags::FRAGMENT_SHADER,
                vk::DependencyFlags::empty(),
                &[],
                &[],
                &to_read,
            );
            d.end_command_buffer(cmd_buf)?;
            d.reset_fences(&[self.aux_fence])?;
            let cmds = [cmd_buf];
            d.queue_submit(
                self.queue,
                &[vk::SubmitInfo::default().command_buffers(&cmds)],
                self.aux_fence,
            )?;
            d.wait_for_fences(&[self.aux_fence], true, u64::MAX)?;
        }
        Ok(())
    }

    pub fn backdrop_id(&self) -> &'static str {
        self.current_backdrop.id
    }

    #[allow(clippy::too_many_arguments)]
    unsafe fn draw_prim_list(
        &self,
        cmd_buf: vk::CommandBuffer,
        vp: &[Mat4; 2],
        primitives: &[RenderPrimitive],
        alpha_blend: bool,
    ) {
        let d = &self.device;
        for prim in primitives.iter().filter(|p| p.alpha_blend == alpha_blend) {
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
                mvp: [
                    (vp[0] * model).to_cols_array_2d(),
                    (vp[1] * model).to_cols_array_2d(),
                ],
                model: model.to_cols_array_2d(),
                color: prim.color,
                emissive: prim.emissive,
            };
            d.cmd_push_constants(
                cmd_buf,
                self.mesh_layout,
                vk::ShaderStageFlags::VERTEX,
                0,
                std::slice::from_raw_parts(
                    (&pc as *const MeshPc).cast::<u8>(),
                    std::mem::size_of::<MeshPc>(),
                ),
            );
            let r = match prim.kind {
                PrimitiveKind::Box => &self.unit_ranges.box_range,
                PrimitiveKind::Sphere => &self.unit_ranges.sphere_range,
                PrimitiveKind::Cylinder => &self.unit_ranges.cyl_range,
                PrimitiveKind::Cone => &self.unit_ranges.cone_range,
            };
            d.cmd_draw(cmd_buf, r.vertex_count, 1, r.first_vertex, 0);
        }
    }

    unsafe fn draw_pbr_list(
        &self,
        cmd_buf: vk::CommandBuffer,
        vp: &[Mat4; 2],
        pbr_draws: &[PbrMeshDraw],
        pipes: &ScenePipes,
        pass_kind: u8, // 0 = opaque, 1 = mask, 2 = alpha
    ) {
        let d = &self.device;
        let mut cur_pipe = vk::Pipeline::null();
        let mut cur_vbo = vk::Buffer::null();
        let mut cur_ibo = vk::Buffer::null();
        let mut cur_set = vk::DescriptorSet::null();

        for draw in pbr_draws {
            let is_mask = !draw.alpha_blend && draw.params[2] > 0.0;
            let matches = match pass_kind {
                0 => !draw.alpha_blend && !is_mask,
                1 => is_mask,
                _ => draw.alpha_blend,
            };
            if !matches || draw.count == 0 {
                continue;
            }
            let pipe = match pass_kind {
                0 if draw.double_sided => pipes.mesh_pbr_opaque_ds_pipe,
                0 => pipes.mesh_pbr_opaque_pipe,
                1 => pipes.mesh_pbr_mask_pipe,
                _ => pipes.mesh_pbr_alpha_pipe,
            };
            if pipe != cur_pipe {
                d.cmd_bind_pipeline(cmd_buf, vk::PipelineBindPoint::GRAPHICS, pipe);
                cur_pipe = pipe;
            }
            if draw.vbo != cur_vbo {
                d.cmd_bind_vertex_buffers(cmd_buf, 0, &[draw.vbo], &[0]);
                cur_vbo = draw.vbo;
            }
            if let Some(ibo) = draw.ibo {
                if ibo != cur_ibo {
                    d.cmd_bind_index_buffer(cmd_buf, ibo, 0, vk::IndexType::UINT32);
                    cur_ibo = ibo;
                }
            }
            if draw.tex_set != cur_set {
                d.cmd_bind_descriptor_sets(
                    cmd_buf,
                    vk::PipelineBindPoint::GRAPHICS,
                    self.mesh_pbr_layout,
                    0,
                    &[draw.tex_set],
                    &[],
                );
                cur_set = draw.tex_set;
            }
            let pc = MeshPbrPc {
                mvp: [
                    (vp[0] * draw.model).to_cols_array_2d(),
                    (vp[1] * draw.model).to_cols_array_2d(),
                ],
                model: draw.model.to_cols_array_2d(),
                base_color: draw.base_color,
                emissive: draw.emissive,
                params: draw.params,
            };
            d.cmd_push_constants(
                cmd_buf,
                self.mesh_pbr_layout,
                vk::ShaderStageFlags::VERTEX | vk::ShaderStageFlags::FRAGMENT,
                0,
                std::slice::from_raw_parts(
                    (&pc as *const MeshPbrPc).cast::<u8>(),
                    std::mem::size_of::<MeshPbrPc>(),
                ),
            );
            if draw.ibo.is_some() {
                d.cmd_draw_indexed(cmd_buf, draw.count, 1, draw.first_or_index_offset, 0, 0);
            } else {
                d.cmd_draw(cmd_buf, draw.count, 1, draw.first_or_index_offset, 0);
            }
        }
    }

    unsafe fn draw_textured_quads(
        &self,
        cmd_buf: vk::CommandBuffer,
        vp: &[Mat4; 2],
        quads: &[TexturedQuadDraw],
        depth_test: bool,
    ) {
        let d = &self.device;
        let mut cur_set = vk::DescriptorSet::null();
        for q in quads.iter().filter(|q| q.depth_test == depth_test) {
            if q.tex_set != cur_set {
                d.cmd_bind_descriptor_sets(
                    cmd_buf,
                    vk::PipelineBindPoint::GRAPHICS,
                    self.sign_layout,
                    0,
                    &[q.tex_set],
                    &[],
                );
                cur_set = q.tex_set;
            }
            let pc = SignPc {
                mvp: [
                    (vp[0] * q.model).to_cols_array_2d(),
                    (vp[1] * q.model).to_cols_array_2d(),
                ],
                uv_rect: q.uv_rect,
                tint: q.tint,
            };
            d.cmd_push_constants(
                cmd_buf,
                self.sign_layout,
                vk::ShaderStageFlags::VERTEX,
                0,
                std::slice::from_raw_parts(
                    (&pc as *const SignPc).cast::<u8>(),
                    std::mem::size_of::<SignPc>(),
                ),
            );
            d.cmd_draw(cmd_buf, 6, 1, 0, 0);
        }
    }

    unsafe fn draw_sign_quads(
        &self,
        cmd_buf: vk::CommandBuffer,
        vp: &[Mat4; 2],
        signs: &[SignQuad],
        pipe: vk::Pipeline,
    ) {
        if signs.is_empty() {
            return;
        }
        let d = &self.device;
        d.cmd_bind_pipeline(cmd_buf, vk::PipelineBindPoint::GRAPHICS, pipe);
        d.cmd_bind_descriptor_sets(
            cmd_buf,
            vk::PipelineBindPoint::GRAPHICS,
            self.sign_layout,
            0,
            &[self.sign_set],
            &[],
        );
        for sign in signs {
            let model = Mat4::from_scale_rotation_translation(
                Vec3::new(sign.width_m, sign.height_m, 1.0),
                Quat::from_xyzw(
                    sign.rotation[0],
                    sign.rotation[1],
                    sign.rotation[2],
                    sign.rotation[3],
                )
                .normalize(),
                Vec3::from_array(sign.position),
            );
            let pc = SignPc {
                mvp: [
                    (vp[0] * model).to_cols_array_2d(),
                    (vp[1] * model).to_cols_array_2d(),
                ],
                uv_rect: sign.uv_rect,
                tint: sign.tint,
            };
            d.cmd_push_constants(
                cmd_buf,
                self.sign_layout,
                vk::ShaderStageFlags::VERTEX,
                0,
                std::slice::from_raw_parts(
                    (&pc as *const SignPc).cast::<u8>(),
                    std::mem::size_of::<SignPc>(),
                ),
            );
            d.cmd_draw(cmd_buf, 6, 1, 0, 0);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render_frame(
        &mut self,
        xr_ctx: &XrContext,
        swapchain_index: usize,
        view_mats: [Mat4; 2],
        proj_mats: [Mat4; 2],
        primitives: &[RenderPrimitive],
        pbr_draws: &[PbrMeshDraw],
        signs: &[SignQuad],
        textured_quads: &[TexturedQuadDraw],
        videos: &mut [VideoQuadInput<'_>; 2],
        elapsed_sec: f32,
    ) -> Result<()> {
        let slot = self.frame_slot;
        self.frame_slot = (slot + 1) % FRAMES_IN_FLIGHT;
        let cmd_buf = self.frame_cmd_bufs[slot];
        let fence = self.frame_fences[slot];

        let d = &self.device;
        let vp = [proj_mats[0] * view_mats[0], proj_mats[1] * view_mats[1]];
        let inv_rot_vp = [
            (proj_mats[0] * Mat4::from_mat3(glam::Mat3::from_mat4(view_mats[0]))).inverse(),
            (proj_mats[1] * Mat4::from_mat3(glam::Mat3::from_mat4(view_mats[1]))).inverse(),
        ];

        unsafe {
            d.wait_for_fences(&[fence], true, u64::MAX)?;
            d.reset_command_buffer(cmd_buf, vk::CommandBufferResetFlags::empty())?;
            d.begin_command_buffer(
                cmd_buf,
                &vk::CommandBufferBeginInfo::default()
                    .flags(vk::CommandBufferUsageFlags::ONE_TIME_SUBMIT),
            )?;

            // Reclaim finished DMA-BUFs for this slot and record newest NV12 -> RGBA + mipmaps.
            for (i, v) in videos.iter_mut().enumerate() {
                v.layer.reclaim_slot(d, slot);
                if let Err(e) = v.layer.record_upload_if_ready(xr_ctx, cmd_buf, slot) {
                    log::warn!("video[{i}] upload error: {e:#}");
                }
                if let Some(view) = v.layer.sampled_view() {
                    if self.bound_video_views[i] != view {
                        let img_info = [vk::DescriptorImageInfo::default()
                            .sampler(self.video_sampler)
                            .image_view(view)
                            .image_layout(vk::ImageLayout::SHADER_READ_ONLY_OPTIMAL)];
                        d.update_descriptor_sets(
                            &[vk::WriteDescriptorSet::default()
                                .dst_set(self.video_sets[i])
                                .dst_binding(0)
                                .descriptor_type(vk::DescriptorType::COMBINED_IMAGE_SAMPLER)
                                .image_info(&img_info)],
                            &[],
                        );
                        self.bound_video_views[i] = view;
                    }
                }
            }

            let clears = [
                vk::ClearValue {
                    color: vk::ClearColorValue {
                        float32: [0.002, 0.006, 0.015, 1.0],
                    },
                },
                vk::ClearValue::default(),
                vk::ClearValue {
                    depth_stencil: vk::ClearDepthStencilValue { depth: 1.0, stencil: 0 },
                },
                vk::ClearValue::default(),
            ];
            let clear_len = if self.has_depth_resolve { 4 } else { 3 };

            d.cmd_begin_render_pass(
                cmd_buf,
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
                    .clear_values(&clears[..clear_len]),
                vk::SubpassContents::INLINE,
            );

            // 1. Floor + anti-aliased grid.
            d.cmd_bind_pipeline(cmd_buf, vk::PipelineBindPoint::GRAPHICS, self.main_pipes.floor_pipe);
            let fpc = FloorPc {
                vp: [vp[0].to_cols_array_2d(), vp[1].to_cols_array_2d()],
                floor_color: self.current_backdrop.floor_color(),
                grid_center_color: self.current_backdrop.grid_center_color(),
                grid_color: self.current_backdrop.grid_color(),
            };
            d.cmd_push_constants(
                cmd_buf,
                self.floor_layout,
                vk::ShaderStageFlags::VERTEX | vk::ShaderStageFlags::FRAGMENT,
                0,
                std::slice::from_raw_parts(
                    (&fpc as *const FloorPc).cast::<u8>(),
                    std::mem::size_of::<FloorPc>(),
                ),
            );
            d.cmd_draw(cmd_buf, 6, 1, 0, 0);

            // 2. Opaque untextured primitives.
            d.cmd_bind_vertex_buffers(cmd_buf, 0, &[self.vbo], &[0]);
            d.cmd_bind_pipeline(
                cmd_buf,
                vk::PipelineBindPoint::GRAPHICS,
                self.main_pipes.mesh_opaque_pipe,
            );
            self.draw_prim_list(cmd_buf, &vp, primitives, false);

            // 3. Opaque & alpha-cutout PBR meshes (GLB models + textured world shapes).
            self.draw_pbr_list(cmd_buf, &vp, pbr_draws, &self.main_pipes, 0);
            self.draw_pbr_list(cmd_buf, &vp, pbr_draws, &self.main_pipes, 1);

            // 4. Inline mipmapped video quads (welded into the main projection layer — 3bf8e32).
            let any_video = videos
                .iter()
                .any(|v| v.visible && v.layer.sampled_view().is_some());
            if any_video {
                d.cmd_bind_pipeline(cmd_buf, vk::PipelineBindPoint::GRAPHICS, self.video_pipe);
                for (i, v) in videos.iter().enumerate() {
                    if !v.visible || v.layer.sampled_view().is_none() {
                        continue;
                    }
                    d.cmd_bind_descriptor_sets(
                        cmd_buf,
                        vk::PipelineBindPoint::GRAPHICS,
                        self.sign_layout,
                        0,
                        &[self.video_sets[i]],
                        &[],
                    );
                    let pc = SignPc {
                        mvp: [
                            (vp[0] * v.model).to_cols_array_2d(),
                            (vp[1] * v.model).to_cols_array_2d(),
                        ],
                        uv_rect: [0.0, 0.0, 1.0, 1.0],
                        tint: [1.0; 4],
                    };
                    d.cmd_push_constants(
                        cmd_buf,
                        self.sign_layout,
                        vk::ShaderStageFlags::VERTEX,
                        0,
                        std::slice::from_raw_parts(
                            (&pc as *const SignPc).cast::<u8>(),
                            std::mem::size_of::<SignPc>(),
                        ),
                    );
                    d.cmd_draw(cmd_buf, 6, 1, 0, 0);
                }
            }

            // 5. Sky drawn after solids (depth LESS_OR_EQUAL at z=1.0 skips occluded pixels).
            let sky_pipe = if self.current_backdrop.cheap_sky {
                self.main_pipes.sky_void_pipe
            } else {
                self.main_pipes.sky_cube_pipe
            };
            d.cmd_bind_pipeline(cmd_buf, vk::PipelineBindPoint::GRAPHICS, sky_pipe);
            if !self.current_backdrop.cheap_sky {
                d.cmd_bind_descriptor_sets(
                    cmd_buf,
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
                cmd_buf,
                self.sky_layout,
                vk::ShaderStageFlags::VERTEX,
                0,
                std::slice::from_raw_parts(
                    (&spc as *const SkyPc).cast::<u8>(),
                    std::mem::size_of::<SkyPc>(),
                ),
            );
            d.cmd_draw(cmd_buf, 3, 1, 0, 0);

            // 6. Alpha-blended untextured primitives.
            d.cmd_bind_vertex_buffers(cmd_buf, 0, &[self.vbo], &[0]);
            d.cmd_bind_pipeline(
                cmd_buf,
                vk::PipelineBindPoint::GRAPHICS,
                self.main_pipes.mesh_alpha_pipe,
            );
            self.draw_prim_list(cmd_buf, &vp, primitives, true);

            // 7. Alpha-blended PBR meshes.
            self.draw_pbr_list(cmd_buf, &vp, pbr_draws, &self.main_pipes, 2);

            // 8. Depth-tested UI quads (WristMenu, LobbyDrawer, Nameplate, Desk TV/plates, labels) + Notice Board.
            self.draw_sign_quads(cmd_buf, &vp, signs, self.main_pipes.ui_quad_pipe);
            if textured_quads.iter().any(|q| q.depth_test) {
                d.cmd_bind_pipeline(cmd_buf, vk::PipelineBindPoint::GRAPHICS, self.main_pipes.ui_quad_pipe);
                self.draw_textured_quads(cmd_buf, &vp, textured_quads, true);
            }

            // 9. Depth-disabled overlay quads (CaptionPanel, TalkIndicator, pointer dots).
            if textured_quads.iter().any(|q| !q.depth_test) {
                d.cmd_bind_pipeline(cmd_buf, vk::PipelineBindPoint::GRAPHICS, self.main_pipes.ui_overlay_pipe);
                self.draw_textured_quads(cmd_buf, &vp, textured_quads, false);
            }

            d.cmd_end_render_pass(cmd_buf);
            d.end_command_buffer(cmd_buf)?;
            d.reset_fences(&[fence])?;
            let cmds = [cmd_buf];
            d.queue_submit(
                self.queue,
                &[vk::SubmitInfo::default().command_buffers(&cmds)],
                fence,
            )?;
        }
        Ok(())
    }

    /// Renders a privacy-safe single-view screenshot into an offscreen 4:3 target.
    /// Structurally omits `VideoLayer` / `video_pipe`.
    #[allow(clippy::too_many_arguments)]
    pub fn render_offscreen_capture(
        &self,
        capture_rp: vk::RenderPass,
        capture_fb: vk::Framebuffer,
        resolve_img: vk::Image,
        readback_buf: vk::Buffer,
        readback_mem: vk::DeviceMemory,
        readback_bytes: usize,
        width: u32,
        height: u32,
        pipes: &ScenePipes,
        view_mat: Mat4,
        proj_mat: Mat4,
        primitives: &[RenderPrimitive],
        pbr_draws: &[PbrMeshDraw],
        signs: &[SignQuad],
        textured_quads: &[TexturedQuadDraw],
        elapsed_sec: f32,
    ) -> Result<Vec<u8>> {
        let d = &self.device;
        let cmd_buf = self.aux_cmd_buf;
        let vp_one = proj_mat * view_mat;
        let vp = [vp_one, vp_one];
        let inv_one = (proj_mat * Mat4::from_mat3(glam::Mat3::from_mat4(view_mat))).inverse();
        let inv_rot_vp = [inv_one, inv_one];

        unsafe {
            d.reset_command_buffer(cmd_buf, vk::CommandBufferResetFlags::empty())?;
            d.begin_command_buffer(
                cmd_buf,
                &vk::CommandBufferBeginInfo::default()
                    .flags(vk::CommandBufferUsageFlags::ONE_TIME_SUBMIT),
            )?;

            let clears = [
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
            d.cmd_begin_render_pass(
                cmd_buf,
                &vk::RenderPassBeginInfo::default()
                    .render_pass(capture_rp)
                    .framebuffer(capture_fb)
                    .render_area(vk::Rect2D {
                        offset: vk::Offset2D { x: 0, y: 0 },
                        extent: vk::Extent2D { width, height },
                    })
                    .clear_values(&clears),
                vk::SubpassContents::INLINE,
            );

            // Floor.
            d.cmd_bind_pipeline(cmd_buf, vk::PipelineBindPoint::GRAPHICS, pipes.floor_pipe);
            let fpc = FloorPc {
                vp: [vp[0].to_cols_array_2d(), vp[1].to_cols_array_2d()],
                floor_color: self.current_backdrop.floor_color(),
                grid_center_color: self.current_backdrop.grid_center_color(),
                grid_color: self.current_backdrop.grid_color(),
            };
            d.cmd_push_constants(
                cmd_buf,
                self.floor_layout,
                vk::ShaderStageFlags::VERTEX | vk::ShaderStageFlags::FRAGMENT,
                0,
                std::slice::from_raw_parts(
                    (&fpc as *const FloorPc).cast::<u8>(),
                    std::mem::size_of::<FloorPc>(),
                ),
            );
            d.cmd_draw(cmd_buf, 6, 1, 0, 0);

            // Opaque primitives + PBR meshes.
            d.cmd_bind_vertex_buffers(cmd_buf, 0, &[self.vbo], &[0]);
            d.cmd_bind_pipeline(cmd_buf, vk::PipelineBindPoint::GRAPHICS, pipes.mesh_opaque_pipe);
            self.draw_prim_list(cmd_buf, &vp, primitives, false);
            self.draw_pbr_list(cmd_buf, &vp, pbr_draws, pipes, 0);
            self.draw_pbr_list(cmd_buf, &vp, pbr_draws, pipes, 1);

            // Sky (no video ever bound here).
            let sky_pipe = if self.current_backdrop.cheap_sky {
                pipes.sky_void_pipe
            } else {
                pipes.sky_cube_pipe
            };
            d.cmd_bind_pipeline(cmd_buf, vk::PipelineBindPoint::GRAPHICS, sky_pipe);
            if !self.current_backdrop.cheap_sky {
                d.cmd_bind_descriptor_sets(
                    cmd_buf,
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
                cmd_buf,
                self.sky_layout,
                vk::ShaderStageFlags::VERTEX,
                0,
                std::slice::from_raw_parts(
                    (&spc as *const SkyPc).cast::<u8>(),
                    std::mem::size_of::<SkyPc>(),
                ),
            );
            d.cmd_draw(cmd_buf, 3, 1, 0, 0);

            // Alpha primitives + PBR meshes + signs + depth-tested UI quads.
            d.cmd_bind_vertex_buffers(cmd_buf, 0, &[self.vbo], &[0]);
            d.cmd_bind_pipeline(cmd_buf, vk::PipelineBindPoint::GRAPHICS, pipes.mesh_alpha_pipe);
            self.draw_prim_list(cmd_buf, &vp, primitives, true);
            self.draw_pbr_list(cmd_buf, &vp, pbr_draws, pipes, 2);

            self.draw_sign_quads(cmd_buf, &vp, signs, pipes.ui_quad_pipe);
            if textured_quads.iter().any(|q| q.depth_test) {
                d.cmd_bind_pipeline(cmd_buf, vk::PipelineBindPoint::GRAPHICS, pipes.ui_quad_pipe);
                self.draw_textured_quads(cmd_buf, &vp, textured_quads, true);
            }

            d.cmd_end_render_pass(cmd_buf);

            // Synchronize resolve image write -> transfer copy to host readback buffer.
            let barrier = [vk::ImageMemoryBarrier::default()
                .old_layout(vk::ImageLayout::TRANSFER_SRC_OPTIMAL)
                .new_layout(vk::ImageLayout::TRANSFER_SRC_OPTIMAL)
                .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                .image(resolve_img)
                .subresource_range(vk::ImageSubresourceRange {
                    aspect_mask: vk::ImageAspectFlags::COLOR,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                })
                .src_access_mask(vk::AccessFlags::COLOR_ATTACHMENT_WRITE)
                .dst_access_mask(vk::AccessFlags::TRANSFER_READ)];
            d.cmd_pipeline_barrier(
                cmd_buf,
                vk::PipelineStageFlags::COLOR_ATTACHMENT_OUTPUT,
                vk::PipelineStageFlags::TRANSFER,
                vk::DependencyFlags::empty(),
                &[],
                &[],
                &barrier,
            );
            let copy = [vk::BufferImageCopy::default()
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
            d.cmd_copy_image_to_buffer(
                cmd_buf,
                resolve_img,
                vk::ImageLayout::TRANSFER_SRC_OPTIMAL,
                readback_buf,
                &copy,
            );
            d.end_command_buffer(cmd_buf)?;
            d.reset_fences(&[self.aux_fence])?;
            let cmds = [cmd_buf];
            d.queue_submit(
                self.queue,
                &[vk::SubmitInfo::default().command_buffers(&cmds)],
                self.aux_fence,
            )?;
            d.wait_for_fences(&[self.aux_fence], true, u64::MAX)?;

            let ptr = d.map_memory(
                readback_mem,
                0,
                readback_bytes as vk::DeviceSize,
                vk::MemoryMapFlags::empty(),
            )?;
            let mut out = vec![0u8; readback_bytes];
            std::ptr::copy_nonoverlapping(ptr.cast::<u8>(), out.as_mut_ptr(), readback_bytes);
            d.unmap_memory(readback_mem);
            Ok(out)
        }
    }
}

impl Drop for VkRenderer {
    fn drop(&mut self) {
        let d = &self.device;
        unsafe {
            let _ = d.device_wait_idle();
            d.destroy_buffer(self.vbo, None);
            d.free_memory(self.vbo_mem, None);
            self.main_pipes.destroy(d);
            d.destroy_pipeline(self.video_pipe, None);
            d.destroy_pipeline(self.bake_pipe, None);
            for l in [
                self.sky_layout,
                self.floor_layout,
                self.mesh_layout,
                self.mesh_pbr_layout,
                self.sign_layout,
                self.bake_pipe_layout,
            ] {
                d.destroy_pipeline_layout(l, None);
            }
            d.destroy_sampler(self.video_sampler, None);
            d.destroy_buffer(self.sign_stage_buf, None);
            d.free_memory(self.sign_stage_mem, None);
            d.destroy_sampler(self.sign_sampler, None);
            d.destroy_image_view(self.sign_view, None);
            d.destroy_image(self.sign_img, None);
            d.free_memory(self.sign_mem, None);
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

            d.destroy_fence(self.aux_fence, None);
            for fence in self.frame_fences {
                d.destroy_fence(fence, None);
            }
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
