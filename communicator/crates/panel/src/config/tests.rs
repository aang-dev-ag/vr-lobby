use super::*;

#[test]
fn saved_settings_come_back() {
    let mut config = Config {
        attachment: Attachment::RightWrist,
        yaw_deg: -12.5,
        clock_format: 12,
        session_logs: true,
        detached_curve_deg: 40,
        active_profile: "profile-2".into(),
        ..Config::default()
    };
    config.detached_pose = DetachedPose { valid: true, m: [[0.5, 0.0, 0.866025, 1.25]; 3] };
    config.lobby = LobbySettings {
        enabled: false,
        auto_join: true,
        name: "a \"name\"".into(),
        invite: "tcXYZ".into(),
        muted: true,
    };
    config.thresholds.temp_warn_c = 65.0;
    let text = to_json(&config);
    let parsed = parse(&text).unwrap();
    assert_eq!(parsed.warnings, Vec::<String>::new(), "{text}");
    assert_eq!(to_json(&parsed.config), text);
    assert_eq!(parsed.config.lobby, config.lobby);
    assert_eq!(parsed.config.thresholds, config.thresholds);
    assert_eq!(parsed.config.detached_pose, config.detached_pose);
    assert!(parsed.config.layout_in_file);
}

#[test]
fn bad_values_are_clamped_and_reported() {
    let parsed =
        parse(r#"{"alpha": 3, "width_m": "wide", "colour": 1, "attachment": "tail", "position": {"w": 1}}"#).unwrap();
    assert_eq!(parsed.config.alpha, 1.0);
    assert_eq!(parsed.config.width_m, 0.20);
    assert_eq!(parsed.config.attachment, Attachment::LeftWrist);
    assert_eq!(parsed.warnings.len(), 5, "{:?}", parsed.warnings);
    assert!(parse("[]").is_err());
    assert!(parse("{").is_err());
    let layout = parse(r#"{"layout": 3}"#).unwrap();
    assert!(layout.config.layout_rejected);
}

#[test]
fn an_unreadable_file_is_kept_aside_when_saving() {
    let dir = std::env::temp_dir().join(format!("comm-panel-config-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("config.json");
    std::fs::write(&path, "{ broken").unwrap();
    let mut watcher = ConfigWatcher::new(path.clone());
    let config = watcher.load_initial();
    assert!(watcher.last_load_failed());
    watcher.save(&config).unwrap();
    assert_eq!(std::fs::read_to_string(dir.join("config.json.bad")).unwrap(), "{ broken");
    let mut reread = config.clone();
    assert!(!watcher.reload_if_changed(&mut reread));
    std::fs::write(&path, r#"{"alpha": 0.5}"#).unwrap();
    assert!(watcher.reload_if_changed(&mut reread));
    assert_eq!(reread.alpha, 0.5);
    std::fs::remove_dir_all(&dir).unwrap();
}
