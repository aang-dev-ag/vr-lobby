//! Numbers from the compositor's frame timings. Ported from `readFrameStats` of frame-perf-overlay's
//! `headset/vr_overlay.cpp`; no SteamVR calls here.

use comm_openvr::{throttled_frames, FrameTiming};

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct FrameStats {
    /// False when the compositor gave nothing.
    pub valid: bool,
    /// The times below are of frames that arrived since the last read; without any they are not set.
    pub have_times: bool,
    pub display_hz: f64,
    /// New frames shown a second; NaN when it can't be told.
    pub app_fps: f64,
    pub gpu_ms: f64,
    pub gpu_max_ms: f64,
    pub cpu_ms: f64,
    pub cpu_max_ms: f64,
    pub reprojected_pct: f64,
    pub dropped: u32,
    pub throttled: u32,
    pub frames: u32,
    pub gpu_busy_pct: f64,
}

#[derive(Debug, PartialEq)]
struct Window {
    fps: f64,
    reprojected_pct: f64,
    dropped: u32,
    throttled: u32,
}

/// The last second of `timings` (oldest first). One entry is one new frame of the app. The newest is left out: how
/// often it is shown is not settled yet.
fn window(timings: &[FrameTiming]) -> Window {
    let mut result = Window { fps: f64::NAN, reprojected_pct: 0.0, dropped: 0, throttled: 0 };
    let Some(last) = timings.len().checked_sub(2).filter(|_| timings.len() >= 3) else { return result };
    let end = timings[last].m_flSystemTimeInSeconds;
    let (mut shown, mut presents, mut first) = (0u32, 0u32, end);
    for t in timings[..=last].iter().rev() {
        if t.m_flSystemTimeInSeconds <= end - 1.0 {
            break;
        }
        result.dropped += t.m_nNumDroppedFrames;
        // Never presented: it did not reach the eyes.
        if t.m_nNumFramePresents == 0 {
            continue;
        }
        shown += 1;
        presents += t.m_nNumFramePresents;
        first = t.m_flSystemTimeInSeconds;
    }
    // Under two a second (loading), the count is the rate.
    result.fps = if shown < 2 || end <= first { f64::from(shown) } else { f64::from(shown - 1) / (end - first) };
    if presents > 0 {
        result.reprojected_pct = 100.0 * f64::from(presents - shown) / f64::from(presents);
    }
    result.throttled = throttled_frames(&timings[last]);
    result
}

/// An estimate: the GPU time of each frame times the frames a second.
pub fn gpu_busy_pct(gpu_ms: f64, fps: f64) -> f64 {
    if gpu_ms.is_nan() || fps.is_nan() {
        return f64::NAN;
    }
    (gpu_ms * fps / 10.0).clamp(0.0, 100.0)
}

/// Remembers which frames were counted.
#[derive(Default)]
pub struct FrameReader {
    newest: Option<u32>,
}

impl FrameReader {
    pub fn read(&mut self, timings: &[FrameTiming], display_hz: f64) -> FrameStats {
        let mut stats = FrameStats { display_hz, app_fps: f64::NAN, ..FrameStats::default() };
        if timings.is_empty() {
            self.newest = None;
            return stats;
        }
        let (mut gpu, mut cpu) = (0.0, 0.0);
        let mut newest = self.newest.unwrap_or(0);
        for t in timings {
            if self.newest.is_some_and(|seen| t.m_nFrameIndex <= seen) {
                continue;
            }
            let frame_gpu = f64::from(t.m_flTotalRenderGpuMs);
            // The app's CPU time (from getting the poses to the second submit) and the compositor's.
            let app = f64::from(t.m_flNewFrameReadyMs - t.m_flNewPosesReadyMs).max(0.0);
            let frame_cpu = app + f64::from(t.m_flCompositorRenderCpuMs);
            gpu += frame_gpu;
            cpu += frame_cpu;
            stats.gpu_max_ms = stats.gpu_max_ms.max(frame_gpu);
            stats.cpu_max_ms = stats.cpu_max_ms.max(frame_cpu);
            stats.frames += 1;
            newest = newest.max(t.m_nFrameIndex);
        }
        let first_read = self.newest.is_none();
        self.newest = Some(newest);
        stats.valid = true;
        if stats.frames > 0 {
            stats.gpu_ms = gpu / f64::from(stats.frames);
            stats.cpu_ms = cpu / f64::from(stats.frames);
            stats.have_times = true;
        }
        let recent = window(timings);
        // Nothing new since the last read: the app has stopped.
        stats.app_fps = if !first_read && stats.frames == 0 { 0.0 } else { recent.fps };
        stats.reprojected_pct = recent.reprojected_pct;
        stats.dropped = recent.dropped;
        stats.throttled = recent.throttled;
        if stats.have_times {
            stats.gpu_busy_pct = gpu_busy_pct(stats.gpu_ms, stats.app_fps);
        }
        stats
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `count` frames at `fps`, each shown `presents` times.
    fn frames(first_index: u32, count: u32, fps: f64, presents: u32) -> Vec<FrameTiming> {
        (0..count)
            .map(|i| FrameTiming {
                m_nFrameIndex: first_index + i,
                m_nNumFramePresents: presents,
                m_flSystemTimeInSeconds: 100.0 + f64::from(i) / fps,
                m_flTotalRenderGpuMs: 5.0,
                m_flNewFrameReadyMs: 4.0,
                m_flNewPosesReadyMs: 1.0,
                m_flCompositorRenderCpuMs: 0.5,
                ..FrameTiming::default()
            })
            .collect()
    }

    #[test]
    fn half_rate_is_half_reprojected() {
        let mut reader = FrameReader::default();
        let stats = reader.read(&frames(1, 100, 36.0, 2), 72.0);
        assert!((stats.app_fps - 36.0).abs() < 0.5, "{stats:?}");
        assert!((stats.reprojected_pct - 50.0).abs() < 0.1);
        assert_eq!((stats.gpu_ms, stats.cpu_ms, stats.frames), (5.0, 3.5, 100));
        assert!((stats.gpu_busy_pct - 18.0).abs() < 0.5);
    }

    #[test]
    fn a_stopped_app_reads_zero() {
        let mut reader = FrameReader::default();
        let timings = frames(1, 72, 72.0, 1);
        reader.read(&timings, 72.0);
        let again = reader.read(&timings, 72.0);
        assert_eq!((again.app_fps, again.frames, again.have_times), (0.0, 0, false));
        assert!(!reader.read(&[], 72.0).valid);
    }
}
