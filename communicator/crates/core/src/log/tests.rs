use std::io::Read as _;

use super::export::{end_card, gzip, summary_json, timeline_csv};
use super::files::{file_safe_app, owned_log_file, prune_by_count, write_session};
use super::*;
use crate::metric::id;
use crate::session::SessionInfo;
use crate::text::ENGLISH;

fn info(id: i32, app: &str, start: i64) -> SessionInfo {
    SessionInfo { id, app_key: format!("steam.app.{app}"), app_name: app.into(), start_unix: start, left_unix: 0 }
}

/// A sample with only fps and dropped frames.
fn values(fps: f32, dropped: f32) -> Vec<f32> {
    let mut out = vec![f32::NAN; LOG_COLUMNS.len()];
    for (column, value) in LOG_COLUMNS.iter().zip(&mut out) {
        match column.id {
            id::FRAME_APP_FPS => *value = fps,
            id::FRAME_DROPPED => *value = dropped,
            _ => {}
        }
    }
    out
}

fn run(log: &mut SessionLog, session: &SessionInfo, from: i64, to: i64, sample: &[f32]) {
    for now in from..to {
        log.observe(session, now);
        log.add(now, sample);
    }
}

#[test]
fn a_detour_that_comes_back_is_merged_and_a_new_game_ends_the_old() {
    let mut log = SessionLog::new(LOG_COLUMNS.to_vec(), "headset");
    let game = info(1, "game", 1000);
    run(&mut log, &game, 1000, 1100, &values(72.0, 1.0));
    run(&mut log, &info(2, "home", 1100), 1100, 1120, &values(90.0, 0.0));
    run(&mut log, &game, 1120, 1200, &values(72.0, 0.0));
    assert!(log.take_ended().is_empty());
    assert_eq!(log.current().unwrap().data_seconds, 200);
    run(&mut log, &info(3, "other", 1200), 1200, 1300, &values(60.0, 0.0));
    let ended = log.take_ended();
    assert_eq!(ended.len(), 1);
    assert_eq!(ended[0].info.id, 1);
    let card = end_card(&ended[0], &LOG_COLUMNS, &ENGLISH);
    assert_eq!(card[0], "game · 3 min 19 s");
    assert_eq!(card[1], "fps avg 73.8 · 100 dropped");
    let json: serde_json::Value = serde_json::from_str(&summary_json(&ended[0], &LOG_COLUMNS)).unwrap();
    assert_eq!(json["metrics"]["frame.app_fps"]["max"], 90);
    assert_eq!(json["metrics"]["frame.dropped"]["total"], 100);
    assert!(json["histograms"]["frame.app_fps"]["bins"].is_array());
}

#[test]
fn a_long_timeline_is_downsampled_and_stays_under_its_cap() {
    let kinds = vec![LogKind::Gauge, LogKind::Count];
    let mut timeline = Timeline::with_cap(kinds, 4096);
    for offset in 0..2000 {
        timeline.add(offset, &[10.0, 1.0]);
    }
    timeline.flush();
    assert!(timeline.bytes() <= 4096 + 16, "{}", timeline.bytes());
    assert!(timeline.step() > 1);
    let total: f32 = (0..timeline.rows()).map(|i| timeline.row(i).values[1]).sum();
    assert_eq!(total, 2000.0);
    assert!((0..timeline.rows()).all(|i| timeline.row(i).values[0] == 10.0));
}

#[test]
fn save_keeps_only_the_window() {
    let mut ring = RecentRing::with_seconds(1, 10);
    for t in 0..25 {
        ring.add(t, &[t as f32]);
    }
    let (timeline, start) = ring.timeline(&[LogKind::Gauge], 24);
    assert_eq!((start, timeline.rows()), (15, 10));
    assert_eq!(ring.len_within(100), 0);
}

#[test]
fn files_are_written_and_only_our_own_are_pruned() {
    assert_eq!(file_safe_app(&info(1, "Half-Life: Alyx.", 0)), "Half-Life-Alyx");
    assert_eq!(owned_log_file("2026-01-02_030405_app_save.csv.gz"), Some("2026-01-02_030405_app_save"));
    assert_eq!(owned_log_file("2026-01-02_030405_a.txt"), None);
    let dir = std::env::temp_dir().join(format!("comm-logs-{}", std::process::id()));
    let mut session = SessionData::empty(&info(1, "game", 0), &LOG_COLUMNS, "headset");
    session.timeline = Timeline::new(LOG_COLUMNS.iter().map(|c| c.kind).collect());
    session.timeline.add(0, &values(72.0, 0.0));
    for name in ["2026-01-01_000000_a", "2026-01-02_000000_b", "2026-01-03_000000_c"] {
        write_session(&dir, name, &session, &LOG_COLUMNS, 10).unwrap();
    }
    std::fs::write(dir.join("notes.txt"), "mine").unwrap();
    prune_by_count(&dir, 2, "");
    let mut left: Vec<String> =
        std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    left.sort();
    assert_eq!(left.len(), 5, "{left:?}");
    assert!(left[0].starts_with("2026-01-02"));
    std::fs::remove_dir_all(&dir).unwrap();

    let csv = timeline_csv(&session.timeline, &LOG_COLUMNS, 100);
    assert_eq!(csv, "unix,t_s,dur_s,frame.app_fps,frame.dropped\n100,0,1,72,0\n");
    let mut unpacked = String::new();
    flate2::read::GzDecoder::new(&gzip(&csv).unwrap()[..]).read_to_string(&mut unpacked).unwrap();
    assert_eq!(unpacked, csv);
}
