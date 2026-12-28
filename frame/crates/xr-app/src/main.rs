//! `vr-lobby-xr`: native OpenXR + Vulkan Steam Frame lobby client with full web parity.

mod backdrops;
mod desk_view;
mod gpu_assets;
mod scene_capture;
mod share_governor;
mod ui_text;
mod video_layer;
mod vk_renderer;
mod world_view;
mod xr;

use std::cell::RefCell;
use std::collections::{HashSet, VecDeque};
use std::io::Write;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::Result;
use clap::{Parser, ValueEnum};
use glam::{Mat4, Quat, Vec3};
use openxr as oxr;
use serde_json::{json, Value};
use vr_lobby_rules::oneshot;
use vr_lobby_avatar::minimal_bust::push_hand_primitives;
use vr_lobby_avatar::{
    apply_rig_to_point, apply_rig_to_quat, get_seat_anchor, get_seat_screen_transform,
    hand_pose_to_wire, rig_to_world, srgb_hex_to_linear, AvatarHandsWorldState, AvatarRenderer,
    AvatarRendererState, AvatarWorldPose, FaceFrame, HandPose, Handedness, LocomotionState,
    MinimalVoxelBustRenderer, PoseJitterBuffer, PrimitiveKind, RenderPrimitive, ScreenTransform,
    SpatialTemplate,
};
use vr_lobby_capture::streamer::{
    SteamUiEvent, SteamUiStreamerConfig, SteamUiStreamerHandle, StreamLimits,
};
use vr_lobby_games::DeskEvent;
use vr_lobby_proto::ipc::{
    decode_daemon_to_xr, default_daemon_sock_path, encode_xr_to_daemon, read_ipc_frame_sync,
    DaemonToXr, GameShelfIpcAction, HrtfPosePayload, XrToDaemon,
};
use vr_lobby_proto::{
    decode_avatar_packet, encode_avatar_packet, encode_eye_gaze_deg, pack_blink_flags,
    AvatarPacket, ControlMessage, LobbyLayout, RoomToolKind, WireHands, WorldEntity, WorldEvent,
    WorldPhysics, AVATAR_FLAG_HAS_EYE_GAZE, AVATAR_FLAG_HAS_HANDS, AVATAR_FLAG_SPEAKING,
};
use vr_lobby_rules::{
    quickjs_sandbox_factory, BridgeMessage, BridgeOp, CaptureView, LoadOutcome, NoticeSource,
    OpError, PageMessage, RoomView, RuleError, RuleSetInfo, RulesHost, RulesLoadArgs,
    RulesWorldBridge, WATCH_INTERVAL_MS,
};
use vr_lobby_ui::{
    render_nameplate, Canvas, CombinedInteractables, DrawerGameItem, DrawerRuleSetItem, DrawerTab,
    LobbyDrawer, LobbyDrawerAction, LobbyDrawerSnapshot, MenuTarget, NameplateKey, PinchDetector,
    PointerSourceId, RuleSetOwner, SceneInteractable, TalkButtonState, TalkIndicatorState,
    TriggerHysteresis, UiColor, WristMenu, CaptionPanelState, NAMEPLATE_H, NAMEPLATE_W,
};
use vr_lobby_world::{available_engines, InteractHand, InteractSource};

use crate::backdrops::next_backdrop_id;
use crate::desk_view::DeskViewState;
use crate::gpu_assets::{AssetLoader, DynamicTexture, GpuAssets, LoadedAsset};
use crate::scene_capture::{capture_camera, PendingScreenshotRequest, SceneCapture};
use crate::share_governor::ShareGovernor;
use crate::ui_text::{SignAtlas, SignCardSpec, SignQuad};
use crate::video_layer::VideoLayer;
use crate::vk_renderer::{PbrMeshDraw, TexturedQuadDraw, VideoQuadInput, VkRenderer};
use crate::world_view::{billboard_y, WorldViewState};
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
    #[arg(long)]
    share_steam_ui: bool,
    #[arg(long, default_value = ":0")]
    share_display: String,
    #[arg(long, default_value = "valve.steam.gamepadui.main")]
    share_target: String,
    #[arg(long)]
    demo_fallbacks: bool,
    #[arg(long)]
    probe_dual_video: Option<PathBuf>,
}

fn spawn_ipc_client(sock_path: PathBuf) -> (SyncSender<XrToDaemon>, Receiver<DaemonToXr>) {
    let (out_tx, out_rx) = mpsc::sync_channel::<XrToDaemon>(128);
    let (in_tx, in_rx) = mpsc::sync_channel::<DaemonToXr>(256);

    thread::Builder::new()
        .name("vr-lobby-xr-ipc".into())
        .spawn(move || 'outer: loop {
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
        })
        .expect("spawning IPC client thread");

    (out_tx, in_rx)
}

fn intersect_screen(screen: &ScreenTransform, origin: Vec3, dir: Vec3) -> Option<(f32, f32, f32)> {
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
    let world_q = (seat_rot
        * Quat::from_xyzw(local_q[0], local_q[1], local_q[2], local_q[3]))
    .normalize();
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

fn to_interact_source(src: PointerSourceId) -> InteractSource {
    match src {
        PointerSourceId::Left => InteractSource::Left,
        PointerSourceId::Right => InteractSource::Right,
        PointerSourceId::Flat => InteractSource::Flat,
    }
}

fn to_interact_hand(hand: Handedness) -> InteractHand {
    match hand {
        Handedness::Left => InteractHand::Left,
        Handedness::Right => InteractHand::Right,
    }
}

fn to_games_hand(hand: Handedness) -> vr_lobby_games::Hand {
    match hand {
        Handedness::Left => vr_lobby_games::Hand::Left,
        Handedness::Right => vr_lobby_games::Hand::Right,
    }
}

struct DeskInteractAdapter {
    desk: Rc<RefCell<DeskViewState>>,
    events: Rc<RefCell<Vec<DeskEvent>>>,
}

impl SceneInteractable for DeskInteractAdapter {
    fn aim(&mut self, source: PointerSourceId, origin: Vec3, direction: Vec3) -> Option<f32> {
        let mut d = self.desk.borrow_mut();
        if !d.enabled {
            return None;
        }
        d.desk.aim(DeskViewState::desk_pointer_from_ui(source), origin, direction)
    }

    fn clear_aim(&mut self, source: PointerSourceId) {
        self.desk
            .borrow_mut()
            .desk
            .clear_aim(DeskViewState::desk_pointer_from_ui(source));
    }

    fn set_local_hand(&mut self, hand: Handedness, position: Option<Vec3>, quaternion: Option<Quat>) {
        self.desk
            .borrow_mut()
            .desk
            .set_local_hand(to_games_hand(hand), position, quaternion);
    }

    fn press(&mut self, source: PointerSourceId) -> bool {
        let mut d = self.desk.borrow_mut();
        if !d.enabled {
            return false;
        }
        let outcome = d.desk.press(DeskViewState::desk_pointer_from_ui(source));
        if let Some(ev) = outcome.event {
            self.events.borrow_mut().push(ev);
        }
        outcome.consumed
    }

    fn release(&mut self, source: PointerSourceId) {
        let mut d = self.desk.borrow_mut();
        if let Some(ev) = d.desk.release(DeskViewState::desk_pointer_from_ui(source)) {
            self.events.borrow_mut().push(ev);
        }
    }

    fn release_all(&mut self) {
        let mut d = self.desk.borrow_mut();
        let evs = d.desk.release_all();
        self.events.borrow_mut().extend(evs);
    }

    fn is_holding(&self, source: PointerSourceId) -> bool {
        let d = self.desk.borrow();
        d.enabled
            && d.desk
                .focus()
                .is_some_and(|f| f.held)
            && matches!(source, PointerSourceId::Left | PointerSourceId::Right)
    }
}

struct WorldInteractAdapter {
    world: Rc<RefCell<WorldViewState>>,
}

impl SceneInteractable for WorldInteractAdapter {
    fn aim(&mut self, source: PointerSourceId, origin: Vec3, direction: Vec3) -> Option<f32> {
        let mut w = self.world.borrow_mut();
        let WorldViewState {
            interact, runtime, ..
        } = &mut *w;
        interact.aim(to_interact_source(source), origin, direction, runtime)
    }

    fn clear_aim(&mut self, source: PointerSourceId) {
        self.world
            .borrow_mut()
            .interact
            .clear_aim(to_interact_source(source));
    }

    fn set_local_hand(&mut self, hand: Handedness, position: Option<Vec3>, quaternion: Option<Quat>) {
        self.world
            .borrow_mut()
            .interact
            .set_local_hand(to_interact_hand(hand), position, quaternion);
    }

    fn press(&mut self, source: PointerSourceId) -> bool {
        let mut w = self.world.borrow_mut();
        let WorldViewState {
            interact, runtime, ..
        } = &mut *w;
        interact.press(to_interact_source(source), runtime)
    }

    fn release(&mut self, source: PointerSourceId) {
        let mut w = self.world.borrow_mut();
        let WorldViewState {
            interact, runtime, ..
        } = &mut *w;
        interact.release(to_interact_source(source), runtime);
    }

    fn release_all(&mut self) {
        let mut w = self.world.borrow_mut();
        let WorldViewState {
            interact, runtime, ..
        } = &mut *w;
        interact.release_all(runtime);
    }

    fn is_holding(&self, source: PointerSourceId) -> bool {
        self.world
            .borrow()
            .interact
            .is_holding(to_interact_source(source))
    }
}

struct XrRulesBridge<'a> {
    world: &'a mut WorldViewState,
    caption: &'a mut CaptionPanelState,
    caption_dirty: &'a mut bool,
    head_pos: Vec3,
    head_fwd: Vec3,
    players_json: Value,
    now_ms: u64,
    rules_changed: bool,
}

impl RulesWorldBridge for XrRulesBridge<'_> {
    fn local_peer_id(&self) -> u8 {
        self.world.local_peer_id()
    }

    fn get(&self, id: &str) -> Option<WorldEntity> {
        self.world.store.get(id).cloned()
    }

    fn entities(&self) -> Vec<WorldEntity> {
        self.world.store.entities().cloned().collect()
    }

    fn physics(&self) -> WorldPhysics {
        self.world.store.physics().clone()
    }

    fn players(&self) -> Value {
        self.players_json.clone()
    }

    fn peer_ready(&self) -> bool {
        self.world.peer_ready
    }

    fn spawn(&mut self, spec: &Value) -> Result<WorldEntity, RuleError> {
        // record_external = false: RulesHost updates its own queues directly.
        self.world
            .local_spawn(spec, NoticeSource::Agent, false, self.now_ms)
    }

    fn update(&mut self, id: &str, patch: &Value) -> Result<WorldEntity, RuleError> {
        self.world
            .local_update(id, patch, NoticeSource::Agent, false, self.now_ms)
    }

    fn remove(&mut self, id: &str) -> bool {
        self.world.local_remove(id, NoticeSource::Agent, false)
    }

    fn set_physics(&mut self, physics: &Value) -> Result<WorldPhysics, RuleError> {
        self.world
            .local_set_physics(physics, NoticeSource::Agent, false)
    }

    fn emit(&mut self, event: WorldEvent, local: bool) -> Result<(), RuleError> {
        self.world.local_emit(event, local, false, self.now_ms);
        Ok(())
    }

    fn say(&mut self, text: &str) -> Result<(), RuleError> {
        let _ = self
            .caption
            .show(text, self.head_pos, self.head_fwd, self.now_ms);
        *self.caption_dirty = true;
        Ok(())
    }

    fn drive(&mut self, id: &str, pos: [f32; 3], rot: [f32; 4]) -> bool {
        self.world.runtime.drive(
            id,
            [pos[0] as f64, pos[1] as f64, pos[2] as f64],
            [rot[0] as f64, rot[1] as f64, rot[2] as f64, rot[3] as f64],
        )
    }

    fn on_change(&mut self) {
        self.rules_changed = true;
    }
}

fn send_bridge_ok(ipc_tx: &SyncSender<XrToDaemon>, conn_id: u64, id: u64, result: Value) {
    if let Ok(msg_json) = (PageMessage::OpOk { id, result }).to_json_string() {
        let _ = ipc_tx.try_send(XrToDaemon::BridgeReply { conn_id, msg_json });
    }
}

fn send_bridge_err(ipc_tx: &SyncSender<XrToDaemon>, conn_id: u64, id: u64, error: OpError) {
    if let Ok(msg_json) = (PageMessage::OpErr { id, error }).to_json_string() {
        let _ = ipc_tx.try_send(XrToDaemon::BridgeReply { conn_id, msg_json });
    }
}

fn flush_rules_outbound(rules_host: &mut RulesHost, ipc_tx: &SyncSender<XrToDaemon>) {
    for out in rules_host.drain_outbound_messages() {
        let _ = ipc_tx.try_send(XrToDaemon::WorldOp(Box::new(out)));
    }
}

fn make_pointer_dot_rgba() -> Vec<u8> {
    let sz = 64u32;
    let mut c = Canvas::new(sz, sz).expect("pointer dot canvas");
    c.fill_circle(32.0, 32.0, 26.0, UiColor::rgba(56, 189, 248, 96));
    c.fill_circle(32.0, 32.0, 14.0, UiColor::rgba(125, 211, 252, 235));
    c.fill_circle(32.0, 32.0, 7.0, UiColor::WHITE);
    c.into_rgba8()
}

fn build_players_json(
    local_peer_id: u8,
    remote_peer_id: u8,
    local_head_pos: Vec3,
    local_head_rot: Quat,
    remote_head_pos: Vec3,
    remote_head_rot: Quat,
    peer_ready: bool,
) -> Value {
    let mut players = vec![json!({
        "peer_id": local_peer_id,
        "local": true,
        "head": {
            "pos": local_head_pos.to_array(),
            "rot": local_head_rot.to_array(),
        }
    })];
    if peer_ready {
        players.push(json!({
            "peer_id": remote_peer_id,
            "local": false,
            "head": {
                "pos": remote_head_pos.to_array(),
                "rot": remote_head_rot.to_array(),
            }
        }));
    }
    Value::Array(players)
}

fn emit_laser(primitives: &mut Vec<RenderPrimitive>, origin: Vec3, end: Vec3, color_hex: u32) {
    let diff = end - origin;
    let len = diff.length();
    if len < 0.02 {
        return;
    }
    let dir = diff / len;
    let rot = Quat::from_rotation_arc(Vec3::Y, dir);
    let mid = (origin + end) * 0.5;
    primitives.push(RenderPrimitive {
        kind: PrimitiveKind::Cylinder,
        position: mid.to_array(),
        rotation: rot.to_array(),
        scale: [0.004, len, 0.004],
        color: srgb_hex_to_linear(color_hex, 0.55),
        emissive: srgb_hex_to_linear(color_hex, 0.0),
        alpha_blend: true,
    });
}

fn parse_bridge_request(op_json: &str) -> Option<(String, Value)> {
    if let Some(BridgeMessage::OpRequest { op, args, .. }) = BridgeMessage::from_json_str(op_json) {
        return Some((op, args));
    }
    let val: Value = serde_json::from_str(op_json).ok()?;
    let obj = val.as_object()?;
    let op = obj.get("op").and_then(Value::as_str)?.to_string();
    let args = obj.get("args").cloned().unwrap_or_else(|| json!({}));
    Some((op, args))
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
    let (aux_cmd, aux_fence, tex_set_layout) = renderer.aux_handles();
    let mut gpu_assets = GpuAssets::new(
        &xr_ctx.vk_instance,
        xr_ctx.vk_pdev,
        xr_ctx.vk_mem_props,
        xr_ctx.vk_device.clone(),
        xr_ctx.vk_queue,
        aux_cmd,
        aux_fence,
        tex_set_layout,
    )?;
    let asset_loader = AssetLoader::spawn();
    let mut scene_capture = SceneCapture::new(&xr_ctx.vk_device)?;
    let mut local_video_layer = VideoLayer::new(&xr_ctx)?;
    let mut remote_video_layer = VideoLayer::new(&xr_ctx)?;

    let probe_aus: Option<Vec<Vec<u8>>> = match args.probe_dual_video {
        Some(ref path) => {
            let bytes = std::fs::read(path)?;
            let aus = vr_lobby_capture::decoder::split_annex_b_access_units(&bytes);
            log::info!(
                "Loaded dual-video probe {} ({} bytes, {} access units)",
                path.display(),
                bytes.len(),
                aus.len()
            );
            (!aus.is_empty()).then_some(aus)
        }
        None => None,
    };
    let mut probe_idx = 0usize;
    let mut probe_next_at = Instant::now();
    let (ipc_tx, ipc_rx) = spawn_ipc_client(sock_path);
    // Advertise native physics engines immediately (and again on SessionStatus).
    let _ = ipc_tx.try_send(XrToDaemon::WorldEngines(available_engines()));

    let mut layout: LobbyLayout = args.layout.into();
    let mut role = "host".to_string();
    let mut connection_state = "connecting".to_string();
    let mut invite_addr = String::new();
    let mut local_peer_id = 0u8;
    let mut remote_peer_id = 1u8;
    let mut local_display_name = "Player".to_string();
    let mut remote_display_name = "Friend".to_string();
    let mut handoff_reason: Option<String> = None;
    let mut remote_muted = false;
    let mut remote_speaking = false;
    let mut remote_sharing = probe_aus.is_some();
    let mut local_sharing = probe_aus.is_some();
    let mut moonlight_active = false;
    let mut cylinder_screen = args.cylinder_screen;
    let mut remote_limits = StreamLimits::default();
    let mut local_share_aus_sent = 0u64;
    let mut steam_streamer: Option<SteamUiStreamerHandle> = if args.share_steam_ui {
        Some(SteamUiStreamerHandle::start(SteamUiStreamerConfig {
            display: args.share_display.clone(),
            target_overlay: args.share_target.clone(),
            initial_limits: remote_limits,
        }))
    } else {
        None
    };
    let mut mic_muted = false;
    let mut agent_enabled = true;
    let mut bridge_status = "Off".to_string();
    let mut screenshot_count = 0u32;
    let mut remote_pointer: Option<(u8, f32, f32)> = None;
    let mut local_face = FaceFrame::neutral(0);

    let mut locomotion = LocomotionState::default();
    let mut remote_jitter = PoseJitterBuffer::default();
    let mut remote_avatar = MinimalVoxelBustRenderer::new();
    let mut remote_head_world = Vec3::new(0.62, 1.5, 1.95);
    let mut remote_rot_world = Quat::IDENTITY;
    let mut spatial = SpatialTemplate::new(layout);

    let world_rc = Rc::new(RefCell::new(WorldViewState::new(local_peer_id)));
    let desk_rc = Rc::new(RefCell::new(DeskViewState::new(local_peer_id, remote_peer_id)));
    let desk_events_rc = Rc::new(RefCell::new(Vec::<DeskEvent>::new()));
    let mut scene_combined = CombinedInteractables::new(vec![
        Box::new(DeskInteractAdapter {
            desk: Rc::clone(&desk_rc),
            events: Rc::clone(&desk_events_rc),
        }),
        Box::new(WorldInteractAdapter {
            world: Rc::clone(&world_rc),
        }),
    ]);

    let mut wrist_menu = WristMenu::new(renderer.backdrop_id()).with_drawer_button(true);
    let mut lobby_drawer = LobbyDrawer::new(LobbyDrawerSnapshot::default());
    let mut caption_panel = CaptionPanelState::new();
    let mut caption_dirty = false;
    let mut talk_indicator = TalkIndicatorState::new();
    let mut rules_host = RulesHost::new(quickjs_sandbox_factory());
    let mut share_governor = ShareGovernor::new(0);

    let mut trig_l = TriggerHysteresis::new();
    let mut trig_r = TriggerHysteresis::new();
    let mut sqz_l = TriggerHysteresis::new();
    let mut sqz_r = TriggerHysteresis::new();
    let mut pinch_l = PinchDetector::new();
    let mut pinch_r = PinchDetector::new();
    let mut talk_l = TalkButtonState::new();
    let mut talk_r = TalkButtonState::new();
    let mut talk_active = false;
    let mut talk_status_text: Option<(String, bool)> = None;
    let mut last_pointing_at: Option<String> = None;

    let mut wrist_tex = DynamicTexture::new();
    let mut drawer_tex = DynamicTexture::new();
    let mut nameplate_tex = DynamicTexture::new();
    let mut caption_tex = DynamicTexture::new();
    let mut talk_tex = DynamicTexture::new();
    let mut dot_tex = DynamicTexture::new();
    renderer.wait_all_in_flight()?;
    dot_tex.upload(&gpu_assets, 64, 64, &make_pointer_dot_rgba())?;

    let mut sign_atlas = SignAtlas::new();
    let mut board_lines = Vec::<String>::new();
    let mut sign_cards = Vec::<SignCardSpec>::new();
    let mut sign_quads = Vec::<SignQuad>::new();
    let mut pending_assets = Vec::<LoadedAsset>::new();
    let mut pending_rule_loads =
        Vec::<(u64, u64, String, oneshot::Receiver<Result<RuleSetInfo, RuleError>>)>::new();
    let mut pending_screenshots = VecDeque::<PendingScreenshotRequest>::new();

    let start = Instant::now();
    if args.demo_fallbacks {
        world_rc.borrow_mut().load_demo_fallbacks(0.0);
    }
    let mut last_frame = Instant::now();
    let mut last_avatar_tx = Instant::now();
    let mut last_rules_watch = Instant::now();
    let mut avatar_seq = 0u16;
    let mut rendered_frames = 0u32;
    let mut first_render_at: Option<Instant> = None;
    let mut exit_requested = false;
    let mut prev_head_pose: Option<(Vec3, Quat, Vec3)> = None;
    let mut primitives = Vec::<RenderPrimitive>::with_capacity(512);
    let mut pbr_draws = Vec::<PbrMeshDraw>::with_capacity(128);
    let mut textured_quads = Vec::<TexturedQuadDraw>::with_capacity(64);
    let mut cap_primitives = Vec::<RenderPrimitive>::with_capacity(512);
    let mut cap_pbr_draws = Vec::<PbrMeshDraw>::with_capacity(128);
    let mut cap_quads = Vec::<TexturedQuadDraw>::with_capacity(64);
    let mut cap_board_lines = Vec::<String>::new();
    let mut cap_cards = Vec::<SignCardSpec>::new();
    let mut cap_sign_quads = Vec::<SignQuad>::new();

    let mut window_frames = 0u32;
    let mut window_cpu_ms = 0.0f64;
    let mut window_submit_ms = 0.0f64;
    let mut window_max_cpu_ms = 0.0f64;
    let mut total_cpu_ms = 0.0f64;
    let mut total_submit_ms = 0.0f64;

    loop {
        if exit_requested || !xr_ctx.poll_events()? {
            break;
        }
        if !xr_ctx.session_running {
            thread::sleep(Duration::from_millis(16));
            continue;
        }

        // Collect decoded assets/cover-art from background worker without blocking.
        while let Some(loaded) = asset_loader.try_recv() {
            match loaded {
                LoadedAsset::Sound {
                    hash,
                    path,
                    mime,
                    duration_s,
                } => {
                    world_rc
                        .borrow_mut()
                        .on_sound_asset_ready(hash, path, mime, duration_s);
                }
                LoadedAsset::Failed { hash, error } => {
                    log::warn!("World asset {hash} failed: {error}");
                    world_rc.borrow_mut().on_asset_failed(&hash);
                }
                gpu_ready => pending_assets.push(gpu_ready),
            }
        }

        // Drain completed background JPEG screenshot encodes.
        while let Some(done) = scene_capture.try_recv_completed() {
            match done.result {
                Ok(shot) => {
                    screenshot_count += 1;
                    if let Ok(val) = serde_json::to_value(shot) {
                        send_bridge_ok(&ipc_tx, done.conn_id, done.id, val);
                    }
                }
                Err(msg) => {
                    send_bridge_err(
                        &ipc_tx,
                        done.conn_id,
                        done.id,
                        OpError::new("capture_failed", msg),
                    );
                }
            }
        }

        // Compute current head pose estimate for bridge ops triggered while draining IPC.
        let ipc_now_ms = start.elapsed().as_secs_f64() * 1000.0;
        let ipc_now_u64 = ipc_now_ms as u64;
        let local_seat = get_seat_anchor(layout, local_peer_id as usize);
        let world_rig = rig_to_world(local_seat, locomotion.rig);
        let world_rig_rot = Quat::from_rotation_y(world_rig.yaw_rad);
        let world_rig_pos = Vec3::from_array(world_rig.position);
        let (last_head_pos, last_head_rot, last_head_fwd) = prev_head_pose.unwrap_or_else(|| {
            (
                world_rig_pos + Vec3::new(0.0, 1.5, 0.0),
                world_rig_rot,
                world_rig_rot * Vec3::NEG_Z,
            )
        });

        // Drain daemon IPC events.
        while let Ok(msg) = ipc_rx.try_recv() {
            match msg {
                DaemonToXr::SessionStatus(s) => {
                    role = s.role;
                    connection_state = s.connection_state;
                    invite_addr = s.invite_addr;
                    local_peer_id = s.local_peer_id;
                    remote_peer_id = s.remote_peer_id;
                    local_display_name = s.display_name;
                    remote_display_name = s.remote_display_name;
                    mic_muted = s.mic_muted;
                    handoff_reason = s.handoff_reason;
                    world_rc.borrow_mut().set_local_peer_id(local_peer_id);
                    desk_rc.borrow_mut().set_peers(
                        local_peer_id,
                        remote_peer_id,
                        &local_display_name,
                        &remote_display_name,
                    );
                    let _ = ipc_tx.try_send(XrToDaemon::WorldEngines(available_engines()));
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
                        if renderer.set_backdrop(&backdrop).unwrap_or(false) {
                            world_rc.borrow_mut().unknown_backdrop = None;
                            wrist_menu.set_selected(&backdrop);
                        } else {
                            log::warn!("Unknown backdrop '{backdrop}'; keeping current sky");
                            world_rc.borrow_mut().unknown_backdrop = Some(backdrop);
                        }
                    }
                    ControlMessage::ScreenState { sharing, .. } => {
                        remote_sharing = sharing;
                        if !sharing {
                            remote_video_layer.set_ended();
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
                        remote_pointer = visible.then_some((screen_owner_peer_id, u, v));
                    }
                    ControlMessage::PeerInfo { display_name, .. } => {
                        remote_display_name = display_name;
                        desk_rc.borrow_mut().set_peers(
                            local_peer_id,
                            remote_peer_id,
                            &local_display_name,
                            &remote_display_name,
                        );
                    }
                    ControlMessage::ScreenLimits {
                        max_pixels,
                        max_fps,
                        ..
                    } => {
                        remote_limits = StreamLimits {
                            max_pixels,
                            max_fps,
                        };
                        if let Some(ref st) = steam_streamer {
                            st.update_limits(remote_limits);
                        }
                    }
                    ControlMessage::RoomTool {
                        tool: RoomToolKind::GameTable,
                        on,
                        ..
                    } => {
                        desk_rc.borrow_mut().enabled = on;
                        let mut st = wrist_menu.state().clone();
                        st.game_table = on;
                        wrist_menu.set_state(st);
                    }
                    ControlMessage::GameLibrary { games, .. } => {
                        desk_rc.borrow_mut().set_remote_library(games);
                    }
                    ControlMessage::GameArt { app_id, jpeg_b64 } => {
                        asset_loader.request_cover_art(app_id, jpeg_b64, true);
                    }
                    ControlMessage::Cartridge {
                        owner_peer_id,
                        app_id,
                        state,
                        hand,
                        launch,
                        ..
                    } => {
                        desk_rc.borrow_mut().apply_remote_cartridge(
                            owner_peer_id,
                            app_id,
                            state,
                            hand,
                            launch,
                        );
                    }
                    _ => {}
                },
                DaemonToXr::VideoAccessUnit { pts_us, data, .. } => {
                    remote_sharing = true;
                    remote_video_layer.push_access_unit(pts_us, data);
                }
                DaemonToXr::VideoEnded => {
                    remote_sharing = false;
                    remote_video_layer.set_ended();
                }
                DaemonToXr::ForceLocalKeyframe => {
                    if let Some(ref st) = steam_streamer {
                        st.force_keyframe();
                    }
                }
                DaemonToXr::WorldSync(sync) => {
                    world_rc.borrow_mut().apply_sync(sync, ipc_now_u64);
                }
                DaemonToXr::WorldDelta(delta) => {
                    world_rc.borrow_mut().apply_delta(*delta, ipc_now_ms);
                }
                DaemonToXr::WorldStateRaw { recv_ms, bytes } => {
                    world_rc.borrow_mut().apply_state_raw(recv_ms, &bytes);
                }
                DaemonToXr::WorldScriptMessage(msg) => {
                    let mut w = world_rc.borrow_mut();
                    let players_json = build_players_json(
                        local_peer_id,
                        remote_peer_id,
                        last_head_pos,
                        last_head_rot,
                        remote_head_world,
                        remote_rot_world,
                        w.peer_ready,
                    );
                    let mut bridge = XrRulesBridge {
                        world: &mut w,
                        caption: &mut caption_panel,
                        caption_dirty: &mut caption_dirty,
                        head_pos: last_head_pos,
                        head_fwd: last_head_fwd,
                        players_json,
                        now_ms: ipc_now_u64,
                        rules_changed: false,
                    };
                    rules_host.handle_message(&msg, &mut bridge);
                    flush_rules_outbound(&mut rules_host, &ipc_tx);
                }
                DaemonToXr::ProtocolNotice(notice) => {
                    world_rc.borrow_mut().set_protocol_notice(notice);
                }
                DaemonToXr::LocalVideoState { active, .. } => {
                    local_sharing = active;
                    moonlight_active = active;
                    if active {
                        if let Some(st) = steam_streamer.take() {
                            log::info!("Stopping Steam UI capture because Moonlight local video became active");
                            st.stop();
                        }
                    } else {
                        local_video_layer.set_ended();
                    }
                }
                DaemonToXr::LocalVideoAccessUnit { pts_us, data, .. } => {
                    local_sharing = true;
                    moonlight_active = true;
                    if let Some(st) = steam_streamer.take() {
                        log::info!("Stopping Steam UI capture because Moonlight local video arrived");
                        st.stop();
                    }
                    local_video_layer.push_access_unit(pts_us, data);
                }
                DaemonToXr::LocalVideoEnded => {
                    local_sharing = false;
                    moonlight_active = false;
                    local_video_layer.set_ended();
                }
                DaemonToXr::WorldAssetReady { hash, path, mime } => {
                    asset_loader.request_world_asset(hash, path, mime);
                }
                DaemonToXr::WorldAssetStatus { hash, state, problem } => {
                    if state == "failed" || state == "missing" {
                        log::warn!("World asset {hash} status={state} ({problem:?})");
                        world_rc.borrow_mut().on_asset_failed(&hash);
                    }
                }
                DaemonToXr::BridgeStatus { state, agents } => {
                    bridge_status = if agents > 0 {
                        format!("{state} ({agents})")
                    } else {
                        state
                    };
                }
                DaemonToXr::BridgeOpRequest {
                    conn_id,
                    id,
                    op_json,
                } => {
                    let Some((op_str, op_args)) = parse_bridge_request(&op_json) else {
                        send_bridge_err(
                            &ipc_tx,
                            conn_id,
                            id,
                            OpError::new("invalid", "malformed bridge op JSON"),
                        );
                        continue;
                    };
                    let Some(op) = BridgeOp::parse(&op_str) else {
                        send_bridge_err(&ipc_tx, conn_id, id, OpError::unknown_op(&op_str));
                        continue;
                    };
                    match op {
                        BridgeOp::Spawn => {
                            let spec = op_args.get("spec").unwrap_or(&Value::Null);
                            let res = world_rc.borrow_mut().local_spawn(
                                spec,
                                NoticeSource::Agent,
                                true,
                                ipc_now_u64,
                            );
                            match res {
                                Ok(entity) => {
                                    send_bridge_ok(&ipc_tx, conn_id, id, json!({ "entity": entity }))
                                }
                                Err(e) => send_bridge_err(&ipc_tx, conn_id, id, e.into()),
                            }
                        }
                        BridgeOp::Update => {
                            let eid = op_args.get("id").and_then(Value::as_str).unwrap_or("");
                            let patch = op_args.get("patch").unwrap_or(&Value::Null);
                            let res = world_rc.borrow_mut().local_update(
                                eid,
                                patch,
                                NoticeSource::Agent,
                                true,
                                ipc_now_u64,
                            );
                            match res {
                                Ok(entity) => {
                                    send_bridge_ok(&ipc_tx, conn_id, id, json!({ "entity": entity }))
                                }
                                Err(e) => send_bridge_err(&ipc_tx, conn_id, id, e.into()),
                            }
                        }
                        BridgeOp::Remove => {
                            let eid = op_args.get("id").and_then(Value::as_str).unwrap_or("");
                            if world_rc
                                .borrow_mut()
                                .local_remove(eid, NoticeSource::Agent, true)
                            {
                                send_bridge_ok(&ipc_tx, conn_id, id, json!({ "removed": eid }));
                            } else {
                                send_bridge_err(
                                    &ipc_tx,
                                    conn_id,
                                    id,
                                    OpError::new("not_found", format!("there is no entity {eid:?}")),
                                );
                            }
                        }
                        BridgeOp::Clear => {
                            let removed = world_rc
                                .borrow_mut()
                                .local_clear(NoticeSource::Agent, true);
                            send_bridge_ok(&ipc_tx, conn_id, id, json!({ "removed": removed }));
                        }
                        BridgeOp::Get => {
                            let w = world_rc.borrow();
                            let view = RoomView {
                                local_peer_id: w.local_peer_id(),
                                entities: w.store.entities().cloned().collect(),
                                physics: w.store.physics().clone(),
                                engines: available_engines(),
                                players: build_players_json(
                                    local_peer_id,
                                    remote_peer_id,
                                    last_head_pos,
                                    last_head_rot,
                                    remote_head_world,
                                    remote_rot_world,
                                    w.peer_ready,
                                ),
                            };
                            if let Ok(val) = serde_json::to_value(view) {
                                send_bridge_ok(&ipc_tx, conn_id, id, val);
                            }
                        }
                        BridgeOp::SetPhysics => {
                            let phys = op_args.get("physics").unwrap_or(&Value::Null);
                            let res = world_rc
                                .borrow_mut()
                                .local_set_physics(phys, NoticeSource::Agent, true);
                            match res {
                                Ok(physics) => send_bridge_ok(
                                    &ipc_tx,
                                    conn_id,
                                    id,
                                    json!({ "physics": physics }),
                                ),
                                Err(e) => send_bridge_err(&ipc_tx, conn_id, id, e.into()),
                            }
                        }
                        BridgeOp::Say => {
                            let text = op_args
                                .get("text")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .unwrap_or("");
                            if text.is_empty() {
                                send_bridge_err(
                                    &ipc_tx,
                                    conn_id,
                                    id,
                                    OpError::new("invalid", "text must be non-empty"),
                                );
                            } else {
                                let _ = caption_panel.show(
                                    text,
                                    last_head_pos,
                                    last_head_fwd,
                                    ipc_now_u64,
                                );
                                caption_dirty = true;
                                send_bridge_ok(&ipc_tx, conn_id, id, json!({}));
                            }
                        }
                        BridgeOp::PlaySound => {
                            let eid = op_args.get("id").and_then(Value::as_str).unwrap_or("");
                            let has_sound = world_rc
                                .borrow()
                                .store
                                .get(eid)
                                .is_some_and(|e| e.sound.is_some());
                            if !has_sound {
                                send_bridge_err(
                                    &ipc_tx,
                                    conn_id,
                                    id,
                                    OpError::new("not_found", format!("no sound entity {eid:?}")),
                                );
                            } else {
                                let ev = WorldEvent {
                                    name: "play".to_string(),
                                    id: Some(eid.to_string()),
                                    other: None,
                                    peer_id: Some(local_peer_id),
                                    data: None,
                                };
                                world_rc.borrow_mut().local_emit(ev, true, true, ipc_now_u64);
                                send_bridge_ok(&ipc_tx, conn_id, id, json!({}));
                            }
                        }
                        BridgeOp::Screenshot => {
                            let view = match op_args.get("view").and_then(Value::as_str) {
                                Some("overview") => CaptureView::Overview,
                                Some("top") => CaptureView::Top,
                                _ => CaptureView::Player,
                            };
                            let width = op_args
                                .get("width")
                                .and_then(Value::as_u64)
                                .map(|n| n as u32)
                                .unwrap_or(vr_lobby_rules::CAPTURE_DEFAULT_WIDTH);
                            if pending_screenshots.len() >= 2 {
                                send_bridge_err(
                                    &ipc_tx,
                                    conn_id,
                                    id,
                                    OpError::new("busy", "a screenshot is already queued"),
                                );
                            } else {
                                pending_screenshots.push_back(PendingScreenshotRequest {
                                    conn_id,
                                    id,
                                    view,
                                    width,
                                });
                            }
                        }
                        BridgeOp::RulesLoad => {
                            let load_args: RulesLoadArgs = match serde_json::from_value(op_args) {
                                Ok(a) => a,
                                Err(e) => {
                                    send_bridge_err(
                                        &ipc_tx,
                                        conn_id,
                                        id,
                                        OpError::new("invalid", e.to_string()),
                                    );
                                    continue;
                                }
                            };
                            let mut w = world_rc.borrow_mut();
                            let players_json = build_players_json(
                                local_peer_id,
                                remote_peer_id,
                                last_head_pos,
                                last_head_rot,
                                remote_head_world,
                                remote_rot_world,
                                w.peer_ready,
                            );
                            let mut bridge = XrRulesBridge {
                                world: &mut w,
                                caption: &mut caption_panel,
                                caption_dirty: &mut caption_dirty,
                                head_pos: last_head_pos,
                                head_fwd: last_head_fwd,
                                players_json,
                                now_ms: ipc_now_u64,
                                rules_changed: false,
                            };
                            match rules_host.load(&load_args, &mut bridge) {
                                Ok(LoadOutcome::Ready(info)) => {
                                    if let Ok(val) = serde_json::to_value(info) {
                                        send_bridge_ok(&ipc_tx, conn_id, id, val);
                                    }
                                }
                                Ok(LoadOutcome::Pending { name, rx }) => {
                                    pending_rule_loads.push((conn_id, id, name, rx));
                                }
                                Err(e) => send_bridge_err(&ipc_tx, conn_id, id, e.into()),
                            }
                            flush_rules_outbound(&mut rules_host, &ipc_tx);
                        }
                        BridgeOp::RulesUnload => {
                            let name = op_args.get("name").and_then(Value::as_str).unwrap_or("");
                            let mut w = world_rc.borrow_mut();
                            let players_json = build_players_json(
                                local_peer_id,
                                remote_peer_id,
                                last_head_pos,
                                last_head_rot,
                                remote_head_world,
                                remote_rot_world,
                                w.peer_ready,
                            );
                            let mut bridge = XrRulesBridge {
                                world: &mut w,
                                caption: &mut caption_panel,
                                caption_dirty: &mut caption_dirty,
                                head_pos: last_head_pos,
                                head_fwd: last_head_fwd,
                                players_json,
                                now_ms: ipc_now_u64,
                                rules_changed: false,
                            };
                            if rules_host.unload(name, &mut bridge) {
                                send_bridge_ok(&ipc_tx, conn_id, id, json!({ "unloaded": name }));
                            } else {
                                send_bridge_err(
                                    &ipc_tx,
                                    conn_id,
                                    id,
                                    OpError::new(
                                        "not_found",
                                        format!("there is no rule set {name:?}"),
                                    ),
                                );
                            }
                            flush_rules_outbound(&mut rules_host, &ipc_tx);
                        }
                        BridgeOp::RulesList => {
                            let sets = rules_host.list();
                            let friend = rules_host.friend_sets().to_vec();
                            send_bridge_ok(
                                &ipc_tx,
                                conn_id,
                                id,
                                json!({ "sets": sets, "friend": friend }),
                            );
                        }
                        BridgeOp::AssetPut | BridgeOp::AssetList => {
                            send_bridge_err(
                                &ipc_tx,
                                conn_id,
                                id,
                                OpError::new("unsupported", "handled by daemon"),
                            );
                        }
                    }
                }
                DaemonToXr::BridgeTranscript { text, error } => {
                    if let Some(t) = text {
                        let clipped: String = t.chars().take(60).collect();
                        talk_status_text = Some((format!("Heard: {clipped}"), false));
                    } else if let Some(err) = error {
                        talk_status_text = Some((err, false));
                    }
                }
                DaemonToXr::LocalGameShelf {
                    games,
                    candidates,
                    problem,
                    ..
                } => {
                    let count = games.len();
                    desk_rc.borrow_mut().set_local_shelf(games, candidates, problem.clone());
                    let mut st = wrist_menu.state().clone();
                    st.games_status = problem.unwrap_or_else(|| format!("{count} games loaded"));
                    wrist_menu.set_state(st);
                }
                DaemonToXr::LocalGameArt { app_id, jpeg_b64 } => {
                    asset_loader.request_cover_art(app_id, jpeg_b64, false);
                }
                DaemonToXr::ShutdownForGameLaunch { app_id } => {
                    log::info!("Daemon requested graceful shutdown to launch app_id={app_id}");
                    exit_requested = true;
                }
            }
        }
        world_rc.borrow_mut().end_sound_batch();

        if exit_requested {
            break;
        }

        // Drain local Steam UI capture/encode events (non-blocking).
        if let Some(ref st) = steam_streamer {
            while let Some(ev) = st.try_recv_event() {
                match ev {
                    SteamUiEvent::Started {
                        width,
                        height,
                        label,
                    } => {
                        local_sharing = true;
                        let _ = ipc_tx.try_send(XrToDaemon::SetScreenShare {
                            sharing: true,
                            width,
                            height,
                            label: Some(label),
                        });
                    }
                    SteamUiEvent::AccessUnit(au) => {
                        local_share_aus_sent += 1;
                        let _ = ipc_tx.try_send(XrToDaemon::LocalVideoAccessUnit {
                            pts_us: au.pts_us,
                            keyframe: au.keyframe,
                            data: au.data,
                        });
                    }
                    SteamUiEvent::Status(s) => log::info!("{s}"),
                    SteamUiEvent::Error(e) => log::warn!("{e}"),
                    SteamUiEvent::Stopped => {
                        local_sharing = false;
                    }
                }
            }
        }

        let frame_state = xr_ctx.frame_wait.wait()?;
        xr_ctx.frame_stream.begin()?;
        let now = Instant::now();
        let cpu_start = now;
        let dt_sec = (now - last_frame).as_secs_f32().clamp(0.001, 0.1);
        last_frame = now;
        let elapsed_sec = (now - start).as_secs_f32();
        let now_ms = (now - start).as_secs_f64() * 1000.0;
        let now_u64 = now_ms as u64;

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
            wrist_menu.set_selected(next);
            let _ = ipc_tx.try_send(XrToDaemon::Control(ControlMessage::BackdropChange {
                backdrop: next.to_string(),
            }));
        }
        if inputs.toggle_share_edge {
            if let Some(st) = steam_streamer.take() {
                st.stop();
                local_sharing = false;
                let _ = ipc_tx.try_send(XrToDaemon::SetScreenShare {
                    sharing: false,
                    width: 0,
                    height: 0,
                    label: None,
                });
                log::info!("Stopped local Steam UI sharing");
            } else {
                steam_streamer = Some(SteamUiStreamerHandle::start(SteamUiStreamerConfig {
                    display: args.share_display.clone(),
                    target_overlay: args.share_target.clone(),
                    initial_limits: remote_limits,
                }));
                log::info!("Started local Steam UI sharing");
            }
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
        let head_world_pos = world_rig_pos + world_rig_rot * Vec3::from_array(inputs.head_pos);
        let head_world_rot = (world_rig_rot
            * Quat::from_xyzw(
                inputs.head_quat[0],
                inputs.head_quat[1],
                inputs.head_quat[2],
                inputs.head_quat[3],
            ))
        .normalize();
        let head_world_fwd = head_world_rot * Vec3::NEG_Z;
        prev_head_pose = Some((head_world_pos, head_world_rot, head_world_fwd));

        let local_screen = get_seat_screen_transform(layout, local_peer_id as usize);
        let remote_screen = get_seat_screen_transform(layout, remote_peer_id as usize);

        // Push-to-talk (X / A on controllers; ignored in hand-only mode).
        let lt_edge = talk_l.update(inputs.left_talk_pressed);
        let rt_edge = talk_r.update(inputs.right_talk_pressed);
        let now_talking = agent_enabled && (talk_l.is_pressed() || talk_r.is_pressed());
        if talk_active && !agent_enabled {
            talk_active = false;
            let _ = ipc_tx.try_send(XrToDaemon::AgentTalk {
                active: false,
                pointing_at: last_pointing_at.clone(),
                head_pos: head_world_pos.to_array(),
                head_rot: head_world_rot.to_array(),
            });
            talk_status_text = None;
        } else if (lt_edge.is_some() || rt_edge.is_some()) && now_talking != talk_active {
            talk_active = now_talking;
            let _ = ipc_tx.try_send(XrToDaemon::AgentTalk {
                active: talk_active,
                pointing_at: last_pointing_at.clone(),
                head_pos: head_world_pos.to_array(),
                head_rot: head_world_rot.to_array(),
            });
            talk_status_text = if talk_active {
                Some(("Listening…".to_string(), !mic_muted))
            } else {
                Some(("Sent to agent…".to_string(), false))
            };
        }

        // Dual-video probe helper (unchanged).
        if let Some(ref aus) = probe_aus {
            if now >= probe_next_at {
                let au = &aus[probe_idx % aus.len()];
                let pts_us = probe_idx as u64 * 33_333;
                local_video_layer.push_access_unit(pts_us, au.clone());
                remote_video_layer.push_access_unit(pts_us, au.clone());
                probe_idx += 1;
                probe_next_at = (probe_next_at + Duration::from_micros(33_333)).max(now);
            }
        }

        // Update remote avatar bust from jitter buffer.
        if let Some(sampled) = remote_jitter.sample(now_ms) {
            let (wpos, wrot) =
                spatial.to_world_pose(remote_peer_id as usize, sampled.pos_meters, sampled.rot_quat);
            remote_head_world = Vec3::from_array(wpos);
            remote_rot_world = Quat::from_xyzw(wrot[0], wrot[1], wrot[2], wrot[3]).normalize();
            remote_speaking = sampled.face.speaking && !remote_muted;
            let r_seat = get_seat_anchor(layout, remote_peer_id as usize);
            let r_rot = Quat::from_rotation_y(r_seat.yaw_rad);
            let r_pos = Vec3::from_array(r_seat.position);
            let to_r_world = |h: &HandPose| HandPose {
                wrist_pos: (r_pos + r_rot * Vec3::from_array(h.wrist_pos)).to_array(),
                wrist_quat: (r_rot
                    * Quat::from_xyzw(
                        h.wrist_quat[0],
                        h.wrist_quat[1],
                        h.wrist_quat[2],
                        h.wrist_quat[3],
                    ))
                .normalize()
                .to_array(),
                joints: h.joints,
            };
            let rh_l = sampled.hands.left.as_ref().map(to_r_world);
            let rh_r = sampled.hands.right.as_ref().map(to_r_world);
            {
                let mut d = desk_rc.borrow_mut();
                d.desk.set_heads(head_world_pos, remote_head_world);
                d.desk.set_remote_hand(
                    vr_lobby_games::Hand::Left,
                    rh_l.as_ref().map(|h| Vec3::from_array(h.wrist_pos)),
                    rh_l.as_ref()
                        .map(|h| Quat::from_xyzw(h.wrist_quat[0], h.wrist_quat[1], h.wrist_quat[2], h.wrist_quat[3])),
                );
                d.desk.set_remote_hand(
                    vr_lobby_games::Hand::Right,
                    rh_r.as_ref().map(|h| Vec3::from_array(h.wrist_pos)),
                    rh_r.as_ref()
                        .map(|h| Quat::from_xyzw(h.wrist_quat[0], h.wrist_quat[1], h.wrist_quat[2], h.wrist_quat[3])),
                );
            }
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
                        left: rh_l,
                        right: rh_r,
                    },
                },
                dt_sec,
            );
        }

        // Transform local hands into world space for WristMenu, GameDesk, and WorldInteract.
        let world_left_hand = inputs
            .left_hand
            .as_ref()
            .map(|h| to_world_hand(world_rig_rot, world_rig_pos, vr_lobby_avatar::IDENTITY_RIG, h));
        let world_right_hand = inputs
            .right_hand
            .as_ref()
            .map(|h| to_world_hand(world_rig_rot, world_rig_pos, vr_lobby_avatar::IDENTITY_RIG, h));

        scene_combined.set_local_hand(
            Handedness::Left,
            world_left_hand.as_ref().map(|h| Vec3::from_array(h.wrist_pos)),
            world_left_hand
                .as_ref()
                .map(|h| Quat::from_xyzw(h.wrist_quat[0], h.wrist_quat[1], h.wrist_quat[2], h.wrist_quat[3])),
        );
        scene_combined.set_local_hand(
            Handedness::Right,
            world_right_hand.as_ref().map(|h| Vec3::from_array(h.wrist_pos)),
            world_right_hand
                .as_ref()
                .map(|h| Quat::from_xyzw(h.wrist_quat[0], h.wrist_quat[1], h.wrist_quat[2], h.wrist_quat[3])),
        );

        let busy_l = scene_combined.is_holding(PointerSourceId::Left);
        let busy_r = scene_combined.is_holding(PointerSourceId::Right);
        wrist_menu.update(
            dt_sec,
            world_left_hand.as_ref(),
            world_right_hand.as_ref(),
            head_world_pos,
            busy_l,
            busy_r,
        );

        // Input arbitration: WristMenu/LobbyDrawer > nearest of {GameDesk, WorldInteract} > VirtualScreen.
        let aim_l = inputs.left_aim.map(|(p, q)| {
            let origin = world_rig_pos + world_rig_rot * Vec3::from_array(p);
            let rot = world_rig_rot * Quat::from_xyzw(q[0], q[1], q[2], q[3]);
            (origin, (rot * Vec3::NEG_Z).normalize())
        });
        let aim_r = inputs.right_aim.map(|(p, q)| {
            let origin = world_rig_pos + world_rig_rot * Vec3::from_array(p);
            let rot = world_rig_rot * Quat::from_xyzw(q[0], q[1], q[2], q[3]);
            (origin, (rot * Vec3::NEG_Z).normalize())
        });

        let trig_l_edge = trig_l.update_edge(inputs.left_trigger);
        let trig_r_edge = trig_r.update_edge(inputs.right_trigger);
        let sqz_l_edge = sqz_l.update_edge(inputs.left_squeeze);
        let sqz_r_edge = sqz_r.update_edge(inputs.right_squeeze);
        let pinch_l_edge = pinch_l.update_edge(world_left_hand.as_ref());
        let pinch_r_edge = pinch_r.update_edge(world_right_hand.as_ref());

        let mut laser_segments = Vec::<(Vec3, Vec3, u32)>::new();
        let mut local_screen_hit: Option<(u8, f32, f32, Vec3)> = None;
        let mut local_dot_pos: Option<Vec3> = None;

        let mut ui_action_menu: Option<MenuTarget> = None;
        let mut ui_action_drawer: Option<LobbyDrawerAction> = None;

        for (side, src, aim, is_hand_only, t_edge, s_edge, p_edge) in [
            (
                Handedness::Left,
                PointerSourceId::Left,
                aim_l,
                inputs.left_is_hand_only,
                trig_l_edge,
                sqz_l_edge,
                pinch_l_edge,
            ),
            (
                Handedness::Right,
                PointerSourceId::Right,
                aim_r,
                inputs.right_is_hand_only,
                trig_r_edge,
                sqz_r_edge,
                pinch_r_edge,
            ),
        ] {
            let holding = scene_combined.is_holding(src);
            let mut hit_menu = false;
            let mut hit_drawer = false;
            let mut ray_dist = 1.6f32;
            let mut ray_color = 0x7dd3fc;

            if let Some((origin, dir)) = aim {
                if !holding {
                    let md = wrist_menu.aim(side, origin, dir);
                    let dd = lobby_drawer.aim(origin, dir);
                    match (md, dd) {
                        (Some(m), Some(d)) if m <= d => {
                            lobby_drawer.clear_aim();
                            scene_combined.clear_aim(src);
                            hit_menu = true;
                            ray_dist = m;
                            ray_color = 0x38bdf8;
                        }
                        (_, Some(d)) => {
                            wrist_menu.clear_aim(side);
                            scene_combined.clear_aim(src);
                            hit_drawer = true;
                            ray_dist = d;
                            ray_color = 0x38bdf8;
                        }
                        (Some(m), None) => {
                            lobby_drawer.clear_aim();
                            scene_combined.clear_aim(src);
                            hit_menu = true;
                            ray_dist = m;
                            ray_color = 0x38bdf8;
                        }
                        (None, None) => {
                            if let Some(d) = scene_combined.aim(src, origin, dir) {
                                ray_dist = d;
                                ray_color = 0x34d399;
                            } else if local_screen_hit.is_none() {
                                let mut best: Option<(u8, f32, f32, f32)> = None;
                                for (owner, scr) in [
                                    (remote_peer_id, &remote_screen),
                                    (local_peer_id, &local_screen),
                                ] {
                                    if let Some((u, v, dist)) = intersect_screen(scr, origin, dir) {
                                        if best.is_none_or(|b| dist < b.3) {
                                            best = Some((owner, u, v, dist));
                                        }
                                    }
                                }
                                if let Some((owner, u, v, dist)) = best {
                                    ray_dist = dist;
                                    let pt = origin + dir * dist;
                                    local_screen_hit = Some((owner, u, v, pt));
                                    local_dot_pos = Some(pt);
                                }
                            }
                        }
                    }
                } else {
                    let _ = scene_combined.aim(src, origin, dir);
                }

                let end = origin + dir * ray_dist;
                if hit_menu || hit_drawer {
                    local_dot_pos = Some(end);
                }
                laser_segments.push((origin, end, ray_color));
            } else {
                wrist_menu.clear_aim(side);
                lobby_drawer.clear_aim();
                scene_combined.clear_aim(src);
            }

            let press_edge = if is_hand_only {
                p_edge == Some(true)
            } else {
                t_edge == Some(true) || p_edge == Some(true)
            };
            let release_edge = if is_hand_only {
                p_edge == Some(false)
            } else {
                t_edge == Some(false) || p_edge == Some(false)
            };
            if press_edge {
                if hit_menu {
                    ui_action_menu = wrist_menu.press();
                } else if hit_drawer {
                    ui_action_drawer = lobby_drawer.press();
                } else {
                    let _ = scene_combined.press(src);
                }
            }
            if release_edge {
                scene_combined.release(src);
            }
            if s_edge == Some(true) && !hit_menu && !hit_drawer {
                let _ = scene_combined.press(src);
            }
            if s_edge == Some(false) {
                scene_combined.release(src);
            }
        }

        // Handle Wrist Menu press actions.
        if let Some(target) = ui_action_menu {
            match target {
                MenuTarget::GameTable => {
                    let on = !desk_rc.borrow().enabled;
                    desk_rc.borrow_mut().enabled = on;
                    let mut st = wrist_menu.state().clone();
                    st.game_table = on;
                    wrist_menu.set_state(st);
                    let _ = ipc_tx.try_send(XrToDaemon::Control(ControlMessage::RoomTool {
                        peer_id: local_peer_id,
                        tool: RoomToolKind::GameTable,
                        on,
                    }));
                }
                MenuTarget::LoadGames => {
                    let _ = ipc_tx.try_send(XrToDaemon::GameShelfAction(
                        GameShelfIpcAction::ScanAndPublish,
                    ));
                    let mut st = wrist_menu.state().clone();
                    st.games_status = "Scanning Steam library…".to_string();
                    wrist_menu.set_state(st);
                }
                MenuTarget::UpdateHelper => {
                    let mut st = wrist_menu.state().clone();
                    st.helper_status = "Managed by daemon".to_string();
                    wrist_menu.set_state(st);
                }
                MenuTarget::TalkToAgent => {
                    agent_enabled = !agent_enabled;
                    let mut st = wrist_menu.state().clone();
                    st.talk_status = if agent_enabled {
                        "Hold X/A to talk".into()
                    } else {
                        "Paused".into()
                    };
                    wrist_menu.set_state(st);
                }
                MenuTarget::LobbyDrawer => {
                    if lobby_drawer.visible() {
                        lobby_drawer.close();
                    } else {
                        lobby_drawer.open_in_front_of(head_world_pos, head_world_fwd);
                    }
                }
                MenuTarget::Background(id) => {
                    if renderer.set_backdrop(&id).unwrap_or(false) {
                        wrist_menu.set_selected(&id);
                        world_rc.borrow_mut().unknown_backdrop = None;
                        let _ = ipc_tx.try_send(XrToDaemon::Control(
                            ControlMessage::BackdropChange { backdrop: id },
                        ));
                    }
                }
            }
        }

        // Handle Lobby Drawer press actions.
        if let Some(action) = ui_action_drawer {
            match action {
                LobbyDrawerAction::SetLayout { layout: l } => {
                    layout = l;
                    spatial.layout = l;
                    let _ = ipc_tx.try_send(XrToDaemon::Control(ControlMessage::LayoutChange {
                        layout: l,
                    }));
                }
                LobbyDrawerAction::ToggleMute => {
                    mic_muted = !mic_muted;
                    let _ = ipc_tx.try_send(XrToDaemon::SetUserMute(mic_muted));
                }
                LobbyDrawerAction::ToggleShareSteamUi => {
                    if let Some(st) = steam_streamer.take() {
                        st.stop();
                        local_sharing = false;
                        let _ = ipc_tx.try_send(XrToDaemon::SetScreenShare {
                            sharing: false,
                            width: 0,
                            height: 0,
                            label: None,
                        });
                    } else {
                        steam_streamer = Some(SteamUiStreamerHandle::start(SteamUiStreamerConfig {
                            display: args.share_display.clone(),
                            target_overlay: args.share_target.clone(),
                            initial_limits: remote_limits,
                        }));
                    }
                }
                LobbyDrawerAction::ToggleMoonlight => {
                    if moonlight_active {
                        let _ = ipc_tx.try_send(XrToDaemon::GameShelfAction(
                            GameShelfIpcAction::StopMoonlight,
                        ));
                    }
                }
                LobbyDrawerAction::ToggleCylinderScreen => {
                    cylinder_screen = !cylinder_screen;
                }
                LobbyDrawerAction::ToggleGameTable => {
                    let on = !desk_rc.borrow().enabled;
                    desk_rc.borrow_mut().enabled = on;
                    let mut st = wrist_menu.state().clone();
                    st.game_table = on;
                    wrist_menu.set_state(st);
                    let _ = ipc_tx.try_send(XrToDaemon::Control(ControlMessage::RoomTool {
                        peer_id: local_peer_id,
                        tool: RoomToolKind::GameTable,
                        on,
                    }));
                }
                LobbyDrawerAction::ToggleGameApproval { app_id, approved } => {
                    let _ = ipc_tx.try_send(XrToDaemon::GameShelfAction(
                        GameShelfIpcAction::SetChoice { app_id, approved },
                    ));
                }
                LobbyDrawerAction::ResetInviteLink => {
                    let _ = ipc_tx
                        .try_send(XrToDaemon::GameShelfAction(GameShelfIpcAction::ResetLink));
                }
                LobbyDrawerAction::ToggleAgent => {
                    agent_enabled = !agent_enabled;
                    let _ = ipc_tx.try_send(XrToDaemon::BridgeConfig {
                        enabled: agent_enabled,
                        url: None,
                        token: None,
                        allow_tailnet: false,
                    });
                }
                LobbyDrawerAction::StopRuleSet { owner, name } => {
                    let mut w = world_rc.borrow_mut();
                    let players_json = build_players_json(
                        local_peer_id,
                        remote_peer_id,
                        head_world_pos,
                        head_world_rot,
                        remote_head_world,
                        remote_rot_world,
                        w.peer_ready,
                    );
                    let mut bridge = XrRulesBridge {
                        world: &mut w,
                        caption: &mut caption_panel,
                        caption_dirty: &mut caption_dirty,
                        head_pos: head_world_pos,
                        head_fwd: head_world_fwd,
                        players_json,
                        now_ms: now_u64,
                        rules_changed: false,
                    };
                    match owner {
                        RuleSetOwner::Local => rules_host.stop(&name, &mut bridge),
                        RuleSetOwner::Friend => {
                            rules_host.stop_copy(&name, &mut bridge);
                        }
                    }
                    flush_rules_outbound(&mut rules_host, &ipc_tx);
                }
                LobbyDrawerAction::ClearWorld => {
                    world_rc
                        .borrow_mut()
                        .local_clear(NoticeSource::Local, true);
                }
                LobbyDrawerAction::Close
                | LobbyDrawerAction::SelectTab { .. }
                | LobbyDrawerAction::CopyInviteLink
                | LobbyDrawerAction::GamesPrevPage
                | LobbyDrawerAction::GamesNextPage
                | LobbyDrawerAction::RulesPrevPage
                | LobbyDrawerAction::RulesNextPage => {}
            }
        }

        // Flush GameDesk cartridge events -> ConsoleFlow + peer Cartridge messages.
        let desk_evs: Vec<DeskEvent> = std::mem::take(&mut *desk_events_rc.borrow_mut());
        for ev in desk_evs {
            let msg = desk_rc.borrow_mut().apply_desk_event_to_flow(&ev, true);
            let _ = ipc_tx.try_send(XrToDaemon::Control(msg));
        }

        // Step GameDesk + ConsoleFlow launch countdown.
        if let Some(launch_app_id) = desk_rc.borrow_mut().step(
            dt_sec,
            now_u64,
            &remote_display_name,
            connection_state == "connected",
        ) {
            log::info!("ConsoleFlow launching app_id={launch_app_id}");
            let _ = ipc_tx.try_send(XrToDaemon::GameShelfAction(GameShelfIpcAction::LaunchApp {
                app_id: launch_app_id,
            }));
        }

        // Track what the player is pointing at for push-to-talk context.
        {
            let w = world_rc.borrow();
            last_pointing_at = w
                .interact
                .focus(InteractSource::Right, &w.runtime)
                .or_else(|| w.interact.focus(InteractSource::Left, &w.runtime));
        }

        // Step Agent World physics/interact/sounds, feed ONLY external changes to RulesHost, then step rules.
        let ext_changes = {
            let mut w = world_rc.borrow_mut();
            w.step(dt_sec as f64, now_ms);
            w.drain_external_changes()
        };
        {
            let mut w = world_rc.borrow_mut();
            let players_json = build_players_json(
                local_peer_id,
                remote_peer_id,
                head_world_pos,
                head_world_rot,
                remote_head_world,
                remote_rot_world,
                w.peer_ready,
            );
            let mut bridge = XrRulesBridge {
                world: &mut w,
                caption: &mut caption_panel,
                caption_dirty: &mut caption_dirty,
                head_pos: head_world_pos,
                head_fwd: head_world_fwd,
                players_json,
                now_ms: now_u64,
                rules_changed: false,
            };
            for ch in ext_changes {
                rules_host.on_world_change(ch, &mut bridge);
            }
            rules_host.update(now_ms, &mut bridge);
            flush_rules_outbound(&mut rules_host, &ipc_tx);
            if last_rules_watch.elapsed() >= Duration::from_millis(WATCH_INTERVAL_MS) {
                last_rules_watch = now;
                rules_host.watch(now_ms, &mut bridge);
                flush_rules_outbound(&mut rules_host, &ipc_tx);
            }
        }

        // Resolve any pending async script rules_load replies.
        let mut still_pending_loads = Vec::new();
        for (conn_id, req_id, name, mut rx) in pending_rule_loads.drain(..) {
            match rx.try_recv() {
                Ok(Ok(info)) => {
                    if let Ok(val) = serde_json::to_value(info) {
                        send_bridge_ok(&ipc_tx, conn_id, req_id, val);
                    }
                }
                Ok(Err(e)) => send_bridge_err(&ipc_tx, conn_id, req_id, e.into()),
                Err(oneshot::error::TryRecvError::Closed) => send_bridge_err(
                    &ipc_tx,
                    conn_id,
                    req_id,
                    OpError::new("invalid", format!("rule set {name:?} closed before starting")),
                ),
                Err(oneshot::error::TryRecvError::Empty) => {
                    still_pending_loads.push((conn_id, req_id, name, rx));
                }
            }
        }
        pending_rule_loads = still_pending_loads;

        // Drain outbound world ops, body states, wanted assets, sound cmds, and bridge notices.
        {
            let mut w = world_rc.borrow_mut();
            for op in w.drain_outbound_ops() {
                let _ = ipc_tx.try_send(XrToDaemon::WorldOp(Box::new(op)));
            }
            for raw in w.drain_outbound_states() {
                let _ = ipc_tx.try_send(XrToDaemon::WorldStateRaw(raw));
            }
            let wanted = w.drain_wanted_assets();
            if !wanted.is_empty() {
                let _ = ipc_tx.try_send(XrToDaemon::WorldAssetsWanted(wanted));
            }
            let snd = w.drain_outbound_sounds();
            if !snd.is_empty() {
                let _ = ipc_tx.try_send(XrToDaemon::WorldSoundCommands(snd));
            }
            for notice in w.drain_bridge_notices() {
                if let Ok(json) = serde_json::to_string(&notice) {
                    let _ = ipc_tx.try_send(XrToDaemon::BridgeWorldNotice(json));
                }
            }
        }

        // Update caption fade & talk indicator.
        caption_panel.update(now_u64);
        let talk_pair = talk_status_text.as_ref().map(|(s, live)| (s.as_str(), *live));
        let talk_surf = talk_indicator
            .update(
                talk_pair.map(|(s, _)| s),
                talk_pair.is_some_and(|(_, live)| live),
                dt_sec,
                head_world_pos,
                head_world_fwd,
            )
            .ok()
            .flatten();

        // Update LobbyDrawer snapshot when visible.
        if lobby_drawer.visible() {
            let mut rule_sets: Vec<DrawerRuleSetItem> = rules_host
                .list()
                .into_iter()
                .map(|r| DrawerRuleSetItem {
                    name: r.name,
                    kind: format!("{:?}", r.kind),
                    owner: RuleSetOwner::Local,
                    status: format!("{:?}", r.state),
                })
                .collect();
            let mut seen_friend = HashSet::new();
            for r in rules_host.copies() {
                seen_friend.insert(r.name.clone());
                rule_sets.push(DrawerRuleSetItem {
                    name: r.name,
                    kind: format!("{:?}", r.kind),
                    owner: RuleSetOwner::Friend,
                    status: format!("{:?}", r.state),
                });
            }
            for name in rules_host.friend_sets() {
                if seen_friend.insert(name.clone()) {
                    rule_sets.push(DrawerRuleSetItem {
                        name: name.clone(),
                        kind: "RuleSet".into(),
                        owner: RuleSetOwner::Friend,
                        status: "Running".into(),
                    });
                }
            }
            let games: Vec<DrawerGameItem> = desk_rc
                .borrow()
                .candidates
                .iter()
                .map(|(g, approved)| DrawerGameItem {
                    app_id: g.app_id,
                    name: g.name.clone(),
                    approved: approved.unwrap_or(false),
                })
                .collect();
            let game_table_enabled = desk_rc.borrow().enabled;
            let _ = DrawerTab::Session;
            lobby_drawer.set_snapshot(LobbyDrawerSnapshot {
                connection_status: connection_state.clone(),
                role: role.clone(),
                display_name: local_display_name.clone(),
                remote_display_name: remote_display_name.clone(),
                invite_link: invite_addr.clone(),
                layout,
                mic_muted,
                handoff_active: handoff_reason.is_some(),
                handoff_reason: handoff_reason.clone(),
                share_steam_ui: steam_streamer.is_some(),
                moonlight_active,
                cylinder_screen,
                game_table_enabled,
                games,
                agent_enabled,
                bridge_status: bridge_status.clone(),
                screenshot_count,
                rule_sets,
            });
        }

        // Check dirty GPU texture uploads; wait on frame fences ONLY when an upload/GC is actually needed.
        let live_hashes = world_rc.borrow().live_asset_hashes();
        let need_gc = gpu_assets.has_unused_world_assets(&live_hashes);
        let wrist_surf = if wrist_menu.is_open() {
            wrist_menu.render_if_dirty().ok().flatten()
        } else {
            None
        };
        let drawer_surf = if lobby_drawer.visible() {
            lobby_drawer.render_if_dirty().ok().flatten()
        } else {
            None
        };
        let np_key = NameplateKey::new(&remote_display_name, remote_muted, remote_speaking);
        let np_hash = np_key.hash();
        let need_np = nameplate_tex.desc_set().is_none() || nameplate_tex.last_hash() != Some(np_hash);
        let need_cap = caption_dirty && caption_panel.surface().is_some();
        let need_talk = talk_surf.is_some();
        let need_desk_gpu = desk_rc.borrow().needs_gpu_sync(&gpu_assets);
        let need_labels = world_rc.borrow().needs_label_gpu_sync();

        if !pending_assets.is_empty()
            || need_gc
            || wrist_surf.is_some()
            || drawer_surf.is_some()
            || need_np
            || need_cap
            || need_talk
            || need_desk_gpu
            || need_labels
        {
            renderer.wait_all_in_flight()?;
            for loaded in pending_assets.drain(..) {
                match loaded {
                    LoadedAsset::Model { hash, model } => {
                        if let Err(e) = gpu_assets.install_world_model(hash.clone(), &model) {
                            log::warn!("GPU model install failed ({hash}): {e:#}");
                            world_rc.borrow_mut().on_asset_failed(&hash);
                        } else {
                            world_rc.borrow_mut().ready_assets.insert(
                                hash,
                                (String::new(), vr_lobby_proto::world::WorldAssetMime::GltfBinary),
                            );
                        }
                    }
                    LoadedAsset::Image { hash, image } => {
                        if let Err(e) = gpu_assets.install_world_image(hash.clone(), &image) {
                            log::warn!("GPU image install failed ({hash}): {e:#}");
                            world_rc.borrow_mut().on_asset_failed(&hash);
                        } else {
                            world_rc.borrow_mut().ready_assets.insert(
                                hash,
                                (String::new(), vr_lobby_proto::world::WorldAssetMime::ImagePng),
                            );
                        }
                    }
                    LoadedAsset::CoverArt {
                        app_id,
                        is_remote,
                        image,
                    } => {
                        let _ = gpu_assets.install_cover_art(app_id, is_remote, &image);
                    }
                    LoadedAsset::Sound { .. } | LoadedAsset::Failed { .. } => {}
                }
            }
            if need_gc {
                gpu_assets.gc_world_assets(&live_hashes);
            }
            if let Some(s) = wrist_surf {
                wrist_tex.upload(&gpu_assets, s.width, s.height, &s.rgba8)?;
            }
            if let Some(s) = drawer_surf {
                drawer_tex.upload(&gpu_assets, s.width, s.height, &s.rgba8)?;
            }
            if need_np {
                let rgba = render_nameplate(&np_key.label, np_key.muted, np_key.speaking)?;
                nameplate_tex.upload(&gpu_assets, NAMEPLATE_W, NAMEPLATE_H, &rgba)?;
                nameplate_tex.set_last_hash(np_hash);
            }
            if need_cap {
                if let Some(s) = caption_panel.surface() {
                    caption_tex.upload(&gpu_assets, s.width, s.height, &s.rgba8)?;
                }
                caption_dirty = false;
            }
            if let Some(s) = talk_surf {
                talk_tex.upload(&gpu_assets, s.width, s.height, &s.rgba8)?;
            }
            if need_desk_gpu {
                desk_rc.borrow_mut().sync_gpu_textures(&gpu_assets)?;
            }
            if need_labels {
                world_rc.borrow_mut().sync_label_textures(&gpu_assets)?;
            }
        }

        // Build scene draw lists (HMD projection layer).
        primitives.clear();
        pbr_draws.clear();
        textured_quads.clear();

        primitives.extend_from_slice(remote_avatar.primitives());
        for hand in [&world_left_hand, &world_right_hand].into_iter().flatten() {
            push_hand_primitives(&mut primitives, hand, 0x7dd3fc);
        }

        // Glowing torus wrist bands.
        for side in [Handedness::Left, Handedness::Right] {
            if let Some(band) = wrist_menu.band_pose(side) {
                let color = if wrist_menu.side() == Some(side) {
                    0x34d399
                } else {
                    0x38bdf8
                };
                pbr_draws.push(PbrMeshDraw {
                    model: Mat4::from_scale_rotation_translation(
                        Vec3::new(0.068, 0.04, 0.068),
                        band.quaternion * Quat::from_rotation_x(std::f32::consts::FRAC_PI_2),
                        band.position,
                    ),
                    vbo: renderer.unit_vbo(),
                    ibo: None,
                    first_or_index_offset: renderer.unit_ranges().torus_range.first_vertex,
                    count: renderer.unit_ranges().torus_range.vertex_count,
                    tex_set: gpu_assets.white_set(),
                    base_color: srgb_hex_to_linear(color, 0.9),
                    emissive: srgb_hex_to_linear(color, 0.0),
                    params: [0.2, 0.35, 0.0, 0.0],
                    alpha_blend: false,
                    double_sided: false,
                });
            }
        }

        // Screen bezels & idle panels.
        let bezel_col = srgb_hex_to_linear(0x0f1726, 1.0);
        let idle_col = srgb_hex_to_linear(0x10273f, 0.96);
        let local_bezel_col = if local_sharing {
            srgb_hex_to_linear(0x22d3ee, 1.0)
        } else {
            bezel_col
        };
        let local_idle_col = if local_sharing {
            srgb_hex_to_linear(0x164e63, 0.96)
        } else {
            idle_col
        };
        for (scr, has_video, bcol, icol) in [
            (
                &local_screen,
                local_sharing && local_video_layer.is_active(),
                local_bezel_col,
                local_idle_col,
            ),
            (
                &remote_screen,
                remote_sharing && remote_video_layer.is_active(),
                bezel_col,
                idle_col,
            ),
        ] {
            let srot = Quat::from_rotation_y(scr.yaw_rad);
            let bpos = Vec3::from_array(scr.position) + srot * Vec3::new(0.0, 0.0, -0.015);
            primitives.push(RenderPrimitive {
                kind: PrimitiveKind::Box,
                position: bpos.to_array(),
                rotation: srot.to_array(),
                scale: [scr.width_m + 0.07, scr.height_m + 0.07, 0.018],
                color: bcol,
                emissive: [0.0; 4],
                alpha_blend: false,
            });
            if !has_video {
                primitives.push(RenderPrimitive {
                    kind: PrimitiveKind::Box,
                    position: scr.position,
                    rotation: srot.to_array(),
                    scale: [scr.width_m, scr.height_m, 0.008],
                    color: icol,
                    emissive: [0.0; 4],
                    alpha_blend: false,
                });
            }
        }

        // Lasers & pointer dots.
        for (orig, end, col) in &laser_segments {
            emit_laser(&mut primitives, *orig, *end, *col);
        }
        if let Some(pt) = local_dot_pos {
            if let Some(set) = dot_tex.desc_set() {
                let pulse = 1.0 + 0.16 * (elapsed_sec * 6.0).sin();
                textured_quads.push(TexturedQuadDraw {
                    model: Mat4::from_scale_rotation_translation(
                        Vec3::new(0.055 * pulse, 0.055 * pulse, 1.0),
                        billboard_y(pt, head_world_pos),
                        pt,
                    ),
                    tex_set: set,
                    uv_rect: [0.0, 0.0, 1.0, 1.0],
                    tint: [1.0; 4],
                    depth_test: false,
                });
            }
        }
        if let Some((owner, u, v)) = remote_pointer {
            let scr = if owner == local_peer_id {
                &local_screen
            } else {
                &remote_screen
            };
            let rot = Quat::from_rotation_y(scr.yaw_rad);
            let pt = Vec3::from_array(scr.position)
                + rot * Vec3::new((u - 0.5) * scr.width_m, (0.5 - v) * scr.height_m, 0.015);
            primitives.push(RenderPrimitive {
                kind: PrimitiveKind::Sphere,
                position: pt.to_array(),
                rotation: [0.0, 0.0, 0.0, 1.0],
                scale: [0.036, 0.036, 0.036],
                color: srgb_hex_to_linear(0xa78bfa, 1.0),
                emissive: [0.0; 4],
                alpha_blend: false,
            });
        }

        // Remote avatar nameplate.
        if let Some(set) = nameplate_tex.desc_set() {
            let np_pos = remote_head_world + Vec3::new(0.0, 0.30, 0.0);
            let np_w = 0.44f32;
            let np_h = np_w * (NAMEPLATE_H as f32 / NAMEPLATE_W as f32);
            textured_quads.push(TexturedQuadDraw {
                model: Mat4::from_scale_rotation_translation(
                    Vec3::new(np_w, np_h, 1.0),
                    billboard_y(np_pos, head_world_pos),
                    np_pos,
                ),
                tex_set: set,
                uv_rect: [0.0, 0.0, 1.0, 1.0],
                tint: [1.0; 4],
                depth_test: true,
            });
        }

        // Wrist menu & lobby drawer quads.
        if let (Some(pose), Some(set)) = (wrist_menu.panel_pose(), wrist_tex.desc_set()) {
            textured_quads.push(TexturedQuadDraw {
                model: Mat4::from_scale_rotation_translation(
                    Vec3::new(pose.width_m, pose.height_m, 1.0),
                    pose.quaternion,
                    pose.position,
                ),
                tex_set: set,
                uv_rect: [0.0, 0.0, 1.0, 1.0],
                tint: [1.0; 4],
                depth_test: true,
            });
        }
        if let (Some(pose), Some(set)) = (lobby_drawer.panel_pose(), drawer_tex.desc_set()) {
            textured_quads.push(TexturedQuadDraw {
                model: Mat4::from_scale_rotation_translation(
                    Vec3::new(pose.width_m, pose.height_m, 1.0),
                    pose.quaternion,
                    pose.position,
                ),
                tex_set: set,
                uv_rect: [0.0, 0.0, 1.0, 1.0],
                tint: [1.0; 4],
                depth_test: true,
            });
        }

        // Caption panel & talk indicator (depth-disabled overlays).
        if let (Some(pose), Some(set)) = (caption_panel.pose(), caption_tex.desc_set()) {
            textured_quads.push(TexturedQuadDraw {
                model: Mat4::from_scale_rotation_translation(
                    Vec3::new(pose.width_m, pose.height_m, 1.0),
                    pose.quaternion,
                    pose.position,
                ),
                tex_set: set,
                uv_rect: [0.0, 0.0, 1.0, 1.0],
                tint: [1.0, 1.0, 1.0, caption_panel.opacity()],
                depth_test: false,
            });
        }
        if let (Some(pose), Some(set)) = (talk_indicator.pose(), talk_tex.desc_set()) {
            textured_quads.push(TexturedQuadDraw {
                model: Mat4::from_scale_rotation_translation(
                    Vec3::new(pose.width_m, pose.height_m, 1.0),
                    pose.quaternion,
                    pose.position,
                ),
                tex_set: set,
                uv_rect: [0.0, 0.0, 1.0, 1.0],
                tint: [1.0; 4],
                depth_test: false,
            });
        }

        // GameDesk + Agent World entities & notice board (unknown extensions only).
        desk_rc
            .borrow()
            .emit_draw(&gpu_assets, false, &mut primitives, &mut textured_quads);
        world_rc.borrow().build_frame_full(
            head_world_pos.to_array(),
            head_world_pos.to_array(),
            false,
            false,
            Some(&gpu_assets),
            Some(renderer.unit_vbo()),
            Some(renderer.unit_ranges()),
            &mut primitives,
            &mut pbr_draws,
            &mut textured_quads,
            &mut board_lines,
            &mut sign_cards,
            &mut sign_quads,
        );
        if let Some(rgba) = sign_atlas.rebuild_if_dirty(&board_lines, &sign_cards) {
            renderer.upload_sign_atlas(rgba)?;
        }

        // Privacy-safe offscreen screenshot capture (rate-limited to 3/s, NEVER includes video!).
        if !pending_screenshots.is_empty() && scene_capture.can_capture(now_ms) {
            let req = pending_screenshots.pop_front().unwrap();
            let (cam_pos, cap_view, cap_proj) =
                capture_camera(req.view, head_world_pos, head_world_rot);
            let label_eye = if req.view == CaptureView::Top {
                Vec3::new(cam_pos.x, cam_pos.y, 5.0)
            } else {
                cam_pos
            };
            cap_primitives.clear();
            cap_pbr_draws.clear();
            cap_quads.clear();
            cap_primitives.extend_from_slice(remote_avatar.primitives());
            // Unconditionally draw BOTH virtual screens as solid blank idle panels.
            for scr in [&local_screen, &remote_screen] {
                let srot = Quat::from_rotation_y(scr.yaw_rad);
                let bpos = Vec3::from_array(scr.position) + srot * Vec3::new(0.0, 0.0, -0.015);
                cap_primitives.push(RenderPrimitive {
                    kind: PrimitiveKind::Box,
                    position: bpos.to_array(),
                    rotation: srot.to_array(),
                    scale: [scr.width_m + 0.07, scr.height_m + 0.07, 0.018],
                    color: bezel_col,
                    emissive: [0.0; 4],
                    alpha_blend: false,
                });
                cap_primitives.push(RenderPrimitive {
                    kind: PrimitiveKind::Box,
                    position: scr.position,
                    rotation: srot.to_array(),
                    scale: [scr.width_m, scr.height_m, 0.008],
                    color: idle_col,
                    emissive: [0.0; 4],
                    alpha_blend: false,
                });
            }
            if req.view == CaptureView::Player {
                if let (Some(pose), Some(set)) = (wrist_menu.panel_pose(), wrist_tex.desc_set()) {
                    cap_quads.push(TexturedQuadDraw {
                        model: Mat4::from_scale_rotation_translation(
                            Vec3::new(pose.width_m, pose.height_m, 1.0),
                            pose.quaternion,
                            pose.position,
                        ),
                        tex_set: set,
                        uv_rect: [0.0, 0.0, 1.0, 1.0],
                        tint: [1.0; 4],
                        depth_test: true,
                    });
                }
                if let (Some(pose), Some(set)) = (lobby_drawer.panel_pose(), drawer_tex.desc_set()) {
                    cap_quads.push(TexturedQuadDraw {
                        model: Mat4::from_scale_rotation_translation(
                            Vec3::new(pose.width_m, pose.height_m, 1.0),
                            pose.quaternion,
                            pose.position,
                        ),
                        tex_set: set,
                        uv_rect: [0.0, 0.0, 1.0, 1.0],
                        tint: [1.0; 4],
                        depth_test: true,
                    });
                }
            }
            if let Some(set) = nameplate_tex.desc_set() {
                let np_pos = remote_head_world + Vec3::new(0.0, 0.30, 0.0);
                let np_w = 0.44f32;
                let np_h = np_w * (NAMEPLATE_H as f32 / NAMEPLATE_W as f32);
                cap_quads.push(TexturedQuadDraw {
                    model: Mat4::from_scale_rotation_translation(
                        Vec3::new(np_w, np_h, 1.0),
                        billboard_y(np_pos, label_eye),
                        np_pos,
                    ),
                    tex_set: set,
                    uv_rect: [0.0, 0.0, 1.0, 1.0],
                    tint: [1.0; 4],
                    depth_test: true,
                });
            }
            // Hide hover highlights, CaptionPanel, TalkIndicator, lasers, and notices in captures.
            desk_rc
                .borrow()
                .emit_draw(&gpu_assets, true, &mut cap_primitives, &mut cap_quads);
            world_rc.borrow().build_frame_full(
                cam_pos.to_array(),
                label_eye.to_array(),
                true,
                true,
                Some(&gpu_assets),
                Some(renderer.unit_vbo()),
                Some(renderer.unit_ranges()),
                &mut cap_primitives,
                &mut cap_pbr_draws,
                &mut cap_quads,
                &mut cap_board_lines,
                &mut cap_cards,
                &mut cap_sign_quads,
            );
            let req_conn_id = req.conn_id;
            let req_id = req.id;
            if let Err(e) = scene_capture.capture_and_enqueue(
                now_ms,
                req,
                &renderer,
                &xr_ctx.vk_mem_props,
                cap_view,
                cap_proj,
                &cap_primitives,
                &cap_pbr_draws,
                &cap_sign_quads,
                &cap_quads,
                elapsed_sec,
            ) {
                log::warn!("Offscreen scene capture failed: {e:#}");
                send_bridge_err(
                    &ipc_tx,
                    req_conn_id,
                    req_id,
                    OpError::new("capture_failed", e.to_string()),
                );
            }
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
            let _ = ipc_tx.try_send(XrToDaemon::HrtfPose(HrtfPosePayload {
                listener_pos: head_world_pos.to_array(),
                listener_fwd: head_world_fwd.to_array(),
                listener_up: (head_world_rot * Vec3::Y).to_array(),
                remote_mouth_pos: remote_avatar.mouth_world_position(),
            }));
            if let Some((owner, u, v, _)) = local_screen_hit {
                let _ = ipc_tx.try_send(XrToDaemon::Control(ControlMessage::Pointer {
                    peer_id: local_peer_id,
                    visible: true,
                    u,
                    v,
                    screen_owner_peer_id: owner,
                }));
            }
        }

        // ShareGovernor: step down friend's shared screen limits if headset FPS drops.
        if share_governor.frame(now_ms, remote_sharing && remote_video_layer.is_active(), true) {
            let lim = share_governor.limits();
            log::info!(
                "ShareGovernor stepping down friend screen limits to {}px @ {}fps",
                lim.max_pixels,
                lim.max_fps
            );
            let _ = ipc_tx.try_send(XrToDaemon::GameShelfAction(
                GameShelfIpcAction::SetScreenLimits {
                    max_pixels: lim.max_pixels,
                    max_fps: lim.max_fps,
                },
            ));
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

        let color_idx = XrContext::acquire_swapchain_index(&mut xr_ctx.color_swapchain)? as usize;
        let depth_idx = if let Some(ref mut dsc) = xr_ctx.depth_swapchain {
            Some(XrContext::acquire_swapchain_index(dsc)? as usize)
        } else {
            None
        };

        let mut videos = [
            VideoQuadInput {
                layer: &mut local_video_layer,
                visible: local_sharing,
                model: screen_model_matrix(&local_screen, -0.004, 0.0, 1.0),
            },
            VideoQuadInput {
                layer: &mut remote_video_layer,
                visible: remote_sharing,
                model: screen_model_matrix(&remote_screen, -0.004, 0.0, 1.0),
            },
        ];

        let submit_start = Instant::now();
        renderer.render_frame(
            &xr_ctx,
            color_idx,
            view_mats,
            proj_mats,
            &primitives,
            &pbr_draws,
            &sign_quads,
            &textured_quads,
            &mut videos,
            elapsed_sec,
        )?;
        let submit_ms = submit_start.elapsed().as_secs_f64() * 1000.0;

        xr_ctx.color_swapchain.release_image()?;
        if let Some(ref mut dsc) = xr_ctx.depth_swapchain {
            dsc.release_image()?;
        }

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
            .space(&xr_ctx.ref_space)
            .views(&proj_views);

        xr_ctx.frame_stream.end(
            frame_state.predicted_display_time,
            oxr::EnvironmentBlendMode::OPAQUE,
            &[&proj_layer],
        )?;

        let cpu_ms = cpu_start.elapsed().as_secs_f64() * 1000.0;
        window_frames += 1;
        window_cpu_ms += cpu_ms;
        window_submit_ms += submit_ms;
        if cpu_ms > window_max_cpu_ms {
            window_max_cpu_ms = cpu_ms;
        }
        total_cpu_ms += cpu_ms;
        total_submit_ms += submit_ms;
        if window_frames >= 720 {
            log::info!(
                "Perf ({} frames): avg_app_cpu={:.2} ms (max={:.2} ms), avg_vk_submit={:.2} ms",
                window_frames,
                window_cpu_ms / window_frames as f64,
                window_max_cpu_ms,
                window_submit_ms / window_frames as f64,
            );
            window_frames = 0;
            window_cpu_ms = 0.0;
            window_submit_ms = 0.0;
            window_max_cpu_ms = 0.0;
        }

        if first_render_at.is_none() {
            first_render_at = Some(Instant::now());
        }
        rendered_frames += 1;
        if args.frames > 0 && rendered_frames >= args.frames {
            let dt = first_render_at.unwrap().elapsed().as_secs_f64().max(0.001);
            let fps = (rendered_frames.saturating_sub(1)) as f64 / dt;
            let avg_cpu = total_cpu_ms / rendered_frames as f64;
            let avg_submit = total_submit_ms / rendered_frames as f64;
            println!(
                "PASS: rendered {rendered_frames} frames @ {fps:.1} fps ({}x{} multiview 4x MSAA, depth_layer={}, hand_tracking={}, eye_gaze={}, backdrop={}, share_aus={local_share_aus_sent}, local_video_active={} (uploads={}), remote_video_active={} (uploads={}), avg_app_cpu={avg_cpu:.2}ms, avg_vk_submit={avg_submit:.2}ms)",
                xr_ctx.view_width,
                xr_ctx.view_height,
                xr_ctx.caps.depth_layer,
                xr_ctx.caps.hand_tracking,
                xr_ctx.caps.eye_gaze,
                renderer.backdrop_id(),
                local_video_layer.is_active(),
                local_video_layer.uploaded_frames(),
                remote_video_layer.is_active(),
                remote_video_layer.uploaded_frames()
            );
            break;
        }
    }

    if let Some(st) = steam_streamer.take() {
        st.stop();
        let _ = ipc_tx.try_send(XrToDaemon::SetScreenShare {
            sharing: false,
            width: 0,
            height: 0,
            label: None,
        });
    }
    unsafe {
        let _ = xr_ctx.vk_device.device_wait_idle();
    }
    scene_capture.destroy(&xr_ctx.vk_device);
    desk_rc.borrow_mut().destroy(&gpu_assets);
    world_rc.borrow_mut().destroy_labels(&gpu_assets);
    wrist_tex.destroy(&gpu_assets);
    drawer_tex.destroy(&gpu_assets);
    nameplate_tex.destroy(&gpu_assets);
    caption_tex.destroy(&gpu_assets);
    talk_tex.destroy(&gpu_assets);
    dot_tex.destroy(&gpu_assets);
    gpu_assets.destroy();
    local_video_layer.destroy(&xr_ctx.vk_device);
    remote_video_layer.destroy(&xr_ctx.vk_device);
    drop(renderer);
    Ok(())
}
