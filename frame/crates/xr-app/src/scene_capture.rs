//! Privacy-safe single-view 4:3 offscreen Vulkan screenshot capture (`CaptureView::{Player, Overview, Top}`).
//!
//! Matches `web/src/scene/sceneCapture.ts`.
//!
//! **STRICT PRIVACY INVARIANT:** This module has no access to `VideoLayer`, `VideoQuadInput`,
//! or `video_pipe` — it is structurally impossible for a shared screen video frame to appear in
//! any captured screenshot. Callers additionally draw both virtual screens as blank idle panels
//! and hide `CaptionPanel`, `TalkIndicator`, hover highlights, and (for non-`Player` views)
//! `WristMenu` / `LobbyDrawer`.

use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{self, JoinHandle};

use anyhow::{Context, Result};
use ash::vk;
use base64::Engine as _;
use glam::{Mat4, Quat, Vec3};
use image::codecs::jpeg::JpegEncoder;
use image::{ColorType, RgbaImage};
use vr_lobby_avatar::RenderPrimitive;
use vr_lobby_rules::{
    CaptureView, Screenshot, CAPTURE_DEFAULT_WIDTH, CAPTURE_MAX_WIDTH, CAPTURE_MIN_WIDTH,
    SCREENSHOT_INTERVAL_MS,
};

use crate::ui_text::SignQuad;
use crate::vk_renderer::{PbrMeshDraw, ScenePipes, TexturedQuadDraw, VkRenderer};

const ASPECT: f32 = 4.0 / 3.0;
const JPEG_QUALITY: u8 = 85;
const MSAA_SAMPLES: vk::SampleCountFlags = vk::SampleCountFlags::TYPE_4;

pub struct PendingScreenshotRequest {
    pub conn_id: u64,
    pub id: u64,
    pub view: CaptureView,
    pub width: u32,
}

pub struct CompletedScreenshot {
    pub conn_id: u64,
    pub id: u64,
    pub result: Result<Screenshot, String>,
}

struct EncodeJob {
    conn_id: u64,
    id: u64,
    view: CaptureView,
    width: u32,
    height: u32,
    rgba: Vec<u8>,
}

struct CaptureTarget {
    width: u32,
    height: u32,
    msaa_color_img: vk::Image,
    msaa_color_mem: vk::DeviceMemory,
    msaa_color_view: vk::ImageView,
    resolve_img: vk::Image,
    resolve_mem: vk::DeviceMemory,
    resolve_view: vk::ImageView,
    msaa_depth_img: vk::Image,
    msaa_depth_mem: vk::DeviceMemory,
    msaa_depth_view: vk::ImageView,
    fb: vk::Framebuffer,
    readback_buf: vk::Buffer,
    readback_mem: vk::DeviceMemory,
    readback_bytes: usize,
    pipes: ScenePipes,
}

impl CaptureTarget {
    fn destroy(&mut self, d: &ash::Device) {
        unsafe {
            self.pipes.destroy(d);
            d.destroy_framebuffer(self.fb, None);
            d.destroy_buffer(self.readback_buf, None);
            d.free_memory(self.readback_mem, None);
            d.destroy_image_view(self.msaa_depth_view, None);
            d.destroy_image(self.msaa_depth_img, None);
            d.free_memory(self.msaa_depth_mem, None);
            d.destroy_image_view(self.resolve_view, None);
            d.destroy_image(self.resolve_img, None);
            d.free_memory(self.resolve_mem, None);
            d.destroy_image_view(self.msaa_color_view, None);
            d.destroy_image(self.msaa_color_img, None);
            d.free_memory(self.msaa_color_mem, None);
        }
    }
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

fn vulkan_perspective(fov_y_deg: f32, aspect: f32, near: f32, far: f32) -> Mat4 {
    let f = 1.0 / (fov_y_deg.to_radians() * 0.5).tan();
    Mat4::from_cols_array(&[
        f / aspect,
        0.0,
        0.0,
        0.0,
        0.0,
        -f, // Vulkan clip Y points down so framebuffer row 0 is the top of the image.
        0.0,
        0.0,
        0.0,
        0.0,
        -far / (far - near),
        -1.0,
        0.0,
        0.0,
        -(far * near) / (far - near),
        0.0,
    ])
}

fn look_at_rh(eye: Vec3, target: Vec3, up: Vec3) -> Mat4 {
    let f = (target - eye).normalize();
    let s = f.cross(up).normalize();
    let u = s.cross(f);
    Mat4::from_cols(
        glam::Vec4::new(s.x, u.x, -f.x, 0.0),
        glam::Vec4::new(s.y, u.y, -f.y, 0.0),
        glam::Vec4::new(s.z, u.z, -f.z, 0.0),
        glam::Vec4::new(-s.dot(eye), -u.dot(eye), f.dot(eye), 1.0),
    )
}

pub fn capture_camera(view: CaptureView, head_pos: Vec3, head_quat: Quat) -> (Vec3, Mat4, Mat4) {
    match view {
        CaptureView::Player => {
            let v = Mat4::from_rotation_translation(head_quat.normalize(), head_pos).inverse();
            let p = vulkan_perspective(70.0, ASPECT, 0.05, 80.0);
            (head_pos, v, p)
        }
        CaptureView::Overview => {
            let eye = Vec3::new(0.0, 2.9, 4.3);
            let target = Vec3::new(0.0, 0.9, 0.3);
            let v = look_at_rh(eye, target, Vec3::Y);
            let p = vulkan_perspective(58.0, ASPECT, 0.05, 80.0);
            (eye, v, p)
        }
        CaptureView::Top => {
            let eye = Vec3::new(0.0, 6.5, 0.4);
            let target = Vec3::new(0.0, 0.0, 0.4);
            let v = look_at_rh(eye, target, Vec3::NEG_Z);
            let p = vulkan_perspective(55.0, ASPECT, 0.05, 80.0);
            (eye, v, p)
        }
    }
}

pub fn clamp_capture_size(width: Option<u32>) -> (u32, u32) {
    let w = width
        .unwrap_or(CAPTURE_DEFAULT_WIDTH)
        .clamp(CAPTURE_MIN_WIDTH, CAPTURE_MAX_WIDTH);
    let h = ((w as f32) / ASPECT).round().max(1.0) as u32;
    (w, h)
}

pub struct SceneCapture {
    render_pass: vk::RenderPass,
    target: Option<CaptureTarget>,
    last_shot_ms: f64,
    encode_tx: Option<Sender<EncodeJob>>,
    done_rx: Receiver<CompletedScreenshot>,
    encode_thread: Option<JoinHandle<()>>,
}

impl SceneCapture {
    pub fn new(device: &ash::Device) -> Result<Self> {
        // 1-view multiview render pass so existing GL_EXT_multiview shaders work verbatim
        // with gl_ViewIndex == 0 and exact pixel parity with the HMD render pass.
        let view_mask = [0b1u32];
        let attachments = [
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
                .final_layout(vk::ImageLayout::TRANSFER_SRC_OPTIMAL),
            vk::AttachmentDescription2::default()
                .format(vk::Format::D32_SFLOAT)
                .samples(MSAA_SAMPLES)
                .load_op(vk::AttachmentLoadOp::CLEAR)
                .store_op(vk::AttachmentStoreOp::DONT_CARE)
                .initial_layout(vk::ImageLayout::UNDEFINED)
                .final_layout(vk::ImageLayout::DEPTH_STENCIL_ATTACHMENT_OPTIMAL),
        ];
        let color_ref = [vk::AttachmentReference2::default()
            .attachment(0)
            .layout(vk::ImageLayout::COLOR_ATTACHMENT_OPTIMAL)];
        let resolve_ref = [vk::AttachmentReference2::default()
            .attachment(1)
            .layout(vk::ImageLayout::COLOR_ATTACHMENT_OPTIMAL)];
        let depth_ref = vk::AttachmentReference2::default()
            .attachment(2)
            .layout(vk::ImageLayout::DEPTH_STENCIL_ATTACHMENT_OPTIMAL);
        let subpasses = [vk::SubpassDescription2::default()
            .pipeline_bind_point(vk::PipelineBindPoint::GRAPHICS)
            .view_mask(0b1)
            .color_attachments(&color_ref)
            .resolve_attachments(&resolve_ref)
            .depth_stencil_attachment(&depth_ref)];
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
            .context("creating offscreen capture render pass")?;

        let (encode_tx, encode_rx) = mpsc::channel::<EncodeJob>();
        let (done_tx, done_rx) = mpsc::channel::<CompletedScreenshot>();
        let encode_thread = thread::Builder::new()
            .name("vr-lobby-jpeg-enc".into())
            .spawn(move || {
                while let Ok(job) = encode_rx.recv() {
                    let result = encode_rgba_jpeg_b64(&job.rgba, job.width, job.height).map(|data_b64| {
                        Screenshot {
                            mime: "image/jpeg".to_string(),
                            data_b64,
                            width: job.width,
                            height: job.height,
                            view: job.view,
                        }
                    });
                    let _ = done_tx.send(CompletedScreenshot {
                        conn_id: job.conn_id,
                        id: job.id,
                        result,
                    });
                }
            })
            .expect("spawning JPEG encoder thread");

        Ok(Self {
            render_pass,
            target: None,
            last_shot_ms: f64::NEG_INFINITY,
            encode_tx: Some(encode_tx),
            done_rx,
            encode_thread: Some(encode_thread),
        })
    }

    pub fn can_capture(&self, now_ms: f64) -> bool {
        now_ms - self.last_shot_ms >= SCREENSHOT_INTERVAL_MS as f64
    }

    pub fn try_recv_completed(&self) -> Option<CompletedScreenshot> {
        self.done_rx.try_recv().ok()
    }

    fn ensure_target(
        &mut self,
        renderer: &VkRenderer,
        mem_props: &vk::PhysicalDeviceMemoryProperties,
        width: u32,
        height: u32,
    ) -> Result<&CaptureTarget> {
        if self
            .target
            .as_ref()
            .is_some_and(|t| t.width == width && t.height == height)
        {
            return Ok(self.target.as_ref().unwrap());
        }
        let d = renderer.device();
        if let Some(mut old) = self.target.take() {
            old.destroy(d);
        }

        let create_img = |format: vk::Format,
                          samples: vk::SampleCountFlags,
                          usage: vk::ImageUsageFlags,
                          aspect: vk::ImageAspectFlags|
         -> Result<(vk::Image, vk::DeviceMemory, vk::ImageView)> {
            let img = unsafe {
                d.create_image(
                    &vk::ImageCreateInfo::default()
                        .image_type(vk::ImageType::TYPE_2D)
                        .format(format)
                        .extent(vk::Extent3D {
                            width,
                            height,
                            depth: 1,
                        })
                        .mip_levels(1)
                        .array_layers(1)
                        .samples(samples)
                        .tiling(vk::ImageTiling::OPTIMAL)
                        .usage(usage),
                    None,
                )?
            };
            let req = unsafe { d.get_image_memory_requirements(img) };
            let mt = find_mem(
                mem_props,
                req.memory_type_bits,
                vk::MemoryPropertyFlags::DEVICE_LOCAL,
            )
            .context("no device-local memory for capture target")?;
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
                        .view_type(vk::ImageViewType::TYPE_2D_ARRAY)
                        .format(format)
                        .subresource_range(vk::ImageSubresourceRange {
                            aspect_mask: aspect,
                            base_mip_level: 0,
                            level_count: 1,
                            base_array_layer: 0,
                            layer_count: 1,
                        }),
                    None,
                )?
            };
            Ok((img, mem, view))
        };

        let (msaa_color_img, msaa_color_mem, msaa_color_view) = create_img(
            vk::Format::R8G8B8A8_SRGB,
            MSAA_SAMPLES,
            vk::ImageUsageFlags::COLOR_ATTACHMENT | vk::ImageUsageFlags::TRANSIENT_ATTACHMENT,
            vk::ImageAspectFlags::COLOR,
        )?;
        let (resolve_img, resolve_mem, resolve_view) = create_img(
            vk::Format::R8G8B8A8_SRGB,
            vk::SampleCountFlags::TYPE_1,
            vk::ImageUsageFlags::COLOR_ATTACHMENT | vk::ImageUsageFlags::TRANSFER_SRC,
            vk::ImageAspectFlags::COLOR,
        )?;
        let (msaa_depth_img, msaa_depth_mem, msaa_depth_view) = create_img(
            vk::Format::D32_SFLOAT,
            MSAA_SAMPLES,
            vk::ImageUsageFlags::DEPTH_STENCIL_ATTACHMENT
                | vk::ImageUsageFlags::TRANSIENT_ATTACHMENT,
            vk::ImageAspectFlags::DEPTH,
        )?;
        let atts = [msaa_color_view, resolve_view, msaa_depth_view];
        let fb = unsafe {
            d.create_framebuffer(
                &vk::FramebufferCreateInfo::default()
                    .render_pass(self.render_pass)
                    .attachments(&atts)
                    .width(width)
                    .height(height)
                    .layers(1),
                None,
            )?
        };
        let readback_bytes = (width as usize) * (height as usize) * 4;
        let readback_buf = unsafe {
            d.create_buffer(
                &vk::BufferCreateInfo::default()
                    .size(readback_bytes as vk::DeviceSize)
                    .usage(vk::BufferUsageFlags::TRANSFER_DST),
                None,
            )?
        };
        let rreq = unsafe { d.get_buffer_memory_requirements(readback_buf) };
        let rmt = find_mem(
            mem_props,
            rreq.memory_type_bits,
            vk::MemoryPropertyFlags::HOST_VISIBLE | vk::MemoryPropertyFlags::HOST_COHERENT,
        )
        .context("no host-visible memory for capture readback")?;
        let readback_mem = unsafe {
            d.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(rreq.size)
                    .memory_type_index(rmt),
                None,
            )?
        };
        unsafe { d.bind_buffer_memory(readback_buf, readback_mem, 0)? };

        let pipes = renderer.create_scene_pipelines(self.render_pass, width, height, MSAA_SAMPLES)?;

        self.target = Some(CaptureTarget {
            width,
            height,
            msaa_color_img,
            msaa_color_mem,
            msaa_color_view,
            resolve_img,
            resolve_mem,
            resolve_view,
            msaa_depth_img,
            msaa_depth_mem,
            msaa_depth_view,
            fb,
            readback_buf,
            readback_mem,
            readback_bytes,
            pipes,
        });
        Ok(self.target.as_ref().unwrap())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn capture_and_enqueue(
        &mut self,
        now_ms: f64,
        req: PendingScreenshotRequest,
        renderer: &VkRenderer,
        mem_props: &vk::PhysicalDeviceMemoryProperties,
        view_mat: Mat4,
        proj_mat: Mat4,
        primitives: &[RenderPrimitive],
        pbr_draws: &[PbrMeshDraw],
        signs: &[SignQuad],
        textured_quads: &[TexturedQuadDraw],
        elapsed_sec: f32,
    ) -> Result<()> {
        let (width, height) = clamp_capture_size(Some(req.width));
        renderer.wait_all_in_flight()?;
        let render_pass = self.render_pass;
        let target = self.ensure_target(renderer, mem_props, width, height)?;

        let rgba = renderer.render_offscreen_capture(
            render_pass,
            target.fb,
            target.resolve_img,
            target.readback_buf,
            target.readback_mem,
            target.readback_bytes,
            width,
            height,
            &target.pipes,
            view_mat,
            proj_mat,
            primitives,
            pbr_draws,
            signs,
            textured_quads,
            elapsed_sec,
        )?;
        self.last_shot_ms = now_ms;
        if let Some(ref tx) = self.encode_tx {
            let _ = tx.send(EncodeJob {
                conn_id: req.conn_id,
                id: req.id,
                view: req.view,
                width,
                height,
                rgba,
            });
        }
        Ok(())
    }

    pub fn destroy(&mut self, d: &ash::Device) {
        if let Some(tx) = self.encode_tx.take() {
            drop(tx);
        }
        if let Some(t) = self.encode_thread.take() {
            let _ = t.join();
        }
        if let Some(mut target) = self.target.take() {
            target.destroy(d);
        }
        unsafe {
            d.destroy_render_pass(self.render_pass, None);
        }
    }
}

fn encode_rgba_jpeg_b64(rgba: &[u8], width: u32, height: u32) -> Result<String, String> {
    let img = RgbaImage::from_raw(width, height, rgba.to_vec())
        .ok_or_else(|| "invalid RGBA buffer dimensions".to_string())?;
    let rgb = image::DynamicImage::ImageRgba8(img).into_rgb8();
    let mut out = Vec::with_capacity((width * height / 4) as usize);
    let mut enc = JpegEncoder::new_with_quality(&mut out, JPEG_QUALITY);
    enc.encode(rgb.as_raw(), width, height, ColorType::Rgb8.into())
        .map_err(|e| format!("JPEG encode failed: {e}"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(&out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_size_clamps_and_keeps_4_3_aspect() {
        assert_eq!(clamp_capture_size(None), (768, 576));
        assert_eq!(clamp_capture_size(Some(100)), (256, 192));
        assert_eq!(clamp_capture_size(Some(4000)), (1024, 768));
    }

    #[test]
    fn jpeg_encode_produces_valid_base64_jpeg() {
        let rgba = [40u8, 120, 200, 255].repeat(32 * 24);
        let b64 = encode_rgba_jpeg_b64(&rgba, 32, 24).unwrap();
        let raw = base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
        assert_eq!(&raw[..2], &[0xFF, 0xD8]); // JPEG SOI marker
    }

    #[test]
    fn look_at_rh_maps_eye_to_origin_and_target_to_neg_z() {
        let eye = Vec3::new(0.0, 2.9, 4.3);
        let target = Vec3::new(0.0, 0.9, 0.3);
        let v = look_at_rh(eye, target, Vec3::Y);
        assert!(v.transform_point3(eye).length() < 1e-4);
        let t_view = v.transform_point3(target);
        assert!(t_view.x.abs() < 1e-4 && t_view.y.abs() < 1e-4 && t_view.z < -1.0);
    }
}
