//! The running game as SteamVR tells it: its key and name, the render resolution, the running totals. The last two
//! are from flamingonads' fork of frame-perf-overlay (its Overview card).

use comm_openvr::Vr;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct SceneApp {
    /// 0 when no app renders the scene.
    pub pid: u32,
    /// Empty when there is none.
    pub key: String,
    pub name: String,
}

pub fn scene_app(vr: &Vr) -> SceneApp {
    let mut app = SceneApp { pid: vr.scene_process(), ..SceneApp::default() };
    if app.pid == 0 {
        return app;
    }
    if let Some(key) = vr.application_key(app.pid) {
        app.name = vr.application_name(&key).unwrap_or_default();
        app.key = key;
    } else if let Ok(comm) = std::fs::read_to_string(format!("/proc/{}/comm", app.pid)) {
        // A scene process SteamVR has no key for (a sideloaded app): named by its process.
        app.name = comm.trim_end().to_owned();
        app.key = format!("process.{}", app.name);
    }
    app
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RenderRes {
    pub width: f64,
    pub height: f64,
    /// SteamVR's percentage; -1 is Auto.
    pub vr_pct: f64,
    /// The game's own percentage.
    pub game_pct: f64,
}

/// What the settings say, per eye. `target` is this process's recommended size, which has SteamVR's own percentage
/// but not the game's.
fn resolve(
    target: (u32, u32),
    vr_scale: Option<f32>,
    game_pct: Option<f32>,
    game_height: Option<i32>,
) -> Option<RenderRes> {
    let (width, height) = (f64::from(target.0), f64::from(target.1));
    if width <= 0.0 || height <= 0.0 {
        return None;
    }
    let vr_pct = vr_scale.filter(|s| *s > 0.0).map_or(-1.0, |s| f64::from(s) * 100.0);
    // The per-axis factor of the game's setting; SteamVR's percentages count pixels.
    let (axis, game_pct) = match (game_pct.filter(|p| *p > 0.0), game_height.filter(|h| *h > 0)) {
        (Some(pct), _) => ((f64::from(pct) / 100.0).sqrt(), f64::from(pct)),
        (None, Some(fixed)) => {
            let axis = f64::from(fixed) / height;
            (axis, axis * axis * 100.0)
        }
        (None, None) => (1.0, 100.0),
    };
    Some(RenderRes { width: (width * axis).round(), height: (height * axis).round(), vr_pct, game_pct })
}

pub fn render_res(vr: &Vr) -> Option<RenderRes> {
    const STEAMVR: &str = "steamvr";
    let manual = vr.setting_bool(STEAMVR, "supersampleManualOverride") == Some(true);
    let scale = vr.setting_float(STEAMVR, "supersampleScale").filter(|_| manual);
    let key = Some(vr.scene_process()).filter(|pid| *pid != 0).and_then(|pid| vr.application_key(pid));
    let game_pct = key.as_ref().and_then(|key| vr.setting_float(key, "resolutionScale"));
    let game_height = key.as_ref().and_then(|key| vr.setting_i32(key, "resolutionOverride"));
    resolve(vr.render_target_size(), scale, game_pct, game_height)
}

/// Totals of the game in front, without startup and loading.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SessionCounts {
    /// 0 when no game runs.
    pub pid: u32,
    pub presents: u64,
    pub reprojected: u64,
    pub dropped: u64,
}

pub fn session_counts(vr: &Vr) -> SessionCounts {
    let s = vr.cumulative_stats();
    let minus = |total: u32, startup: u32, loading: u32| {
        u64::from(total).saturating_sub(u64::from(startup) + u64::from(loading))
    };
    SessionCounts {
        // SteamVR keeps the last game's totals and pid after it quits.
        pid: if s.m_nPid == vr.scene_process() { s.m_nPid } else { 0 },
        presents: minus(s.m_nNumFramePresents, s.m_nNumFramePresentsOnStartup, s.m_nNumFramePresentsLoading),
        reprojected: minus(
            s.m_nNumReprojectedFrames,
            s.m_nNumReprojectedFramesOnStartup,
            s.m_nNumReprojectedFramesLoading,
        ),
        dropped: minus(s.m_nNumDroppedFrames, s.m_nNumDroppedFramesOnStartup, s.m_nNumDroppedFramesLoading),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_games_percentage_scales_each_axis() {
        let res = resolve((2000, 2000), None, Some(150.0), None).unwrap();
        assert_eq!((res.width, res.vr_pct, res.game_pct), (2449.0, -1.0, 150.0));
        let fixed = resolve((2000, 2000), Some(1.2), None, Some(1000)).unwrap();
        assert_eq!((fixed.width, fixed.vr_pct.round(), fixed.game_pct), (1000.0, 120.0, 25.0));
        assert_eq!(resolve((0, 0), None, None, None), None);
    }
}
