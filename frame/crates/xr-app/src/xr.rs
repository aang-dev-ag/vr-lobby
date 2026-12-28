//! OpenXR 1.1 initialization via `/opt/steamvr/bin/linuxarm64/libopenxr_loader.so`,
//! `XR_KHR_vulkan_enable2`, multiview stereo swapchains, optional eye-tracked
//! foveation, `XR_EXT_hand_tracking` (26->25 joint mapping), `XR_EXT_eye_gaze_interaction`,
//! and Steam Frame / Oculus Touch / Simple controller bindings.

use std::ffi::{c_char, CStr};
use std::path::Path;

use anyhow::{bail, Context, Result};
use ash::vk::{self, Handle as _};
use glam::{Mat4, Quat, Vec3};
use openxr as xr;
use vr_lobby_avatar::{openxr_joints_to_hand_pose, HandPose, Handedness};

pub const STEAMVR_OPENXR_LOADER: &str = "/opt/steamvr/bin/linuxarm64/libopenxr_loader.so";

#[derive(Clone, Debug, Default)]
pub struct XrCapabilities {
    pub depth_layer: bool,
    pub hand_tracking: bool,
    pub eye_gaze: bool,
    pub local_floor: bool,
    pub cylinder_layer: bool,
    pub foveation_eye_tracked: bool,
    pub dmabuf_import: bool,
}

#[derive(Clone, Debug, Default)]
pub struct InputFrame {
    pub head_pos: [f32; 3],
    pub head_quat: [f32; 4],
    pub left_stick: [f32; 2],
    pub right_stick: [f32; 2],
    pub recenter_pressed: bool,
    pub left_aim: Option<([f32; 3], [f32; 4])>,
    pub right_aim: Option<([f32; 3], [f32; 4])>,
    pub left_hand: Option<HandPose>,
    pub right_hand: Option<HandPose>,
    pub eye_gaze_deg: Option<[f32; 2]>,
    pub cycle_backdrop_edge: bool,
    pub toggle_share_edge: bool,
    pub left_trigger: f32,
    pub right_trigger: f32,
    pub left_squeeze: f32,
    pub right_squeeze: f32,
    pub left_talk_pressed: Option<bool>,
    pub right_talk_pressed: Option<bool>,
    pub left_is_hand_only: bool,
    pub right_is_hand_only: bool,
}

#[allow(dead_code)]
pub struct XrContext {
    pub entry: xr::Entry,
    pub instance: xr::Instance,
    pub system: xr::SystemId,
    pub session: xr::Session<xr::Vulkan>,
    pub frame_wait: xr::FrameWaiter,
    pub frame_stream: xr::FrameStream<xr::Vulkan>,
    pub ref_space: xr::Space,
    pub view_space: xr::Space,
    pub caps: XrCapabilities,

    pub vk_entry: ash::Entry,
    pub vk_instance: ash::Instance,
    pub vk_pdev: vk::PhysicalDevice,
    pub vk_device: ash::Device,
    pub vk_queue: vk::Queue,
    pub vk_queue_family: u32,
    pub vk_mem_props: vk::PhysicalDeviceMemoryProperties,
    pub ext_mem_fd: Option<ash::khr::external_memory_fd::Device>,

    pub view_width: u32,
    pub view_height: u32,
    pub color_swapchain: xr::Swapchain<xr::Vulkan>,
    pub color_images: Vec<vk::Image>,
    pub depth_swapchain: Option<xr::Swapchain<xr::Vulkan>>,
    pub depth_images: Vec<vk::Image>,

    action_set: xr::ActionSet,
    act_left_grip: xr::Action<xr::Posef>,
    act_right_grip: xr::Action<xr::Posef>,
    act_left_aim: xr::Action<xr::Posef>,
    act_right_aim: xr::Action<xr::Posef>,
    act_left_stick: xr::Action<xr::Vector2f>,
    act_right_stick: xr::Action<xr::Vector2f>,
    act_left_stick_click: xr::Action<bool>,
    act_right_stick_click: xr::Action<bool>,
    act_left_trigger: xr::Action<f32>,
    act_right_trigger: xr::Action<f32>,
    act_left_squeeze: xr::Action<f32>,
    act_right_squeeze: xr::Action<f32>,
    act_left_talk: xr::Action<bool>,
    act_right_talk: xr::Action<bool>,
    act_backdrop_next: xr::Action<bool>,
    act_share_toggle: xr::Action<bool>,
    act_eye_gaze: Option<xr::Action<xr::Posef>>,

    space_left_grip: xr::Space,
    space_right_grip: xr::Space,
    space_left_aim: xr::Space,
    space_right_aim: xr::Space,
    space_eye_gaze: Option<xr::Space>,

    hand_left: Option<xr::HandTracker>,
    hand_right: Option<xr::HandTracker>,

    prev_backdrop_btn: bool,
    prev_share_btn: bool,
    pub session_running: bool,
}

fn load_openxr_entry() -> Result<xr::Entry> {
    if let Ok(custom) = std::env::var("XR_LOADER_PATH") {
        if !custom.is_empty() && Path::new(&custom).exists() {
            log::info!("Loading OpenXR loader from XR_LOADER_PATH={custom}");
            return Ok(unsafe { xr::Entry::load_from(Path::new(&custom), &()) }?);
        }
    }
    if Path::new(STEAMVR_OPENXR_LOADER).exists() {
        log::info!("Loading SteamVR OpenXR loader: {STEAMVR_OPENXR_LOADER}");
        return Ok(unsafe { xr::Entry::load_from(Path::new(STEAMVR_OPENXR_LOADER), &()) }?);
    }
    Ok(unsafe { xr::Entry::load(&()) }?)
}

fn pose_to_arrays(p: &xr::Posef) -> ([f32; 3], [f32; 4]) {
    (
        [p.position.x, p.position.y, p.position.z],
        [
            p.orientation.x,
            p.orientation.y,
            p.orientation.z,
            p.orientation.w,
        ],
    )
}

pub fn view_matrix_from_pose(pos: [f32; 3], quat: [f32; 4]) -> Mat4 {
    let q = Quat::from_xyzw(quat[0], quat[1], quat[2], quat[3]).normalize();
    let t = Vec3::from_array(pos);
    Mat4::from_rotation_translation(q, t).inverse()
}

/// Infinite/standard reverse-free Vulkan clip-space projection from OpenXR asymmetric FOV.
pub fn proj_matrix_from_fov(fov: &xr::Fovf, near: f32, far: f32) -> Mat4 {
    let tan_l = fov.angle_left.tan();
    let tan_r = fov.angle_right.tan();
    let tan_u = fov.angle_up.tan();
    let tan_d = fov.angle_down.tan();
    let w = tan_r - tan_l;
    let h = tan_u - tan_d;
    // Vulkan clip space: X right, Y down (negate Y row), Z in [0, 1].
    Mat4::from_cols_array(&[
        2.0 / w,
        0.0,
        0.0,
        0.0,
        0.0,
        -2.0 / h,
        0.0,
        0.0,
        (tan_r + tan_l) / w,
        -(tan_u + tan_d) / h,
        -far / (far - near),
        -1.0,
        0.0,
        0.0,
        -(far * near) / (far - near),
        0.0,
    ])
}

impl XrContext {
    pub fn init() -> Result<Self> {
        let entry = load_openxr_entry().context("loading OpenXR loader")?;
        let avail = entry.enumerate_extensions()?;

        let mut req = xr::ExtensionSet::default();
        req.khr_vulkan_enable2 = true;
        if !avail.khr_vulkan_enable2 {
            bail!("OpenXR runtime does not support XR_KHR_vulkan_enable2");
        }

        let mut caps = XrCapabilities::default();
        if avail.khr_composition_layer_depth {
            req.khr_composition_layer_depth = true;
            caps.depth_layer = true;
        }
        if avail.ext_hand_tracking {
            req.ext_hand_tracking = true;
            caps.hand_tracking = true;
        }
        if avail.ext_eye_gaze_interaction {
            req.ext_eye_gaze_interaction = true;
            caps.eye_gaze = true;
        }
        if avail.ext_local_floor {
            req.ext_local_floor = true;
            caps.local_floor = true;
        }
        if avail.khr_composition_layer_cylinder {
            req.khr_composition_layer_cylinder = true;
            caps.cylinder_layer = true;
        }
        if avail.fb_foveation
            && avail.fb_foveation_configuration
            && avail.fb_foveation_vulkan
            && avail.fb_swapchain_update_state
            && avail.meta_foveation_eye_tracked
        {
            req.fb_foveation = true;
            req.fb_foveation_configuration = true;
            req.fb_foveation_vulkan = true;
            req.fb_swapchain_update_state = true;
            req.meta_foveation_eye_tracked = true;
            caps.foveation_eye_tracked = true;
        }

        let instance = entry
            .create_instance(
                &xr::ApplicationInfo {
                    application_name: "vr-lobby",
                    application_version: 1,
                    engine_name: "vr-lobby-native",
                    engine_version: 1,
                    api_version: xr::Version::new(1, 0, 0),
                },
                &req,
                &[],
                &(),
            )
            .context("creating OpenXR instance")?;
        let system = instance
            .system(xr::FormFactor::HEAD_MOUNTED_DISPLAY)
            .context("getting OpenXR HMD system")?;
        let sys_props = instance.system_properties(system)?;
        log::info!(
            "OpenXR system: {} (max_layer_count={}, caps: {:?})",
            sys_props.system_name,
            sys_props.graphics_properties.max_layer_count,
            caps
        );

        let vk_reqs = instance.graphics_requirements::<xr::Vulkan>(system)?;
        log::info!(
            "OpenXR Vulkan requirements: min={:?} max={:?}",
            vk_reqs.min_api_version_supported,
            vk_reqs.max_api_version_supported
        );

        let vk_entry = unsafe { ash::Entry::load() }.context("loading libvulkan.so.1")?;
        let vk_app = vk::ApplicationInfo::default()
            .application_name(c"vr-lobby")
            .application_version(1)
            .api_version(vk::API_VERSION_1_2);
        let inst_ci = vk::InstanceCreateInfo::default().application_info(&vk_app);
        let get_inst_proc = unsafe {
            std::mem::transmute::<
                vk::PFN_vkGetInstanceProcAddr,
                xr::sys::platform::VkGetInstanceProcAddr,
            >(vk_entry.static_fn().get_instance_proc_addr)
        };
        let raw_vk_inst = unsafe {
            instance.create_vulkan_instance(
                system,
                get_inst_proc,
                (&inst_ci as *const vk::InstanceCreateInfo).cast(),
            )
        }
        .context("xrCreateVulkanInstanceKHR")?
        .map_err(|e| anyhow::anyhow!("Vulkan instance creation failed: {e}"))?;
        let vk_instance = unsafe {
            ash::Instance::load(
                vk_entry.static_fn(),
                vk::Instance::from_raw(raw_vk_inst as u64),
            )
        };

        let raw_pdev = unsafe {
            instance.vulkan_graphics_device(system, vk_instance.handle().as_raw() as _)
        }
        .context("xrGetVulkanGraphicsDeviceKHR")?;
        let vk_pdev = vk::PhysicalDevice::from_raw(raw_pdev as u64);
        let pdev_props = unsafe { vk_instance.get_physical_device_properties(vk_pdev) };
        let gpu_name = unsafe { CStr::from_ptr(pdev_props.device_name.as_ptr()) }.to_string_lossy();
        log::info!("Vulkan GPU via OpenXR: {gpu_name}");

        let vk_queue_family =
            unsafe { vk_instance.get_physical_device_queue_family_properties(vk_pdev) }
                .iter()
                .position(|q| {
                    q.queue_flags
                        .contains(vk::QueueFlags::GRAPHICS | vk::QueueFlags::COMPUTE)
                })
                .context("no Vulkan graphics+compute queue family")? as u32;

        // Check device extensions for zero-copy DMA-BUF video decode import.
        let dev_ext_props =
            unsafe { vk_instance.enumerate_device_extension_properties(vk_pdev) }.unwrap_or_default();
        let has_ext = |name: &CStr| {
            dev_ext_props
                .iter()
                .any(|p| unsafe { CStr::from_ptr(p.extension_name.as_ptr()) } == name)
        };
        let mut enabled_dev_exts: Vec<*const c_char> = Vec::new();
        if has_ext(ash::khr::external_memory_fd::NAME)
            && has_ext(ash::ext::external_memory_dma_buf::NAME)
        {
            enabled_dev_exts.push(ash::khr::external_memory_fd::NAME.as_ptr());
            enabled_dev_exts.push(ash::ext::external_memory_dma_buf::NAME.as_ptr());
            caps.dmabuf_import = true;
        }
        if has_ext(ash::ext::queue_family_foreign::NAME) {
            enabled_dev_exts.push(ash::ext::queue_family_foreign::NAME.as_ptr());
        }

        let mut v11_features = vk::PhysicalDeviceVulkan11Features::default().multiview(true);
        let prio = [1.0f32];
        let qci = [vk::DeviceQueueCreateInfo::default()
            .queue_family_index(vk_queue_family)
            .queue_priorities(&prio)];
        let dev_ci = vk::DeviceCreateInfo::default()
            .queue_create_infos(&qci)
            .enabled_extension_names(&enabled_dev_exts)
            .push_next(&mut v11_features);

        let raw_vk_dev = unsafe {
            instance.create_vulkan_device(
                system,
                get_inst_proc,
                raw_pdev,
                (&dev_ci as *const vk::DeviceCreateInfo).cast(),
            )
        }
        .context("xrCreateVulkanDeviceKHR")?
        .map_err(|e| anyhow::anyhow!("Vulkan device creation failed: {e}"))?;
        let vk_device = unsafe {
            ash::Device::load(
                vk_instance.fp_v1_0(),
                vk::Device::from_raw(raw_vk_dev as u64),
            )
        };
        log::info!(
            "Vulkan device ready: {gpu_name} (dmabuf_import={})",
            caps.dmabuf_import
        );
        let vk_queue = unsafe { vk_device.get_device_queue(vk_queue_family, 0) };
        let vk_mem_props = unsafe { vk_instance.get_physical_device_memory_properties(vk_pdev) };
        let ext_mem_fd = if caps.dmabuf_import {
            Some(ash::khr::external_memory_fd::Device::new(
                &vk_instance,
                &vk_device,
            ))
        } else {
            None
        };

        let (session, frame_wait, frame_stream) = unsafe {
            instance.create_session::<xr::Vulkan>(
                system,
                &xr::vulkan::SessionCreateInfo {
                    instance: vk_instance.handle().as_raw() as _,
                    physical_device: vk_pdev.as_raw() as _,
                    device: vk_device.handle().as_raw() as _,
                    queue_family_index: vk_queue_family,
                    queue_index: 0,
                },
            )
        }
        .context("creating OpenXR Vulkan session")?;

        let views = instance
            .enumerate_view_configuration_views(system, xr::ViewConfigurationType::PRIMARY_STEREO)?;
        let rec_w = views[0].recommended_image_rect_width;
        let rec_h = views[0].recommended_image_rect_height;
        // Steam Frame budget: 1728x1728 baseline, never below 1440x1440.
        let view_width = rec_w.clamp(1440, 2160);
        let view_height = rec_h.clamp(1440, 2160);
        log::info!("OpenXR stereo swapchain: {view_width}x{view_height} (recommended {rec_w}x{rec_h})");

        let color_swapchain = session
            .create_swapchain(&xr::SwapchainCreateInfo {
                create_flags: xr::SwapchainCreateFlags::EMPTY,
                usage_flags: xr::SwapchainUsageFlags::COLOR_ATTACHMENT
                    | xr::SwapchainUsageFlags::SAMPLED,
                format: vk::Format::R8G8B8A8_SRGB.as_raw() as u32,
                sample_count: 1,
                width: view_width,
                height: view_height,
                face_count: 1,
                array_size: 2,
                mip_count: 1,
            })
            .context("creating multiview color swapchain")?;
        let color_images: Vec<vk::Image> = color_swapchain
            .enumerate_images()?
            .into_iter()
            .map(vk::Image::from_raw)
            .collect();

        // Optional eye-tracked foveation configuration (non-fatal if runtime rejects).
        if caps.foveation_eye_tracked {
            match session.create_foveation_profile(Some(xr::FoveationLevelProfile {
                level: xr::FoveationLevelFB::MEDIUM,
                vertical_offset: 0.0,
                dynamic: xr::FoveationDynamicFB::LEVEL_ENABLED,
            })) {
                Ok(_prof) => log::info!("Foveation profile created (runtime supports eye-tracked foveation)"),
                Err(e) => {
                    log::warn!("Foveation profile unsupported at runtime ({e}); continuing without");
                    caps.foveation_eye_tracked = false;
                }
            }
        }

        let (depth_swapchain, depth_images) = if caps.depth_layer {
            match session.create_swapchain(&xr::SwapchainCreateInfo {
                create_flags: xr::SwapchainCreateFlags::EMPTY,
                usage_flags: xr::SwapchainUsageFlags::DEPTH_STENCIL_ATTACHMENT,
                format: vk::Format::D32_SFLOAT.as_raw() as u32,
                sample_count: 1,
                width: view_width,
                height: view_height,
                face_count: 1,
                array_size: 2,
                mip_count: 1,
            }) {
                Ok(sc) => {
                    let imgs: Vec<vk::Image> = sc
                        .enumerate_images()?
                        .into_iter()
                        .map(vk::Image::from_raw)
                        .collect();
                    (Some(sc), imgs)
                }
                Err(e) => {
                    log::warn!("Depth swapchain creation failed ({e}); disabling depth layer");
                    caps.depth_layer = false;
                    (None, Vec::new())
                }
            }
        } else {
            (None, Vec::new())
        };

        let ref_space_ty = if caps.local_floor {
            xr::ReferenceSpaceType::LOCAL_FLOOR_EXT
        } else {
            xr::ReferenceSpaceType::LOCAL
        };
        let ref_space = session
            .create_reference_space(ref_space_ty, xr::Posef::IDENTITY)
            .or_else(|_| session.create_reference_space(xr::ReferenceSpaceType::LOCAL, xr::Posef::IDENTITY))
            .context("creating reference space")?;
        let view_space = session
            .create_reference_space(xr::ReferenceSpaceType::VIEW, xr::Posef::IDENTITY)
            .context("creating view space")?;

        // Actions & interaction profiles.
        let action_set = instance.create_action_set("lobby", "vr-lobby controls", 0)?;
        let act_left_grip = action_set.create_action::<xr::Posef>("left_grip", "Left Grip", &[])?;
        let act_right_grip =
            action_set.create_action::<xr::Posef>("right_grip", "Right Grip", &[])?;
        let act_left_aim = action_set.create_action::<xr::Posef>("left_aim", "Left Aim", &[])?;
        let act_right_aim = action_set.create_action::<xr::Posef>("right_aim", "Right Aim", &[])?;
        let act_left_stick =
            action_set.create_action::<xr::Vector2f>("left_stick", "Left Stick", &[])?;
        let act_right_stick =
            action_set.create_action::<xr::Vector2f>("right_stick", "Right Stick", &[])?;
        let act_left_stick_click =
            action_set.create_action::<bool>("left_stick_click", "Left Stick Click", &[])?;
        let act_right_stick_click =
            action_set.create_action::<bool>("right_stick_click", "Right Stick Click", &[])?;
        let act_left_trigger =
            action_set.create_action::<f32>("left_trigger", "Left Trigger", &[])?;
        let act_right_trigger =
            action_set.create_action::<f32>("right_trigger", "Right Trigger", &[])?;
        let act_left_squeeze =
            action_set.create_action::<f32>("left_squeeze", "Left Squeeze", &[])?;
        let act_right_squeeze =
            action_set.create_action::<f32>("right_squeeze", "Right Squeeze", &[])?;
        let act_left_talk =
            action_set.create_action::<bool>("left_talk", "Left Push To Talk (X)", &[])?;
        let act_right_talk =
            action_set.create_action::<bool>("right_talk", "Right Push To Talk (A)", &[])?;
        let act_backdrop_next =
            action_set.create_action::<bool>("backdrop_next", "Next Backdrop", &[])?;
        let act_share_toggle =
            action_set.create_action::<bool>("share_toggle", "Toggle Steam UI Share", &[])?;
        let act_eye_gaze = if caps.eye_gaze {
            action_set
                .create_action::<xr::Posef>("eye_gaze", "Eye Gaze", &[])
                .ok()
        } else {
            None
        };

        let p = |s: &str| instance.string_to_path(s);
        let suggest_profile = |profile: &str, bindings: Vec<xr::Binding<'_>>| {
            if let Ok(path) = p(profile) {
                if let Err(e) = instance.suggest_interaction_profile_bindings(path, &bindings) {
                    log::debug!("Profile {profile} binding skipped: {e}");
                }
            }
        };

        let build_std = || -> Result<Vec<xr::Binding<'_>>> {
            Ok(vec![
                xr::Binding::new(&act_left_grip, p("/user/hand/left/input/grip/pose")?),
                xr::Binding::new(&act_right_grip, p("/user/hand/right/input/grip/pose")?),
                xr::Binding::new(&act_left_aim, p("/user/hand/left/input/aim/pose")?),
                xr::Binding::new(&act_right_aim, p("/user/hand/right/input/aim/pose")?),
                xr::Binding::new(&act_left_stick, p("/user/hand/left/input/thumbstick")?),
                xr::Binding::new(&act_right_stick, p("/user/hand/right/input/thumbstick")?),
                xr::Binding::new(
                    &act_left_stick_click,
                    p("/user/hand/left/input/thumbstick/click")?,
                ),
                xr::Binding::new(
                    &act_right_stick_click,
                    p("/user/hand/right/input/thumbstick/click")?,
                ),
                xr::Binding::new(&act_left_trigger, p("/user/hand/left/input/trigger/value")?),
                xr::Binding::new(&act_right_trigger, p("/user/hand/right/input/trigger/value")?),
                xr::Binding::new(&act_left_squeeze, p("/user/hand/left/input/squeeze/value")?),
                xr::Binding::new(&act_right_squeeze, p("/user/hand/right/input/squeeze/value")?),
                // X / A are dedicated to agent push-to-talk (matching web/src/xr/talkButton.ts);
                // mute and layout toggles live in the Wrist Menu / Lobby Drawer.
                xr::Binding::new(&act_left_talk, p("/user/hand/left/input/x/click")?),
                xr::Binding::new(&act_right_talk, p("/user/hand/right/input/a/click")?),
                xr::Binding::new(&act_backdrop_next, p("/user/hand/right/input/b/click")?),
                xr::Binding::new(&act_share_toggle, p("/user/hand/left/input/y/click")?),
            ])
        };

        if let Ok(b) = build_std() {
            suggest_profile("/interaction_profiles/valve/frame_controller", b.clone());
            suggest_profile("/interaction_profiles/oculus/touch_controller", b);
        }
        if let (Ok(lg), Ok(rg), Ok(la), Ok(ra)) = (
            p("/user/hand/left/input/grip/pose"),
            p("/user/hand/right/input/grip/pose"),
            p("/user/hand/left/input/aim/pose"),
            p("/user/hand/right/input/aim/pose"),
        ) {
            suggest_profile(
                "/interaction_profiles/khr/simple_controller",
                vec![
                    xr::Binding::new(&act_left_grip, lg),
                    xr::Binding::new(&act_right_grip, rg),
                    xr::Binding::new(&act_left_aim, la),
                    xr::Binding::new(&act_right_aim, ra),
                ],
            );
        }
        if let (Some(ref act), Ok(path)) = (&act_eye_gaze, p("/user/eyes_ext/input/gaze_ext/pose"))
        {
            suggest_profile(
                "/interaction_profiles/ext/eye_gaze_interaction",
                vec![xr::Binding::new(act, path)],
            );
        }

        session.attach_action_sets(&[&action_set])?;

        let space_left_grip = act_left_grip.create_space(&session, xr::Path::NULL, xr::Posef::IDENTITY)?;
        let space_right_grip = act_right_grip.create_space(&session, xr::Path::NULL, xr::Posef::IDENTITY)?;
        let space_left_aim = act_left_aim.create_space(&session, xr::Path::NULL, xr::Posef::IDENTITY)?;
        let space_right_aim = act_right_aim.create_space(&session, xr::Path::NULL, xr::Posef::IDENTITY)?;
        let space_eye_gaze = act_eye_gaze
            .as_ref()
            .and_then(|a| a.create_space(&session, xr::Path::NULL, xr::Posef::IDENTITY).ok());

        let (hand_left, hand_right) = if caps.hand_tracking {
            (
                session.create_hand_tracker(xr::Hand::LEFT).ok(),
                session.create_hand_tracker(xr::Hand::RIGHT).ok(),
            )
        } else {
            (None, None)
        };

        Ok(Self {
            entry,
            instance,
            system,
            session,
            frame_wait,
            frame_stream,
            ref_space,
            view_space,
            caps,
            vk_entry,
            vk_instance,
            vk_pdev,
            vk_device,
            vk_queue,
            vk_queue_family,
            vk_mem_props,
            ext_mem_fd,
            view_width,
            view_height,
            color_swapchain,
            color_images,
            depth_swapchain,
            depth_images,
            action_set,
            act_left_grip,
            act_right_grip,
            act_left_aim,
            act_right_aim,
            act_left_stick,
            act_right_stick,
            act_left_stick_click,
            act_right_stick_click,
            act_left_trigger,
            act_right_trigger,
            act_left_squeeze,
            act_right_squeeze,
            act_left_talk,
            act_right_talk,
            act_backdrop_next,
            act_share_toggle,
            act_eye_gaze,
            space_left_grip,
            space_right_grip,
            space_left_aim,
            space_right_aim,
            space_eye_gaze,
            hand_left,
            hand_right,
            prev_backdrop_btn: false,
            prev_share_btn: false,
            session_running: false,
        })
    }

    /// Returns `false` if the runtime requested exit.
    pub fn poll_events(&mut self) -> Result<bool> {
        let mut storage = xr::EventDataBuffer::new();
        while let Some(ev) = self.instance.poll_event(&mut storage)? {
            match ev {
                xr::Event::SessionStateChanged(sc) => {
                    log::info!("OpenXR session state -> {:?}", sc.state());
                    match sc.state() {
                        xr::SessionState::READY => {
                            self.session.begin(xr::ViewConfigurationType::PRIMARY_STEREO)?;
                            self.session_running = true;
                        }
                        xr::SessionState::STOPPING => {
                            let _ = self.session.end();
                            self.session_running = false;
                        }
                        xr::SessionState::EXITING | xr::SessionState::LOSS_PENDING => {
                            self.session_running = false;
                            return Ok(false);
                        }
                        _ => {}
                    }
                }
                xr::Event::InstanceLossPending(_) => {
                    self.session_running = false;
                    return Ok(false);
                }
                _ => {}
            }
        }
        Ok(true)
    }

    pub fn sample_inputs(&mut self, display_time: xr::Time) -> InputFrame {
        let mut out = InputFrame {
            head_quat: [0.0, 0.0, 0.0, 1.0],
            ..Default::default()
        };
        let _ = self.session.sync_actions(&[(&self.action_set).into()]);

        if let Ok(loc) = self.view_space.locate(&self.ref_space, display_time) {
            if loc
                .location_flags
                .contains(xr::SpaceLocationFlags::POSITION_VALID | xr::SpaceLocationFlags::ORIENTATION_VALID)
            {
                let (p, q) = pose_to_arrays(&loc.pose);
                out.head_pos = p;
                out.head_quat = q;
            }
        }
        if let Ok(st) = self.act_left_stick.state(&self.session, xr::Path::NULL) {
            out.left_stick = [st.current_state.x, st.current_state.y];
        }
        if let Ok(st) = self.act_right_stick.state(&self.session, xr::Path::NULL) {
            out.right_stick = [st.current_state.x, st.current_state.y];
        }
        let lc = self
            .act_left_stick_click
            .state(&self.session, xr::Path::NULL)
            .is_ok_and(|s| s.current_state);
        let rc = self
            .act_right_stick_click
            .state(&self.session, xr::Path::NULL)
            .is_ok_and(|s| s.current_state);
        out.recenter_pressed = lc || rc;

        let b_btn = self
            .act_backdrop_next
            .state(&self.session, xr::Path::NULL)
            .is_ok_and(|s| s.current_state);
        out.cycle_backdrop_edge = b_btn && !self.prev_backdrop_btn;
        self.prev_backdrop_btn = b_btn;

        let s_btn = self
            .act_share_toggle
            .state(&self.session, xr::Path::NULL)
            .is_ok_and(|s| s.current_state);
        out.toggle_share_edge = s_btn && !self.prev_share_btn;
        self.prev_share_btn = s_btn;

        let lt_state = self.act_left_trigger.state(&self.session, xr::Path::NULL).ok();
        let rt_state = self.act_right_trigger.state(&self.session, xr::Path::NULL).ok();
        let ls_state = self.act_left_squeeze.state(&self.session, xr::Path::NULL).ok();
        let rs_state = self.act_right_squeeze.state(&self.session, xr::Path::NULL).ok();
        let lk_state = self.act_left_talk.state(&self.session, xr::Path::NULL).ok();
        let rk_state = self.act_right_talk.state(&self.session, xr::Path::NULL).ok();

        out.left_trigger = lt_state.as_ref().filter(|s| s.is_active).map_or(0.0, |s| s.current_state);
        out.right_trigger = rt_state.as_ref().filter(|s| s.is_active).map_or(0.0, |s| s.current_state);
        out.left_squeeze = ls_state.as_ref().filter(|s| s.is_active).map_or(0.0, |s| s.current_state);
        out.right_squeeze = rs_state.as_ref().filter(|s| s.is_active).map_or(0.0, |s| s.current_state);

        let left_ctrl_active = lt_state.as_ref().is_some_and(|s| s.is_active)
            || ls_state.as_ref().is_some_and(|s| s.is_active)
            || lk_state.as_ref().is_some_and(|s| s.is_active);
        let right_ctrl_active = rt_state.as_ref().is_some_and(|s| s.is_active)
            || rs_state.as_ref().is_some_and(|s| s.is_active)
            || rk_state.as_ref().is_some_and(|s| s.is_active);

        for (space, slot) in [
            (&self.space_left_aim, &mut out.left_aim),
            (&self.space_right_aim, &mut out.right_aim),
        ] {
            if let Ok(loc) = space.locate(&self.ref_space, display_time) {
                if loc
                    .location_flags
                    .contains(xr::SpaceLocationFlags::POSITION_VALID | xr::SpaceLocationFlags::ORIENTATION_VALID)
                {
                    *slot = Some(pose_to_arrays(&loc.pose));
                }
            }
        }

        // Hands: prefer XR_EXT_hand_tracking 26-joint skeleton; fallback to controller grip pose.
        let mut got_joints = [false; 2];
        for (idx, (side, tracker, grip_space, slot)) in [
            (
                Handedness::Left,
                &self.hand_left,
                &self.space_left_grip,
                &mut out.left_hand,
            ),
            (
                Handedness::Right,
                &self.hand_right,
                &self.space_right_grip,
                &mut out.right_hand,
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let _ = side;
            let mut got = false;
            if let Some(ht) = tracker {
                if let Ok(Some(joints)) = self.ref_space.locate_hand_joints(ht, display_time) {
                    let mut pos26 = [[0.0f32; 3]; 26];
                    for (i, j) in joints.iter().take(26).enumerate() {
                        pos26[i] = [j.pose.position.x, j.pose.position.y, j.pose.position.z];
                    }
                    let wq = joints[1].pose.orientation;
                    *slot = Some(openxr_joints_to_hand_pose(
                        &pos26,
                        [wq.x, wq.y, wq.z, wq.w],
                    ));
                    got = true;
                    got_joints[idx] = true;
                }
            }
            if !got {
                if let Ok(loc) = grip_space.locate(&self.ref_space, display_time) {
                    if loc.location_flags.contains(
                        xr::SpaceLocationFlags::POSITION_VALID
                            | xr::SpaceLocationFlags::ORIENTATION_VALID,
                    ) {
                        let (p, q) = pose_to_arrays(&loc.pose);
                        *slot = Some(HandPose {
                            wrist_pos: p,
                            wrist_quat: q,
                            joints: None,
                        });
                    }
                }
            }
        }

        out.left_is_hand_only = got_joints[0] && !left_ctrl_active;
        out.right_is_hand_only = got_joints[1] && !right_ctrl_active;
        out.left_talk_pressed = if out.left_is_hand_only {
            None
        } else {
            lk_state.as_ref().filter(|s| s.is_active).map(|s| s.current_state)
        };
        out.right_talk_pressed = if out.right_is_hand_only {
            None
        } else {
            rk_state.as_ref().filter(|s| s.is_active).map(|s| s.current_state)
        };

        // Eye gaze relative to view space.
        if let Some(ref space) = self.space_eye_gaze {
            if let Ok(loc) = space.locate(&self.view_space, display_time) {
                if loc
                    .location_flags
                    .contains(xr::SpaceLocationFlags::ORIENTATION_VALID)
                {
                    let (_, q) = pose_to_arrays(&loc.pose);
                    let dir = Quat::from_xyzw(q[0], q[1], q[2], q[3]).normalize()
                        * Vec3::new(0.0, 0.0, -1.0);
                    let yaw_deg = (-dir.x).atan2(-dir.z).to_degrees().clamp(-60.0, 60.0);
                    let pitch_deg = dir.y.clamp(-1.0, 1.0).asin().to_degrees().clamp(-60.0, 60.0);
                    out.eye_gaze_deg = Some([yaw_deg, pitch_deg]);
                }
            }
        }

        out
    }

    pub fn acquire_swapchain_index(sc: &mut xr::Swapchain<xr::Vulkan>) -> Result<u32> {
        let idx = sc.acquire_image()?;
        sc.wait_image(xr::Duration::from_nanos(100_000_000))?;
        Ok(idx)
    }

    #[allow(dead_code)]
    pub fn create_quad_swapchain(&self, width: u32, height: u32) -> Result<(xr::Swapchain<xr::Vulkan>, Vec<vk::Image>)> {
        let sc = self
            .session
            .create_swapchain(&xr::SwapchainCreateInfo {
                create_flags: xr::SwapchainCreateFlags::EMPTY,
                usage_flags: xr::SwapchainUsageFlags::SAMPLED
                    | xr::SwapchainUsageFlags::TRANSFER_DST,
                format: vk::Format::R8G8B8A8_SRGB.as_raw() as u32,
                sample_count: 1,
                width,
                height,
                face_count: 1,
                array_size: 1,
                mip_count: 1,
            })
            .context("creating OpenXR quad video swapchain")?;
        let imgs = sc
            .enumerate_images()?
            .into_iter()
            .map(vk::Image::from_raw)
            .collect();
        Ok((sc, imgs))
    }

    pub fn find_memory_type(&self, type_bits: u32, flags: vk::MemoryPropertyFlags) -> Option<u32> {
        (0..self.vk_mem_props.memory_type_count).find(|&i| {
            (type_bits & (1 << i)) != 0
                && self.vk_mem_props.memory_types[i as usize]
                    .property_flags
                    .contains(flags)
        })
    }
}
