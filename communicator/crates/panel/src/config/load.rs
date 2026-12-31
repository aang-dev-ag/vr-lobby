//! Reading the file: out-of-range values are clamped and unknown keys reported, never fatal.

use super::{Attachment, Config, WristPose, THRESHOLD_FIELDS};
use comm_core::layout::Layout;
use serde_json::{Map, Value};

pub struct Parsed {
    pub config: Config,
    pub warnings: Vec<String>,
}

const KEYS: [&str; 31] = [
    "visible",
    "update_check",
    "attachment",
    "position",
    "rotation",
    "left_wrist",
    "right_wrist",
    "wrist_fade",
    "wrist_fade_end_deg",
    "wrist_show",
    "mute_when_away",
    "warning_colors",
    "transparent",
    "clock_format",
    "width_m",
    "alpha",
    "update_interval_ms",
    "graph_seconds",
    "font",
    "font_bold",
    "thresholds",
    "layout",
    "active_profile",
    "detached_pose",
    "detached_curve_deg",
    "session_logs",
    "crash_recorder",
    "lobby",
    "dictation",
    "coach",
    "$comment",
];

/// Reads one object, collecting what was off about it.
struct Reader<'a> {
    object: &'a Map<String, Value>,
    prefix: &'static str,
    warnings: &'a mut Vec<String>,
}

impl<'a> Reader<'a> {
    fn unknown(&mut self, known: &[&str]) {
        for key in self.object.keys().filter(|k| !known.contains(&k.as_str())) {
            self.warnings.push(format!("unknown key: {}{key}", self.prefix));
        }
    }

    fn typed<T>(&mut self, key: &str, what: &str, get: impl FnOnce(&'a Value) -> Option<T>) -> Option<T> {
        let value = self.object.get(key)?;
        let out = get(value);
        if out.is_none() {
            self.warnings.push(format!("{}{key} must be {what}", self.prefix));
        }
        out
    }

    fn number(&mut self, key: &str, min: f64, max: f64, target: &mut f64) {
        let Some(value) = self.typed(key, "a number", Value::as_f64) else { return };
        let clamped = value.clamp(min, max);
        if clamped != value {
            self.warnings.push(format!("{}{key} is out of range, using {clamped}", self.prefix));
        }
        *target = clamped;
    }

    fn whole(&mut self, key: &str, min: u32, max: u32, target: &mut u32) {
        let mut value = f64::from(*target);
        self.number(key, f64::from(min), f64::from(max), &mut value);
        *target = value as u32;
    }

    fn flag(&mut self, key: &str, target: &mut bool) {
        if let Some(value) = self.typed(key, "true or false", Value::as_bool) {
            *target = value;
        }
    }

    fn text(&mut self, key: &str, target: &mut String) {
        if let Some(value) = self.typed(key, "a string", Value::as_str) {
            *target = value.into();
        }
    }

    /// The object under `key`, read with `read`.
    fn object(&mut self, key: &str, prefix: &'static str, read: impl FnOnce(&mut Reader)) {
        if let Some(object) = self.typed(key, "an object", Value::as_object) {
            read(&mut Reader { object, prefix, warnings: &mut *self.warnings });
        }
    }
}

fn wrist(r: &mut Reader, pose: &mut WristPose) {
    r.unknown(&["x", "y", "z", "pitch", "yaw", "roll"]);
    r.number("x", -0.5, 0.5, &mut pose.x);
    r.number("y", -0.5, 0.5, &mut pose.y);
    r.number("z", -0.5, 0.5, &mut pose.z);
    r.number("pitch", -180.0, 0.0, &mut pose.pitch);
    r.number("yaw", -180.0, 180.0, &mut pose.yaw);
    r.number("roll", -180.0, 180.0, &mut pose.roll);
}

fn placement(r: &mut Reader, config: &mut Config) {
    let mut attachment = config.attachment.name().to_string();
    r.text("attachment", &mut attachment);
    match Attachment::from_name(&attachment) {
        Some(a) => config.attachment = a,
        None => r.warnings.push("attachment must be head, left_wrist, right_wrist or detached".into()),
    }
    if let Some(value) = r.object.get("detached_pose") {
        let numbers: Vec<f64> = value.as_array().into_iter().flatten().filter_map(Value::as_f64).collect();
        if value.as_array().is_some_and(|a| a.len() == 12) && numbers.len() == 12 {
            for (i, v) in numbers.into_iter().enumerate() {
                config.detached_pose.m[i / 4][i % 4] = v;
            }
            config.detached_pose.valid = true;
        } else {
            r.warnings.push("detached_pose must be 12 numbers (a 3x4 matrix by rows); placing it again".into());
        }
    }
    let mut curve = f64::from(config.detached_curve_deg);
    r.number("detached_curve_deg", 0.0, 90.0, &mut curve);
    config.detached_curve_deg = (curve / 10.0).round() as u32 * 10;
    r.object("position", "position.", |r| {
        r.unknown(&["x", "y", "z"]);
        r.number("x", -5.0, 5.0, &mut config.pos_x);
        r.number("y", -5.0, 5.0, &mut config.pos_y);
        r.number("z", -5.0, 5.0, &mut config.pos_z);
    });
    r.object("rotation", "rotation.", |r| {
        r.unknown(&["yaw", "pitch", "roll"]);
        r.number("yaw", -180.0, 180.0, &mut config.yaw_deg);
        r.number("pitch", -90.0, 90.0, &mut config.pitch_deg);
        r.number("roll", -180.0, 180.0, &mut config.roll_deg);
    });
    r.object("left_wrist", "left_wrist.", |r| wrist(r, &mut config.left_wrist));
    r.object("right_wrist", "right_wrist.", |r| wrist(r, &mut config.right_wrist));
}

fn display(r: &mut Reader, config: &mut Config) {
    r.flag("wrist_fade", &mut config.wrist_fade);
    // `wrist_fade_end_deg` is still a known key: `wrist_show` took its place.
    let show = &mut config.wrist_show;
    r.object("wrist_show", "wrist_show.", |r| {
        r.unknown(&["face_deg", "look_deg", "distance_m", "delay_s", "face_dir"]);
        r.number("face_deg", 10.0, 90.0, &mut show.face_deg);
        r.number("look_deg", 10.0, 90.0, &mut show.look_deg);
        r.number("distance_m", 0.2, 2.0, &mut show.distance_m);
        r.number("delay_s", 0.0, 2.0, &mut show.delay_s);
        if let Some(value) = r.object.get("face_dir") {
            let numbers: Vec<f64> = value.as_array().into_iter().flatten().filter_map(Value::as_f64).collect();
            match <[f64; 3]>::try_from(numbers) {
                Ok(dir) if dir.iter().any(|v| v.abs() > 0.01) => show.face_dir = dir,
                _ => r.warnings.push("wrist_show.face_dir must be 3 numbers, not all zero".into()),
            }
        }
    });
    r.flag("mute_when_away", &mut config.mute_when_away);
    r.flag("warning_colors", &mut config.warning_colors);
    r.flag("transparent", &mut config.transparent);
    if let Some(value) = r.object.get("clock_format") {
        match value.as_f64().filter(|v| [0.0, 12.0, 24.0].contains(v)) {
            Some(v) => config.clock_format = v as u32,
            None => r.warnings.push("clock_format must be 0 (none), 12 or 24".into()),
        }
    }
    r.number("width_m", 0.03, 2.0, &mut config.width_m);
    r.number("alpha", 0.0, 1.0, &mut config.alpha);
    r.whole("update_interval_ms", 100, 5000, &mut config.update_interval_ms);
    r.whole("graph_seconds", 5, 300, &mut config.graph_seconds);
    r.text("font", &mut config.font);
    r.text("font_bold", &mut config.font_bold);
    r.object("thresholds", "thresholds.", |r| {
        r.unknown(&THRESHOLD_FIELDS.map(|f| f.0));
        for (key, min, max, field) in THRESHOLD_FIELDS {
            r.number(key, min, max, field(&mut config.thresholds));
        }
    });
}

/// Reads the text of the file. `Err` if it is not a JSON object at all.
pub fn parse(source: &str) -> Result<Parsed, String> {
    let value: Value = serde_json::from_str(source).map_err(|e| e.to_string())?;
    let Some(object) = value.as_object() else {
        return Err("the file must be { ... }".into());
    };
    let mut config = Config::default();
    let mut warnings = Vec::new();
    let mut r = Reader { object, prefix: "", warnings: &mut warnings };
    r.unknown(&KEYS);
    r.flag("visible", &mut config.visible);
    r.flag("update_check", &mut config.update_check);
    r.flag("session_logs", &mut config.session_logs);
    r.flag("crash_recorder", &mut config.crash_recorder);
    r.text("active_profile", &mut config.active_profile);
    placement(&mut r, &mut config);
    display(&mut r, &mut config);
    r.object("lobby", "lobby.", |r| {
        r.unknown(&["enabled", "auto_join", "name", "invite", "muted"]);
        r.flag("enabled", &mut config.lobby.enabled);
        r.flag("auto_join", &mut config.lobby.auto_join);
        r.text("name", &mut config.lobby.name);
        r.text("invite", &mut config.lobby.invite);
        r.flag("muted", &mut config.lobby.muted);
    });
    r.object("dictation", "dictation.", |r| {
        r.unknown(&["url", "endpoint"]);
        r.text("url", &mut config.dictation.url);
        r.text("endpoint", &mut config.dictation.endpoint);
    });
    r.object("coach", "coach.", |r| {
        r.unknown(&["program", "name", "tts", "voice"]);
        r.text("program", &mut config.coach.program);
        r.text("name", &mut config.coach.name);
        r.text("tts", &mut config.coach.tts);
        r.text("voice", &mut config.coach.voice);
    });
    // A broken layout falls back to the default; the rest of the file still counts.
    if let Some(layout) = object.get("layout") {
        match Layout::from_json(layout, &mut warnings) {
            Ok(layout) => (config.layout, config.layout_in_file) = (layout, true),
            Err(error) => {
                config.layout_rejected = true;
                warnings.push(format!("{error}: using the default layout"));
            }
        }
    }
    Ok(Parsed { config, warnings })
}
