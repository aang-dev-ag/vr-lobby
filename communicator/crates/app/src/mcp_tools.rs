//! What the MCP server's tools do, on the app's own loop.

use comm_panel::config::{parse, to_json, Attachment};
use serde_json::{json, Value};

use crate::app::App;
use crate::mcp::Request;

/// Stands for the invite, which lets whoever has it into the friend's lobby.
const HIDDEN: &str = "(set)";

impl App {
    pub fn mcp(&mut self, request: Request, now: f64) {
        let done = match request.tool.as_str() {
            "status" => Ok(self.mcp_status(now)),
            "reading" => Ok(self.wrist_reading(now)),
            "get_config" => self.mcp_config(),
            "set_config" => self.mcp_set(&request.args, now),
            "record_pose" => {
                self.record_pose(now);
                Ok(json!("Counting down from 4 s. Call status afterwards."))
            }
            other => Err(format!("no tool {other}")),
        };
        // Nobody waiting any more is fine.
        let _ = request.reply.send(done);
    }

    fn wrist_reading(&mut self, now: f64) -> Value {
        let show = self.config.wrist_show;
        let Some(screen) = &mut self.screen else { return json!({ "steamvr": false }) };
        let at = screen.wrist_and_head(&self.config, now);
        let reading = at.and_then(|(panel, head)| comm_panel::show::reading(&panel, &head, show.face_dir));
        let direction = at.and_then(|(panel, head)| comm_panel::show::face_direction(&panel, &head));
        let round = |v: f64| (v * 100.0).round() / 100.0;
        let mut out = json!({ "shown": screen.panel_shown(), "pointed": screen.pointed(), "forced": screen.forced() });
        if let Some(r) = reading {
            let failing: Vec<&str> = [
                ("face", r.face_deg > show.face_deg),
                ("look", r.look_deg > show.look_deg),
                ("distance", r.distance_m > show.distance_m),
            ]
            .into_iter()
            .filter_map(|(name, fails)| fails.then_some(name))
            .collect();
            out["face_deg"] = json!(r.face_deg.round());
            out["look_deg"] = json!(r.look_deg.round());
            out["distance_m"] = json!(round(r.distance_m));
            out["face_dir_now"] = json!(direction.map(|d| d.map(round)));
            out["failing"] = json!(failing);
        } else {
            out["no_reading"] = json!("not a wrist panel, or the controller or headset is not tracked");
        }
        out
    }

    fn mcp_status(&mut self, now: f64) -> Value {
        let wrist = self.wrist_reading(now);
        let show = &self.config.wrist_show;
        let (dashboard, tab) = self.screen.as_ref().map_or((false, false), |s| s.tab_visibility());
        json!({
            "version": crate::updates::VERSION,
            "steamvr": self.screen.is_some(),
            "headset_off_head": self.away,
            "dashboard_open": dashboard,
            "our_tab_shown": tab,
            "panel": {
                "visible_setting": self.config.visible,
                "attachment": self.config.attachment.name(),
                "only_on_a_glance": self.config.wrist_fade && self.config.attachment != Attachment::Head,
                "limits": { "face_deg": show.face_deg, "look_deg": show.look_deg,
                            "distance_m": show.distance_m, "delay_s": show.delay_s, "face_dir": show.face_dir },
                "now": wrist,
                "recording": self.recording.is_some(),
            },
            "dictation": { "bridge": self.config.dictation.url, "state": self.dictation.name() },
            "coach": self.config.coach.program,
            "lobby": {
                "enabled": self.config.lobby.enabled,
                "muted": self.config.lobby.muted,
                "state": format!("{:?}", self.lobby.state),
                "friend": self.lobby.friend,
                "problem": self.lobby.problem,
                "agents": self.link.chat.agents.iter().map(|a| &a.name).collect::<Vec<_>>(),
            },
        })
    }

    fn mcp_config(&self) -> Result<Value, String> {
        let mut value: Value = serde_json::from_str(&to_json(&self.config)).map_err(|e| e.to_string())?;
        if !self.config.lobby.invite.is_empty() {
            value["lobby"]["invite"] = json!(HIDDEN);
        }
        Ok(value)
    }

    fn mcp_set(&mut self, args: &Value, now: f64) -> Result<Value, String> {
        let patch = args.get("patch").filter(|p| p.is_object()).ok_or("`patch` has to be an object")?;
        let mut value: Value = serde_json::from_str(&to_json(&self.config)).map_err(|e| e.to_string())?;
        let mut patch = patch.clone();
        if patch["lobby"]["invite"] == HIDDEN {
            patch["lobby"]["invite"] = value["lobby"]["invite"].clone();
        }
        merge(&mut value, &patch);
        let parsed = parse(&value.to_string())?;
        if !parsed.warnings.is_empty() {
            return Err(format!("nothing changed: {}", parsed.warnings.join("; ")));
        }
        self.config = parsed.config;
        self.save_config();
        self.fonts.reload(&self.config.font, &self.config.font_bold);
        self.renderer.invalidate();
        self.apply_config(now);
        log::info!("mcp: the settings were changed");
        self.mcp_config()
    }
}

/// Objects merge key by key; everything else is replaced.
fn merge(into: &mut Value, patch: &Value) {
    match (into, patch) {
        (Value::Object(into), Value::Object(patch)) => {
            for (key, value) in patch {
                merge(into.entry(key.clone()).or_insert(Value::Null), value);
            }
        }
        (into, patch) => *into = patch.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_patch_changes_only_what_it_names() {
        let mut config = json!({ "a": { "b": 1, "c": [1, 2] }, "d": true });
        merge(&mut config, &json!({ "a": { "c": [3] } }));
        assert_eq!(config, json!({ "a": { "b": 1, "c": [3] }, "d": true }));
    }

    #[test]
    fn the_written_config_reads_back_without_complaint() {
        let parsed = parse(&to_json(&comm_panel::config::Config::default())).unwrap();
        assert!(parsed.warnings.is_empty(), "{:?}", parsed.warnings);
    }
}
