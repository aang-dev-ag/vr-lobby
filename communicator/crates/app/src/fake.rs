//! Made-up readings for `--dump-png`, to check how the panel looks without a headset.

use comm_core::metric::id;
use comm_core::store::{LobbyState, MetricStore};

pub fn frames(store: &mut MetricStore, t: f64, now: f64) {
    let dip = t % 7.0 < 0.6;
    let fps = 90.0 - if dip { 6.0 } else { 0.3 * t.sin().abs() };
    let gpu = 8.0 + 1.5 * (t * 1.3).sin() + if dip { 4.0 } else { 0.0 };
    let cpu = 5.0 + (t * 0.7 + 1.0).sin();
    for (id, value) in [
        (id::FRAME_APP_FPS, fps),
        (id::FRAME_DISPLAY_HZ, 90.0),
        (id::FRAME_GPU_MS, gpu),
        (id::FRAME_CPU_MS, cpu),
        (id::FRAME_GPU_MAX_MS, gpu + 1.0),
        (id::FRAME_CPU_MAX_MS, cpu + 0.8),
        (id::FRAME_REPROJECTED_PCT, if gpu > 1000.0 / 90.0 { 12.0 } else { 0.0 }),
        (id::GPU_BUSY_PCT, crate::frames::gpu_busy_pct(gpu, fps)),
        (id::CTRL_LEFT_PCT, 80.0),
        (id::CTRL_RIGHT_PCT, 75.0),
    ] {
        store.set_f32(id, value, now);
    }
    store.set_i32(id::FRAME_DROPPED, 0, now);
    store.set_i32(id::FRAME_COUNT, 45, now);
    store.set_enum(id::FRAME_THROTTLED, 0, now);
    store.set_enum(id::CTRL_LEFT_CHARGING, 1, now);
    store.set_enum(id::CTRL_RIGHT_CHARGING, 0, now);
}

pub fn session(store: &mut MetricStore, now: f64) {
    store.set_f32(id::SESSION_REPROJ_PCT, 0.4, now);
    store.set_i32(id::SESSION_DROPPED, 3, now);
    store.set_enum(id::SESSION_DROP_RECENT, 0, now);
    store.set_i32(id::SESSION_SECONDS, 2520, now);
    store.set_f32(id::RENDER_W, 2160.0, now);
    store.set_f32(id::RENDER_H, 2160.0, now);
    store.set_f32(id::RENDER_VR_PCT, -1.0, now);
    store.set_f32(id::RENDER_GAME_PCT, 156.0, now);
    store.set_text(id::SCENE_APP_KEY, "steam.app.546560", now);
    store.set_text(id::SCENE_APP_NAME, "Half-Life: Alyx", now);
}

pub fn warnings(store: &mut MetricStore, now: f64) {
    store.set_enum(id::THROTTLE_CPU, 1, now);
    store.set_enum(id::THROTTLE_GPU, 1, now);
    store.set_f32(id::GPU_BUSY_PCT, 97.0, now);
    store.set_f32(id::TEMP_CPU_C, 86.0, now);
    store.set_f32(id::BATTERY_PCT, 12.0, now);
    store.set_f32(id::CTRL_LEFT_PCT, 8.0, now);
    store.set_f32(id::NET_SIGNAL_DBM, -81.0, now);
}

pub fn lobby(store: &mut MetricStore, now: f64) {
    store.set_enum(id::LOBBY_STATE, LobbyState::Connected as u32, now);
    store.set_text(id::LOBBY_FRIEND_NAME, "Alex", now);
    store.set_enum(id::LOBBY_FRIEND_SPEAKING, 1, now);
    store.set_enum(id::LOBBY_FRIEND_MUTED, 0, now);
    store.set_enum(id::LOBBY_MUTED, 0, now);
    store.set_enum(id::LOBBY_SPEAKING, 0, now);
    store.set_i32(id::LOBBY_CONNECTED_S, 754, now);
}
