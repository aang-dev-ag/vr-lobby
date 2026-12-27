//! `vr-lobby-xr`: native OpenXR + Vulkan Steam Frame lobby client with full web parity.

mod backdrops;
mod video_layer;
mod vk_renderer;
mod xr;

use std::io::Write;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::Result;
use clap::{Parser, ValueEnum};
use glam::{Mat4, Quat, Vec3};
use openxr as oxr;
use vr_lobby_avatar::minimal_bust::push_hand_primitives;
use vr_lobby_avatar::{
    apply_rig_to_point, apply_rig_to_quat, get_seat_anchor, get_seat_screen_transform,
    hand_pose_to_wire, rig_to_world, srgb_hex_to_linear, AvatarHandsWorldState, AvatarRenderer,
    AvatarRendererState, AvatarWorldPose, FaceFrame, HandPose, LocomotionState,
    MinimalVoxelBustRenderer, PoseJitterBuffer, PrimitiveKind, RenderPrimitive, ScreenTransform,
    SpatialTemplate,
};
use vr_lobby_proto::ipc::{
    decode_daemon_to_xr, default_daemon_sock_path, encode_xr_to_daemon, read_ipc_frame_sync,
    DaemonToXr, HrtfPosePayload, XrToDaemon,
};
use vr_lobby_proto::{
    decode_avatar_packet, encode_avatar_packet, encode_eye_gaze_deg, pack_blink_flags,
    AvatarPacket, ControlMessage, LobbyLayout, WireHands, AVATAR_FLAG_HAS_EYE_GAZE,
    AVATAR_FLAG_HAS_HANDS, AVATAR_FLAG_SPEAKING,
};

use crate::backdrops::next_backdrop_id;
use crate::video_layer::VideoLayer;
use crate::vk_renderer::VkRenderer;
use crate::xr::{proj_matrix_from_fov, view_matrix_from_pose, XrContext};

#[derive(Copy, Clone, Debug, ValueEnum)]
enum LayoutArg {
    CoWatch,
    Conversational,
}

impl From<LayoutArg> for LobbyLayout {
    fn from(v: LayoutArg) -> Self {
        match v {
            LayoutArg::CoWatch => LobbyLayout::CoWatch,
            LayoutArg::Conversational => LobbyLayout::Conversational,
        }
    }
}

#[derive(Parser, Debug)]
#[command(name = "vr-lobby-xr")]
struct Args {
    #[arg(long)]
    daemon_sock: Option<PathBuf>,
    #[arg(long, default_value_t = 0)]
    frames: u32,
    #[arg(long, default_value = "void")]
    backdrop: String,
    #[arg(long, value_enum, default_value_t = LayoutArg::CoWatch)]
    layout: LayoutArg,
    #[arg(long)]
    cylinder_screen: bool,
}

fn spawn_ipc_client(
    sock_path: PathBuf,
) -> (SyncSender<XrToDaemon>, Receiver<DaemonToXr>) {
    let (out_tx, out_rx) = mpsc::sync_channel::<XrToDaemon>(128);
    let (in_tx, in_rx) = mpsc::sync_channel::<DaemonToXr>(256);

    thread::Builder::new()
        .name("vr-lobby-xr-ipc".into())
        .spawn(move || {
            'outer: loop {
                match UnixStream::connect(&sock_path) {
                    Ok(stream) => {
                        log::info!("Connected to vr-lobby-daemon at {}", sock_path.display());
                        let Ok(mut reader) = stream.try_clone() else {
                            thread::sleep(Duration::from_secs(1));
                            continue;
                        };
                        let in_tx_r = in_tx.clone();
                        let read_thread = thread::spawn(move || {
                            while let Ok(Some(body)) = read_ipc_frame_sync(&mut reader) {
                                if let Ok(msg) = decode_daemon_to_xr(&body) {
                                    if in_tx_r.send(msg).is_err() {
                                        break;
                                    }
                                }
                            }
                        });
                        let mut writer = stream;
                        loop {
                            match out_rx.recv() {
                                Ok(msg) => {
                                    if let Ok(frame) = encode_xr_to_daemon(&msg) {
                                        if writer.write_all(&frame).is_err() {
                                            break;
                                        }
                                    }
                                }
                                Err(_) => {
                                    let _ = writer.shutdown(std::net::Shutdown::Both);
                                    let _ = read_thread.join();
                                    break 'outer;
                                }
                            }
                        }
                        let _ = read_thread.join();
                        log::warn!("Disconnected from vr-lobby-daemon; retrying...");
                    }
                    Err(_) => {
                        thread::sleep(Duration::from_millis(500));
                    }
                }
            }
        })
        .expect("spawning IPC client thread");

    (out_tx, in_rx)
}

fn intersect_screen(
    screen: &ScreenTransform,
    origin: Vec3,
    dir: Vec3,
) -> Option<(f32, f32, f32)> {
    let inv = Mat4::from_rotation_translation(
        Quat::from_rotation_y(screen.yaw_rad),
        Vec3::from_array(screen.position),
    )
    .inverse();
    let o = inv.transform_point3(origin);
    let d = inv.transform_vector3(dir);
    if d.z > -1e-5 || o.z <= 0.0 {
        return None;
    }
    let t = -o.z / d.z;
    let x = o.x + d.x * t;
    let y = o.y + d.y * t;
    if x.abs() <= screen.width_m * 0.5 && y.abs() <= screen.height_m * 0.5 {
        Some((x / screen.width_m + 0.5, 0.5 - y / screen.height_m, t))
    } else {
        None
    }
}

fn to_world_hand(
    seat_rot: Quat,
    seat_pos: Vec3,
    rig: vr_lobby_avatar::RigPose,
    hand: &HandPose,
) -> HandPose {
    let local_p = apply_rig_to_point(rig, hand.wrist_pos);
    let local_q = apply_rig_to_quat(rig, hand.wrist_quat);
    let world_p = seat_pos + seat_rot * Vec3::from_array(local_p);
    let world_q = (seat_rot * Quat::from_xyzw(local_q[0], local_q[1], local_q[2], local_q[3])).normalize();
    HandPose {
        wrist_pos: world_p.to_array(),
        wrist_quat: world_q.to_array(),
        joints: hand.joints,
    }
}

fn screen_model_matrix(s: &ScreenTransform, z_offset: f32, pad: f32, depth: f32) -> Mat4 {
    let rot = Quat::from_rotation_y(s.yaw_rad);
    let pos = Vec3::from_array(s.position) + rot * Vec3::new(0.0, 0.0, z_offset);
    Mat4::from_scale_rotation_translation(
        Vec3::new(s.width_m + pad, s.height_m + pad, depth),
        rot,
        pos,
    )
}

fn main() -> Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let args = Args::parse();
    let sock_path = args.daemon_sock.unwrap_or_else(default_daemon_sock_path);

    let mut xr_ctx = XrContext::init()?;
    let mut renderer = VkRenderer::new(
        &xr_ctx.vk_mem_props,
        xr_ctx.vk_device.clone(),
        xr_ctx.vk_queue,
        xr_ctx.vk_queue_family,
        xr_ctx.view_width,
        xr_ctx.view_height,
        &xr_ctx.color_images,
        &xr_ctx.depth_images,
        &args.backdrop,
    )?;
    let mut video_layer = VideoLayer::new(&xr_ctx)?;
    let (ipc_tx, ipc_rx) = spawn_ipc_client(sock_path);

    let mut layout: LobbyLayout = args.layout.into();
    let mut local_peer_id = 0u8;
    let mut remote_peer_id = 1u8;
    let mut remote_display_name = "Friend".to_string();
    let mut remote_muted = false;
    let mut remote_sharing = false;
    let mut mic_muted = false;
    let mut remote_pointer: Option<(u8, f32, f32)> = None;
    let mut local_face = FaceFrame::neutral(0);

    let mut locomotion = LocomotionState::default();
    let mut remote_jitter = PoseJitterBuffer::default();
    let mut remote_avatar = MinimalVoxelBustRenderer::new();
    let mut spatial = SpatialTemplate::new(layout);

    let start = Instant::now();
    let mut last_frame = Instant::now();
    let mut last_avatar_tx = Instant::now();
    let mut avatar_seq = 0u16;
    let mut rendered_frames = 0u32;
    let mut first_render_at: Option<Instant> = None;
    let mut primitives = Vec::<RenderPrimitive>::with_capacity(256);

    loop {
        if !xr_ctx.poll_events()? {
            break;
        }
        if !xr_ctx.session_running {
            thread::sleep(Duration::from_millis(16));
            continue;
        }

        // Drain daemon IPC events.
        while let Ok(msg) = ipc_rx.try_recv() {
            match msg {
                DaemonToXr::SessionStatus(s) => {
                    local_peer_id = s.local_peer_id;
                    remote_peer_id = s.remote_peer_id;
                    remote_display_name = s.remote_display_name;
                    mic_muted = s.mic_muted;
                }
                DaemonToXr::RemoteAvatarRaw { recv_ms, bytes } => {
                    if let Some(pkt) = decode_avatar_packet(&bytes) {
                        remote_jitter.push_packet(&pkt, recv_ms as f64);
                    }
                }
                DaemonToXr::LocalFace(f) => {
                    local_face.arkit52 = f.arkit52;
                    local_face.rms = f.rms;
                    local_face.speaking = f.speaking;
                    local_face.openness = f.openness;
                    local_face.left_blink = f.left_blink;
                    local_face.right_blink = f.right_blink;
                }
                DaemonToXr::Control(ctrl) => match ctrl {
                    ControlMessage::LayoutChange { layout: l } => {
                        layout = l;
                        spatial.layout = l;
                    }
                    ControlMessage::BackdropChange { backdrop } => {
                        let _ = renderer.set_backdrop(&backdrop);
                    }
                    ControlMessage::ScreenState { sharing, .. } => {
                        remote_sharing = sharing;
                        if !sharing {
                            video_layer.set_ended();
                        }
                    }
                    ControlMessage::VoiceState { muted, .. } => {
                        remote_muted = muted;
                    }
                    ControlMessage::Pointer {
                        visible,
                        u,
                        v,
                        screen_owner_peer_id,
                        ..
                    } => {
                        remote_pointer = if visible {
                            Some((screen_owner_peer_id, u, v))
                        } else {
                            None
                        };
                    }
                    ControlMessage::PeerInfo { display_name, .. } => {
                        remote_display_name = display_name;
                    }
                    _ => {}
                },
                DaemonToXr::VideoAccessUnit { pts_us, data, .. } => {
                    remote_sharing = true;
                    video_layer.push_access_unit(pts_us, data);
                }
                DaemonToXr::VideoEnded => {
                    remote_sharing = false;
                    video_layer.set_ended();
                }
            }
        }

        let frame_state = xr_ctx.frame_wait.wait()?;
        xr_ctx.frame_stream.begin()?;
        let now = Instant::now();
        let dt_sec = (now - last_frame).as_secs_f32().clamp(0.001, 0.1);
        last_frame = now;
        let elapsed_sec = (now - start).as_secs_f32();
        let now_ms = (now - start).as_secs_f64() * 1000.0;

        if !frame_state.should_render {
            xr_ctx.frame_stream.end(
                frame_state.predicted_display_time,
                oxr::EnvironmentBlendMode::OPAQUE,
                &[],
            )?;
            continue;
        }

        let inputs = xr_ctx.sample_inputs(frame_state.predicted_display_time);
        if inputs.cycle_backdrop_edge {
            let next = next_backdrop_id(renderer.backdrop_id());
            let _ = renderer.set_backdrop(next);
            let _ = ipc_tx.try_send(XrToDaemon::Control(ControlMessage::BackdropChange {
                backdrop: next.to_string(),
            }));
        }
        if inputs.toggle_layout_edge {
            layout = match layout {
                LobbyLayout::CoWatch => LobbyLayout::Conversational,
                LobbyLayout::Conversational => LobbyLayout::CoWatch,
            };
            spatial.layout = layout;
            let _ = ipc_tx.try_send(XrToDaemon::Control(ControlMessage::LayoutChange { layout }));
        }
        if inputs.toggle_mute_edge {
            mic_muted = !mic_muted;
            let _ = ipc_tx.try_send(XrToDaemon::SetUserMute(mic_muted));
        }

        locomotion.update(
            inputs.head_pos,
            inputs.head_quat,
            inputs.left_stick,
            inputs.right_stick,
            inputs.recenter_pressed,
            dt_sec,
        );

        let local_seat = get_seat_anchor(layout, local_peer_id as usize);
        let world_rig = rig_to_world(local_seat, locomotion.rig);
        let world_rig_rot = Quat::from_rotation_y(world_rig.yaw_rad);
        let world_rig_pos = Vec3::from_array(world_rig.position);

        let local_screen = get_seat_screen_transform(layout, local_peer_id as usize);
        let remote_screen = get_seat_screen_transform(layout, remote_peer_id as usize);

        // Upload newest decoded video frame into Quad swapchain.
        if let Err(e) = video_layer.poll_and_upload(&xr_ctx) {
            log::warn!("video upload error: {e}");
        }

        // Update remote avatar bust from jitter buffer.
        if let Some(sampled) = remote_jitter.sample(now_ms) {
            let (wpos, wrot) =
                spatial.to_world_pose(remote_peer_id as usize, sampled.pos_meters, sampled.rot_quat);
            let r_seat = get_seat_anchor(layout, remote_peer_id as usize);
            let r_rot = Quat::from_rotation_y(r_seat.yaw_rad);
            let r_pos = Vec3::from_array(r_seat.position);
            let to_r_world = |h: &HandPose| HandPose {
                wrist_pos: (r_pos + r_rot * Vec3::from_array(h.wrist_pos)).to_array(),
                wrist_quat: (r_rot * Quat::from_xyzw(h.wrist_quat[0], h.wrist_quat[1], h.wrist_quat[2], h.wrist_quat[3]))
                    .normalize()
                    .to_array(),
                joints: h.joints,
            };
            remote_avatar.update(
                &AvatarRendererState {
                    pose: AvatarWorldPose {
                        position: wpos,
                        quaternion: wrot,
                    },
                    face: sampled.face,
                    display_name: remote_display_name.clone(),
                    muted: remote_muted,
                    is_local: false,
                    accent_color_hex: 0xa78bfa,
                    hands: AvatarHandsWorldState {
                        left: sampled.hands.left.as_ref().map(to_r_world),
                        right: sampled.hands.right.as_ref().map(to_r_world),
                    },
                },
                dt_sec,
            );
        }

        // Build scene primitives (remote bust, local hands, bezels, idle screen quads, pointers).
        primitives.clear();
        primitives.extend_from_slice(remote_avatar.primitives());
        for hand in [&inputs.left_hand, &inputs.right_hand].into_iter().flatten() {
            let wh = to_world_hand(world_rig_rot, world_rig_pos, vr_lobby_avatar::IDENTITY_RIG, hand);
            push_hand_primitives(&mut primitives, &wh, 0x7dd3fc);
        }

        // Screen bezels & idle panels.
        let bezel_col = srgb_hex_to_linear(0x0f1726, 0.90);
        let idle_col = srgb_hex_to_linear(0x10273f, 0.96);
        for (scr, has_video) in [(&local_screen, false), (&remote_screen, video_layer.is_active())] {
            let srot = Quat::from_rotation_y(scr.yaw_rad);
            let bpos = Vec3::from_array(scr.position) + srot * Vec3::new(0.0, 0.0, -0.015);
            primitives.push(RenderPrimitive {
                kind: PrimitiveKind::Box,
                position: bpos.to_array(),
                rotation: srot.to_array(),
                scale: [scr.width_m + 0.07, scr.height_m + 0.07, 0.018],
                color: bezel_col,
                alpha_blend: false,
            });
            if !has_video {
                primitives.push(RenderPrimitive {
                    kind: PrimitiveKind::Box,
                    position: scr.position,
                    rotation: srot.to_array(),
                    scale: [scr.width_m, scr.height_m, 0.008],
                    color: idle_col,
                    alpha_blend: false,
                });
            }
        }

        // Aim ray intersection against screens for pointer sync.
        let mut local_hit: Option<(u8, f32, f32, Vec3)> = None;
        for aim in [&inputs.right_aim, &inputs.left_aim].into_iter().flatten() {
            let origin = world_rig_pos + world_rig_rot * Vec3::from_array(aim.0);
            let q = world_rig_rot * Quat::from_xyzw(aim.1[0], aim.1[1], aim.1[2], aim.1[3]);
            let dir = (q * Vec3::new(0.0, 0.0, -1.0)).normalize();
            let mut best: Option<(u8, f32, f32, f32)> = None;
            for (owner, scr) in [(remote_peer_id, &remote_screen), (local_peer_id, &local_screen)] {
                if let Some((u, v, dist)) = intersect_screen(scr, origin, dir) {
                    if best.is_none_or(|b| dist < b.3) {
                        best = Some((owner, u, v, dist));
                    }
                }
            }
            if let Some((owner, u, v, dist)) = best {
                local_hit = Some((owner, u, v, origin + dir * dist));
                break;
            }
        }
        if let Some((_, _, _, pt)) = local_hit {
            primitives.push(RenderPrimitive {
                kind: PrimitiveKind::Sphere,
                position: pt.to_array(),
                rotation: [0.0, 0.0, 0.0, 1.0],
                scale: [0.036, 0.036, 0.036],
                color: srgb_hex_to_linear(0x7dd3fc, 1.0),
                alpha_blend: false,
            });
        }
        if let Some((owner, u, v)) = remote_pointer {
            let scr = if owner == local_peer_id { &local_screen } else { &remote_screen };
            let rot = Quat::from_rotation_y(scr.yaw_rad);
            let pt = Vec3::from_array(scr.position)
                + rot * Vec3::new((u - 0.5) * scr.width_m, (0.5 - v) * scr.height_m, 0.015);
            primitives.push(RenderPrimitive {
                kind: PrimitiveKind::Sphere,
                position: pt.to_array(),
                rotation: [0.0, 0.0, 0.0, 1.0],
                scale: [0.036, 0.036, 0.036],
                color: srgb_hex_to_linear(0xa78bfa, 1.0),
                alpha_blend: false,
            });
        }

        // Send 30 Hz seat-local avatar packet + HRTF pose to daemon.
        if last_avatar_tx.elapsed() >= Duration::from_millis(33) {
            last_avatar_tx = now;
            let seat_pos = apply_rig_to_point(locomotion.rig, inputs.head_pos);
            let seat_quat = apply_rig_to_quat(locomotion.rig, inputs.head_quat);
            let mut flags = 0u8;
            let gaze = if let Some(g) = inputs.eye_gaze_deg {
                flags |= AVATAR_FLAG_HAS_EYE_GAZE;
                [encode_eye_gaze_deg(g[0]), encode_eye_gaze_deg(g[1])]
            } else {
                [0, 0]
            };
            if local_face.speaking && !mic_muted {
                flags |= AVATAR_FLAG_SPEAKING;
            }
            let wire_hands = if inputs.left_hand.is_some() || inputs.right_hand.is_some() {
                flags |= AVATAR_FLAG_HAS_HANDS;
                let cv = |h: &HandPose| {
                    hand_pose_to_wire(&HandPose {
                        wrist_pos: apply_rig_to_point(locomotion.rig, h.wrist_pos),
                        wrist_quat: apply_rig_to_quat(locomotion.rig, h.wrist_quat),
                        joints: h.joints,
                    })
                };
                Some(WireHands {
                    left: inputs.left_hand.as_ref().map(cv),
                    right: inputs.right_hand.as_ref().map(cv),
                })
            } else {
                None
            };
            avatar_seq = avatar_seq.wrapping_add(1);
            let pkt = AvatarPacket {
                peer_id: local_peer_id,
                flags,
                seq: avatar_seq,
                media_ts_ms: now_ms as u32,
                delta_pos_mm: [
                    (seat_pos[0] * 1000.0).round().clamp(-32768.0, 32767.0) as i16,
                    (seat_pos[1] * 1000.0).round().clamp(-32768.0, 32767.0) as i16,
                    (seat_pos[2] * 1000.0).round().clamp(-32768.0, 32767.0) as i16,
                ],
                delta_rot_quat: seat_quat,
                eye_gaze: gaze,
                blink_flags: pack_blink_flags(false, false, 1.0),
                arkit52: None,
                hands: wire_hands,
            };
            if let Ok(bytes) = encode_avatar_packet(&pkt) {
                let _ = ipc_tx.try_send(XrToDaemon::AvatarRaw(bytes));
            }
            let l_pos = world_rig_pos + world_rig_rot * Vec3::from_array(inputs.head_pos);
            let l_rot = world_rig_rot
                * Quat::from_xyzw(
                    inputs.head_quat[0],
                    inputs.head_quat[1],
                    inputs.head_quat[2],
                    inputs.head_quat[3],
                )
                .normalize();
            let _ = ipc_tx.try_send(XrToDaemon::HrtfPose(HrtfPosePayload {
                listener_pos: l_pos.to_array(),
                listener_fwd: (l_rot * Vec3::new(0.0, 0.0, -1.0)).to_array(),
                listener_up: (l_rot * Vec3::Y).to_array(),
                remote_mouth_pos: remote_avatar.mouth_world_position(),
            }));
            if let Some((owner, u, v, _)) = local_hit {
                let _ = ipc_tx.try_send(XrToDaemon::Control(ControlMessage::Pointer {
                    peer_id: local_peer_id,
                    visible: true,
                    u,
                    v,
                    screen_owner_peer_id: owner,
                }));
            }
        }

        // Locate stereo views in ref space and transform by inverse world rig.
        let (_, views) = xr_ctx.session.locate_views(
            oxr::ViewConfigurationType::PRIMARY_STEREO,
            frame_state.predicted_display_time,
            &xr_ctx.ref_space,
        )?;
        let rig_from_world = Mat4::from_rotation_translation(world_rig_rot, world_rig_pos).inverse();
        let view_mats = [
            view_matrix_from_pose(
                [views[0].pose.position.x, views[0].pose.position.y, views[0].pose.position.z],
                [
                    views[0].pose.orientation.x,
                    views[0].pose.orientation.y,
                    views[0].pose.orientation.z,
                    views[0].pose.orientation.w,
                ],
            ) * rig_from_world,
            view_matrix_from_pose(
                [views[1].pose.position.x, views[1].pose.position.y, views[1].pose.position.z],
                [
                    views[1].pose.orientation.x,
                    views[1].pose.orientation.y,
                    views[1].pose.orientation.z,
                    views[1].pose.orientation.w,
                ],
            ) * rig_from_world,
        ];
        let proj_mats = [
            proj_matrix_from_fov(&views[0].fov, 0.05, 80.0),
            proj_matrix_from_fov(&views[1].fov, 0.05, 80.0),
        ];

        let punch = if remote_sharing && video_layer.is_active() {
            Some(screen_model_matrix(&remote_screen, 0.0, 0.0, 1.0))
        } else {
            None
        };

        let color_idx = XrContext::acquire_swapchain_index(&mut xr_ctx.color_swapchain)? as usize;
        let depth_idx = if let Some(ref mut dsc) = xr_ctx.depth_swapchain {
            Some(XrContext::acquire_swapchain_index(dsc)? as usize)
        } else {
            None
        };

        renderer.render_frame(
            color_idx,
            view_mats,
            proj_mats,
            &primitives,
            punch,
            elapsed_sec,
        )?;

        xr_ctx.color_swapchain.release_image()?;
        if let Some(ref mut dsc) = xr_ctx.depth_swapchain {
            dsc.release_image()?;
        }

        // Submit underlay Quad/Cylinder layer (when video active) + Projection layer with depth!
        let rect = oxr::Rect2Di {
            offset: oxr::Offset2Di { x: 0, y: 0 },
            extent: oxr::Extent2Di {
                width: xr_ctx.view_width as i32,
                height: xr_ctx.view_height as i32,
            },
        };
        let depth_infos = depth_idx.map(|_| {
            let dsc = xr_ctx.depth_swapchain.as_ref().unwrap();
            [0usize, 1usize].map(|i| oxr::sys::CompositionLayerDepthInfoKHR {
                ty: oxr::sys::CompositionLayerDepthInfoKHR::TYPE,
                next: std::ptr::null(),
                sub_image: oxr::sys::SwapchainSubImage {
                    swapchain: dsc.as_raw(),
                    image_rect: rect,
                    image_array_index: i as u32,
                },
                min_depth: 0.0,
                max_depth: 1.0,
                near_z: 0.05,
                far_z: 80.0,
            })
        });
        let proj_views = [0usize, 1usize].map(|i| {
            let mut raw = oxr::CompositionLayerProjectionView::new()
                .pose(views[i].pose)
                .fov(views[i].fov)
                .sub_image(
                    oxr::SwapchainSubImage::new()
                        .swapchain(&xr_ctx.color_swapchain)
                        .image_array_index(i as u32)
                        .image_rect(rect),
                )
                .into_raw();
            if let Some(ref di) = depth_infos {
                raw.next = (&di[i] as *const oxr::sys::CompositionLayerDepthInfoKHR).cast();
            }
            unsafe { oxr::CompositionLayerProjectionView::from_raw(raw) }
        });
        let proj_layer = oxr::CompositionLayerProjection::new()
            .layer_flags(oxr::CompositionLayerFlags::BLEND_TEXTURE_SOURCE_ALPHA)
            .space(&xr_ctx.ref_space)
            .views(&proj_views);

        if remote_sharing && video_layer.is_active() {
            let (vw, vh) = video_layer.dimensions();
            let v_rect = oxr::Rect2Di {
                offset: oxr::Offset2Di { x: 0, y: 0 },
                extent: oxr::Extent2Di {
                    width: vw as i32,
                    height: vh as i32,
                },
            };
            let scr_ref_pos = rig_from_world.transform_point3(Vec3::from_array(remote_screen.position));
            let scr_ref_rot = world_rig_rot.inverse() * Quat::from_rotation_y(remote_screen.yaw_rad);
            let qpose = oxr::Posef {
                position: oxr::Vector3f {
                    x: scr_ref_pos.x,
                    y: scr_ref_pos.y,
                    z: scr_ref_pos.z,
                },
                orientation: oxr::Quaternionf {
                    x: scr_ref_rot.x,
                    y: scr_ref_rot.y,
                    z: scr_ref_rot.z,
                    w: scr_ref_rot.w,
                },
            };
            let sc_ref = video_layer.swapchain().unwrap();
            if args.cylinder_screen && xr_ctx.caps.cylinder_layer {
                let cyl = oxr::CompositionLayerCylinderKHR::new()
                    .space(&xr_ctx.ref_space)
                    .sub_image(oxr::SwapchainSubImage::new().swapchain(sc_ref).image_rect(v_rect))
                    .pose(qpose)
                    .radius(3.2)
                    .central_angle(remote_screen.width_m / 3.2)
                    .aspect_ratio(remote_screen.width_m / remote_screen.height_m);
                xr_ctx.frame_stream.end(
                    frame_state.predicted_display_time,
                    oxr::EnvironmentBlendMode::OPAQUE,
                    &[&cyl, &proj_layer],
                )?;
            } else {
                let quad = oxr::CompositionLayerQuad::new()
                    .space(&xr_ctx.ref_space)
                    .sub_image(oxr::SwapchainSubImage::new().swapchain(sc_ref).image_rect(v_rect))
                    .pose(qpose)
                    .size(oxr::Extent2Df {
                        width: remote_screen.width_m,
                        height: remote_screen.height_m,
                    });
                xr_ctx.frame_stream.end(
                    frame_state.predicted_display_time,
                    oxr::EnvironmentBlendMode::OPAQUE,
                    &[&quad, &proj_layer],
                )?;
            }
        } else {
            xr_ctx.frame_stream.end(
                frame_state.predicted_display_time,
                oxr::EnvironmentBlendMode::OPAQUE,
                &[&proj_layer],
            )?;
        }

        if first_render_at.is_none() {
            first_render_at = Some(Instant::now());
        }
        rendered_frames += 1;
        if args.frames > 0 && rendered_frames >= args.frames {
            let dt = first_render_at.unwrap().elapsed().as_secs_f64().max(0.001);
            let fps = (rendered_frames.saturating_sub(1)) as f64 / dt;
            println!(
                "PASS: rendered {rendered_frames} frames @ {fps:.1} fps ({}x{} multiview 4x MSAA, depth_layer={}, hand_tracking={}, eye_gaze={}, backdrop={})",
                xr_ctx.view_width,
                xr_ctx.view_height,
                xr_ctx.caps.depth_layer,
                xr_ctx.caps.hand_tracking,
                xr_ctx.caps.eye_gaze,
                renderer.backdrop_id()
            );
            break;
        }
    }

    video_layer.destroy(&xr_ctx.vk_device);
    drop(renderer);
    Ok(())
}
