//! The room tools that do their work in the bridge, and the way to the page for the others.

use std::time::Duration;

use rmcp::model::{CallToolResult, ContentBlock, ProgressNotificationParam};
use serde_json::{Value, json};
use vr_lobby_bridge_proto::v2_page::TaskStatus;

use super::defs::{Builtin, Run};
use super::{Call, CallerGone, ToolOutcome, json_result};
use crate::assets;
use crate::hub::TaskChange;
use crate::page_link::{OP_TIMEOUT, PageError};
use crate::pictures::{PictureOwner, PictureSource};

const PROGRESS_EVERY: Duration = Duration::from_secs(10);
const DEFAULT_WAIT_S: f64 = 60.0;

fn view_text(view: &str) -> &str {
    match view {
        "player" => "from your player's eyes",
        "overview" => "from behind and above the seats, looking towards -Z",
        "top" => "straight down, with -Z at the top",
        "puppet" => "from the eyes of the puppet",
        other => other,
    }
}

/// `{"request": …}`, with each picture the player sent along as an image of its own.
fn with_picture(
    hub: &crate::hub::Hub,
    owner: PictureOwner,
    mut request: Option<Value>,
) -> CallToolResult {
    let mut pictures = Vec::new();
    if let Some(r) = request.as_mut().and_then(Value::as_object_mut) {
        pictures.extend(r.remove("picture"));
        if let Some(Value::Array(more)) = r.remove("more_pictures") {
            pictures.extend(more);
        }
    }
    let mut result = json_result(&json!({ "request": request }));
    for picture in pictures {
        let (Some(data), Some(mime)) = (picture["data_b64"].as_str(), picture["mime"].as_str())
        else {
            continue;
        };
        let stored =
            hub.pictures
                .store_base64(owner.clone(), PictureSource::Player, mime, data, None, None);
        result.content.push(ContentBlock::image(data, mime));
        result
            .content
            .push(ContentBlock::text(crate::text::picture_note(
                stored.as_ref().map(|p| p.id.as_str()),
            )));
    }
    result
}

impl Call<'_> {
    fn need_page(&self) -> Result<(), PageError> {
        if self.hub.page.connected() {
            Ok(())
        } else {
            Err(PageError::no_page())
        }
    }

    /// Has the page carry out `op` and answers with what it answers.
    async fn page(&self, op: &str, args: Value) -> ToolOutcome {
        let result = self.hub.page.request(op, args, OP_TIMEOUT).await?;
        Ok(json_result(&result))
    }

    /// `lobby_next_request`. Losing the caller, in any way, loses no request.
    async fn next_request(&self) -> ToolOutcome {
        if self.panel.is_some() {
            return Ok(json_result(&json!({
                "request": null,
                "message": "The lobby hosts you, so there is nothing to wait for here: every request of the player arrives as a prompt. Finish what you were asked, answer, and end your turn. Do not call this again.",
            })));
        }
        if !self.hub.has_requests() {
            self.need_page()?;
        }
        let seconds = self
            .args
            .get("timeout_s")
            .and_then(Value::as_f64)
            .unwrap_or(DEFAULT_WAIT_S);
        let gone = self
            .parts()
            .and_then(|p| p.extensions.get::<CallerGone>())
            .map(|g| g.0.clone())
            .unwrap_or_default();
        // Clients that ask for progress take it as a sign of life and do not time the call out.
        let token = self.context.meta.get_progress_token();
        let progress = async {
            let Some(token) = token else {
                return std::future::pending::<()>().await;
            };
            let mut tick = 0u32;
            loop {
                tokio::time::sleep(PROGRESS_EVERY).await;
                tick = tick.saturating_add(1);
                let note = ProgressNotificationParam::new(token.clone(), tick.into())
                    .with_message("waiting for the player");
                let _ = self.context.peer.notify_progress(note).await;
            }
        };
        let cancel = tokio_util::sync::CancellationToken::new();
        let waiting = self.hub.next_request(
            self.agent,
            Duration::from_secs_f64(seconds.clamp(0.0, 300.0)),
            cancel,
        );
        let request = tokio::select! {
            biased;
            () = self.context.ct.cancelled() => None,
            () = gone.cancelled() => None,
            request = waiting => request,
            () = progress => None,
        };
        Ok(with_picture(self.hub, self.picture_owner(), request))
    }

    async fn upload(&self) -> ToolOutcome {
        let (path, data) = (self.str("path"), self.str("data_b64"));
        if path.is_some() == data.is_some() {
            return Err(PageError::invalid(
                "give either path or data_b64, and not both",
            ));
        }
        if path.is_some() && self.is_remote() {
            return Err(PageError::invalid(
                "path is not taken from an agent on another computer: send the file itself in data_b64, with mime",
            ));
        }
        self.need_page()?;
        let result = if let Some(data) = data {
            let mime = self.str("mime").ok_or_else(|| {
                let all: Vec<&str> = assets::ASSET_TYPES.iter().map(|(m, _)| *m).collect();
                PageError::invalid(format!("data_b64 needs mime, one of {}", all.join(", ")))
            })?;
            assets::put(&self.hub.page, Some(mime), data.to_owned()).await?
        } else {
            let path = path.unwrap_or_default().to_owned();
            let (mime, bytes) = tokio::task::spawn_blocking(move || assets::read_file(&path))
                .await
                .map_err(|e| PageError::new("internal", e.to_string()))??;
            assets::put(&self.hub.page, Some(mime), assets::encode(&bytes)).await?
        };
        Ok(json_result(&result))
    }

    /// `rules_load`, where a behavior's name stands for its script and first variables.
    async fn load_rules(&self) -> ToolOutcome {
        let mut args = self.args.clone();
        let Some(behavior) = args.remove("behavior") else {
            return self.page("rules_load", Value::Object(args)).await;
        };
        if args.contains_key("rules") || args.contains_key("script") {
            return Err(PageError::invalid(
                "give a behavior, a script or rules, not several",
            ));
        }
        let behavior = self.hub.behaviors.get(
            behavior.as_str().unwrap_or_default(),
            &self.hub.ext.current().behavior_dirs,
        )?;
        let mut vars = behavior.vars;
        if let Some(given) = args.get("vars").and_then(Value::as_object) {
            vars.extend(given.clone());
        }
        args.insert("script".into(), json!(behavior.script));
        args.insert("vars".into(), Value::Object(vars));
        self.page("rules_load", Value::Object(args)).await
    }

    async fn screenshot(&self) -> ToolOutcome {
        let mut args = json!({
            "view": self.str("view").unwrap_or("player"),
            "width": self.args.get("width").and_then(Value::as_u64).unwrap_or(768),
        });
        if let Some(puppet) = self.str("puppet") {
            args["puppet"] = json!(puppet);
        }
        args["by"] = json!(self.agent);
        if let Some(convo) = self.who() {
            args["convo"] = json!(convo);
        }
        let shot = self
            .hub
            .page
            .request("screenshot", args, OP_TIMEOUT)
            .await?;
        let (Some(data), Some(mime)) = (shot["data_b64"].as_str(), shot["mime"].as_str()) else {
            return Err(PageError::new(
                "internal",
                "The page answered with something that is not a picture.",
            ));
        };
        let width = shot["width"].as_u64().and_then(|v| u32::try_from(v).ok());
        let height = shot["height"].as_u64().and_then(|v| u32::try_from(v).ok());
        let saved = self.hub.pictures.store_base64(
            self.picture_owner(),
            PictureSource::Room,
            mime,
            data,
            width,
            height,
        );
        let view = shot["view"].as_str().unwrap_or_default();
        let mut text = format!(
            "The room {}, {} x {}. Left out: captions, and your own player, except for their hands in VR.",
            view_text(view),
            shot["width"],
            shot["height"],
        );
        if let Some(pic) = saved {
            text.push_str(&format!(
                " Saved as \"{}\" ({} bytes); call lobby_get_picture to fetch or share it.",
                pic.id, pic.size_bytes
            ));
        }
        Ok(CallToolResult::success(vec![
            ContentBlock::image(data, mime),
            ContentBlock::text(text),
        ]))
    }

    fn get_picture(&self) -> ToolOutcome {
        let list = self
            .args
            .get("list")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let include_data = self
            .args
            .get("include_data")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let id = self.str("id");
        let host = self.loopback_host();
        if list {
            if include_data || id.is_some() {
                return Err(PageError::invalid(
                    "list cannot be combined with id or include_data",
                ));
            }
            let pictures: Vec<Value> = self
                .hub
                .pictures
                .list(&self.picture_owner())
                .into_iter()
                .map(|p| p.to_json(host.as_deref(), None))
                .collect();
            return Ok(json_result(&json!({ "pictures": pictures })));
        }
        let Some((summary, bytes)) = self.hub.pictures.get(&self.picture_owner(), id) else {
            let message = match id {
                Some(id) => format!("no recent picture \"{id}\" in this conversation"),
                None => "no recent picture in this conversation".into(),
            };
            return Err(PageError::new("not_found", message));
        };
        Ok(json_result(&summary.to_json(
            host.as_deref(),
            include_data.then_some(bytes.as_slice()),
        )))
    }
}

/// Carries a tool out as its `run` says: the page does, or the bridge itself.
pub(super) async fn call(name: &str, run: &Run, call: &Call<'_>) -> ToolOutcome {
    let builtin = match run {
        Run::Page(page) => {
            let (op, args, timeout) = page.request(&call.args, call.agent, call.who())?;
            let result = call.hub.page.request(op, args, timeout).await?;
            return Ok(json_result(&result));
        }
        Run::Builtin(builtin) => *builtin,
    };
    match builtin {
        Builtin::WorldEvents => {
            if !call.hub.has_events() {
                call.need_page()?;
            }
            let max = call.args.get("max").and_then(Value::as_u64).unwrap_or(100);
            let drained = call.hub.drain_events(max as usize);
            Ok(json_result(&json!(drained)))
        }
        Builtin::LobbyNextRequest => call.next_request().await,
        Builtin::LobbySay => {
            let convo = call.panel.map(|p| p.convo.clone());
            if let (Some(convo), Some(control)) = (&convo, call.hub.control()) {
                control.spoke(convo);
            }
            let result = call
                .hub
                .say(call.agent, call.str("text").unwrap_or_default(), convo)
                .await?;
            Ok(json_result(&result))
        }
        Builtin::LobbySetName => {
            let name = call.str("name").unwrap_or_default().trim();
            if name.is_empty() || name.chars().any(char::is_control) {
                return Err(PageError::invalid(
                    "name has no control characters and is not empty",
                ));
            }
            call.hub.rename(call.agent, name);
            Ok(json_result(&json!({ "id": call.agent, "name": name })))
        }
        Builtin::LobbyTask => {
            let status = match call.str("status") {
                Some("working") => Some(TaskStatus::Working),
                Some("finished") => Some(TaskStatus::Finished),
                _ => None,
            };
            let change = TaskChange {
                status,
                thread: call.str("thread").map(str::to_owned),
                note: call.str("note").map(str::to_owned),
            };
            let said = call.hub.task(call.agent, call.str("agent"), change)?;
            Ok(json_result(&said))
        }
        Builtin::LobbyLead => {
            let on = call.args.get("on").and_then(Value::as_bool) != Some(false);
            Ok(json_result(&call.hub.lead(call.agent, on)?))
        }
        Builtin::WorldUploadAsset => call.upload().await,
        Builtin::LobbyScreenshot => call.screenshot().await,
        Builtin::LobbyGetPicture => call.get_picture(),
        Builtin::BehaviorList => {
            let behaviors = &call.hub.behaviors;
            let extra = &call.hub.ext.current().behavior_dirs;
            Ok(json_result(&match call.str("name") {
                Some(name) => json!({ "behavior": behaviors.get(name, extra)?.full() }),
                None => json!({ "behaviors": behaviors.list(extra) }),
            }))
        }
        Builtin::BehaviorSave => {
            let text = |name| call.str(name).unwrap_or_default();
            let saved = call.hub.behaviors.save(
                text("name"),
                text("about"),
                text("script"),
                call.args.get("vars"),
            )?;
            Ok(json_result(&saved))
        }
        Builtin::BehaviorRemove => {
            let name = call.str("name").unwrap_or_default();
            Ok(json_result(&call.hub.behaviors.remove(name)?))
        }
        Builtin::RulesLoad => call.load_rules().await,
        Builtin::PuppetList => crate::voice::puppet_list(call).await,
        Builtin::PuppetVoice => crate::voice::puppet_voice(call).await,
        // The panel's tools are for the hosted agent, which has a panel.
        Builtin::Ui => Err(PageError::new("unknown_op", format!("no tool {name}"))),
    }
}
