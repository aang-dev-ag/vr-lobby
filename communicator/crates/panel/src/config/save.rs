//! Writing the file, laid out for a person to edit.

use super::{Config, THRESHOLD_FIELDS};

/// Up to `digits` significant digits, without trailing zeros (C's `%.*g` for the ranges used here).
fn number(value: f64, digits: i32) -> String {
    if value == 0.0 || !value.is_finite() {
        return "0".into();
    }
    let magnitude = value.abs().log10().floor() as i32;
    let decimals = (digits - 1 - magnitude).max(0) as usize;
    let mut text = format!("{value:.decimals$}");
    if text.contains('.') {
        text.truncate(text.trim_end_matches('0').trim_end_matches('.').len());
    }
    if text == "-0" {
        text = "0".into();
    }
    text
}

fn string(value: &str) -> String {
    serde_json::Value::from(value).to_string()
}

pub fn to_json(config: &Config) -> String {
    let n = |v: f64| number(v, 4);
    let mut out = vec![
        format!("  \"visible\": {}", config.visible),
        format!("  \"update_check\": {}", config.update_check),
        format!("  \"attachment\": \"{}\"", config.attachment.name()),
        format!(
            "  \"position\": {{ \"x\": {}, \"y\": {}, \"z\": {} }}",
            n(config.pos_x),
            n(config.pos_y),
            n(config.pos_z)
        ),
        format!(
            "  \"rotation\": {{ \"yaw\": {}, \"pitch\": {}, \"roll\": {} }}",
            n(config.yaw_deg),
            n(config.pitch_deg),
            n(config.roll_deg)
        ),
    ];
    for (key, p) in [("left_wrist", &config.left_wrist), ("right_wrist", &config.right_wrist)] {
        out.push(format!(
            "  \"{key}\": {{ \"x\": {}, \"y\": {}, \"z\": {}, \"pitch\": {}, \"yaw\": {}, \"roll\": {} }}",
            n(p.x),
            n(p.y),
            n(p.z),
            n(p.pitch),
            n(p.yaw),
            n(p.roll)
        ));
    }
    out.extend([
        format!("  \"wrist_fade\": {}", config.wrist_fade),
        format!(
            "  \"wrist_show\": {{ \"face_deg\": {}, \"look_deg\": {}, \"distance_m\": {}, \"delay_s\": {}, \"face_dir\": [{}] }}",
            n(config.wrist_show.face_deg),
            n(config.wrist_show.look_deg),
            n(config.wrist_show.distance_m),
            n(config.wrist_show.delay_s),
            config.wrist_show.face_dir.map(n).join(", ")
        ),
        format!("  \"mute_when_away\": {}", config.mute_when_away),
        format!("  \"warning_colors\": {}", config.warning_colors),
        format!("  \"transparent\": {}", config.transparent),
        format!("  \"clock_format\": {}", config.clock_format),
        format!("  \"width_m\": {}", n(config.width_m)),
        format!("  \"alpha\": {}", n(config.alpha)),
        format!("  \"update_interval_ms\": {}", config.update_interval_ms),
        format!("  \"graph_seconds\": {}", config.graph_seconds),
        format!("  \"font\": {}", string(&config.font)),
        format!("  \"font_bold\": {}", string(&config.font_bold)),
    ]);
    let mut thresholds = config.thresholds;
    let fields: Vec<String> = THRESHOLD_FIELDS
        .iter()
        .map(|(key, _, _, field)| format!("    \"{key}\": {}", n(*field(&mut thresholds))))
        .collect();
    out.push(format!("  \"thresholds\": {{\n{}\n  }}", fields.join(",\n")));
    // Written only once used, so a file that never had them saves as before.
    if config.detached_pose.valid {
        // Six digits: a rotation saved with four would drift from orthonormal over a few saves.
        let numbers: Vec<String> = config.detached_pose.m.iter().flatten().map(|v| number(*v, 6)).collect();
        out.push(format!("  \"detached_pose\": [{}]", numbers.join(", ")));
    }
    if config.detached_curve_deg != 0 {
        out.push(format!("  \"detached_curve_deg\": {}", config.detached_curve_deg));
    }
    if config.session_logs {
        out.push("  \"session_logs\": true".into());
    }
    if config.crash_recorder {
        out.push("  \"crash_recorder\": true".into());
    }
    let lobby = &config.lobby;
    out.push(format!(
        "  \"lobby\": {{ \"enabled\": {}, \"auto_join\": {}, \"name\": {}, \"invite\": {}, \"muted\": {} }}",
        lobby.enabled,
        lobby.auto_join,
        string(&lobby.name),
        string(&lobby.invite),
        lobby.muted
    ));
    let dictation = &config.dictation;
    if !dictation.url.is_empty() {
        out.push(format!(
            "  \"dictation\": {{ \"url\": {}, \"endpoint\": {} }}",
            string(&dictation.url),
            string(&dictation.endpoint)
        ));
    }
    let coach = &config.coach;
    if !coach.program.is_empty() {
        out.push(format!(
            "  \"coach\": {{ \"program\": {}, \"name\": {}, \"tts\": {}, \"voice\": {} }}",
            string(&coach.program),
            string(&coach.name),
            string(&coach.tts),
            string(&coach.voice)
        ));
    }
    out.push(format!("  \"active_profile\": {}", string(&config.active_profile)));
    out.push(format!("  \"layout\": {}", config.layout.to_json(2)));
    format!("{{\n{}\n}}\n", out.join(",\n"))
}
