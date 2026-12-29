//! The hosted agent's tools for its panel. It writes documents, never files.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::{Value, json};
use tokio::time::Instant;
use vr_lobby_agent_ui::utf16_prefix;
use vr_lobby_bridge_proto::UI_SCREENSHOT_DEFAULT_WIDTH;

use super::{Call, ToolOutcome, json_result, text_result};
use crate::page_link::{OP_TIMEOUT, PageError};
use crate::pictures::PictureSource;
use crate::ui::Panel;

const SCREENSHOT_INTERVAL: Duration = Duration::from_millis(500);
/// How much of the state a screenshot's text quotes.
const MAX_STATE_CHARS: usize = 2000;
const IMAGE_TYPES: [&str; 2] = ["image/png", "image/jpeg"];

pub const GUIDE: &str = include_str!("../../assets/seed/AGENTS.md");
const RECIPE_INDEX: &str = include_str!("../../assets/seed/recipes/README.md");
pub const RECIPES: [(&str, &str); 5] = [
    (
        "countdown",
        include_str!("../../assets/seed/recipes/countdown.md"),
    ),
    (
        "counter",
        include_str!("../../assets/seed/recipes/counter.md"),
    ),
    (
        "scoreboard",
        include_str!("../../assets/seed/recipes/scoreboard.md"),
    ),
    (
        "soundboard",
        include_str!("../../assets/seed/recipes/soundboard.md"),
    ),
    (
        "world-buttons",
        include_str!("../../assets/seed/recipes/world-buttons.md"),
    ),
];

async fn screenshot(panel: &Arc<Panel>, call: &Call<'_>) -> ToolOutcome {
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    if !call.hub.page.connected() {
        return Err(PageError::new(
            "unavailable",
            "No lobby page is connected, so nobody sees the panel now. Tell the player that you could not look at it.",
        ));
    }
    if !call
        .hub
        .panels
        .front()
        .is_some_and(|front| Arc::ptr_eq(&front, panel))
    {
        return Err(PageError::new(
            "unavailable",
            "Your player is in another conversation now, so your panel is not on their screen and cannot be pictured. ui_get_panel still tells you whether it is valid. Say that you could not look at it.",
        ));
    }
    {
        let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        if last.is_some_and(|at| now - at < SCREENSHOT_INTERVAL) {
            return Err(PageError::new(
                "limit",
                "At most 2 pictures of the panel a second. Wait a moment.",
            ));
        }
        *last = Some(now);
    }
    let width = call
        .args
        .get("width")
        .and_then(Value::as_u64)
        .unwrap_or(u64::from(UI_SCREENSHOT_DEFAULT_WIDTH));
    let shot = call
        .hub
        .page
        .request("ui_screenshot", json!({ "width": width }), OP_TIMEOUT)
        .await?;
    let (Some(data), Some(mime)) = (
        shot["data_b64"].as_str(),
        shot["mime"].as_str().filter(|m| IMAGE_TYPES.contains(m)),
    ) else {
        return Err(PageError::new(
            "internal",
            "The page answered with something that is not a picture.",
        ));
    };
    let width_px = shot["width"].as_u64().and_then(|v| u32::try_from(v).ok());
    let height_px = shot["height"].as_u64().and_then(|v| u32::try_from(v).ok());
    let saved = call.hub.pictures.store_base64(
        call.picture_owner(),
        PictureSource::Panel,
        mime,
        data,
        width_px,
        height_px,
    );
    let check = panel.check();
    let widgets: Vec<&str> = check["widgets"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|w| w["id"].as_str())
        .collect();
    let errors = check["errors"].as_array().map_or(0, Vec::len);
    let state = check["state"].to_string();
    let mut summary = format!(
        "The panel as your player sees it, {} x {}, revision {}. Widgets: {}. {} State: {}",
        shot["width"],
        shot["height"],
        panel.revision(),
        if widgets.is_empty() {
            "none".to_owned()
        } else {
            widgets.join(", ")
        },
        if errors == 0 {
            "No errors.".to_owned()
        } else {
            format!("{errors} error(s): call ui_get_panel.")
        },
        utf16_prefix(&state, MAX_STATE_CHARS),
    );
    if let Some(pic) = saved {
        summary.push_str(&format!(
            " Saved as \"{}\" ({} bytes); call lobby_get_picture to fetch or share it.",
            pic.id, pic.size_bytes
        ));
    }
    Ok(CallToolResult::success(vec![
        ContentBlock::image(data, mime),
        ContentBlock::text(summary),
    ]))
}

pub(super) async fn call(name: &str, panel: &Arc<Panel>, call: &Call<'_>) -> ToolOutcome {
    let doc = || call.args.get("doc").cloned().unwrap_or(Value::Null);
    let id = call.str("id").unwrap_or_default();
    match name {
        "ui_get_guide" => Ok(text_result(
            call.hub.ext.current().texts.guide(GUIDE, &RECIPES),
        )),
        "ui_list_recipes" => Ok(text_result(
            call.hub
                .ext
                .current()
                .texts
                .recipe_index(RECIPE_INDEX, &RECIPES),
        )),
        "ui_get_recipe" => {
            let wanted = call.str("name").unwrap_or_default();
            let recipe = call.hub.ext.current().texts.recipe(wanted, &RECIPES);
            Ok(text_result(recipe.map_err(|names| {
                PageError::new(
                    "not_found",
                    format!("no recipe of that name; there are {}", names.join(", ")),
                )
            })?))
        }
        "ui_get_panel" => Ok(json_result(&panel.check())),
        "ui_put_widget" => Ok(json_result(&panel.put_widget(id, doc())?)),
        "ui_delete_widget" => Ok(json_result(&panel.delete_widget(id)?)),
        "ui_put_layout" => Ok(json_result(&panel.put_layout(doc())?)),
        "ui_screenshot" => screenshot(panel, call).await,
        other => Err(PageError::new("unknown_op", format!("no tool {other}"))),
    }
}
