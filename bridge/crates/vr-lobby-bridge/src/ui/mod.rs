//! The hosted agent's panels: one per conversation, owned by this bridge. The agent changes its
//! documents through the `ui_*` tools, the player presses its controls, and both are kept here:
//! `panel.json` (the documents), `state.json` (state and timers) and `snapshot.json` (the pending
//! change). Contract: `protocol/agent-ui.md`.

pub mod changes;
pub mod runtime;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};

use serde_json::{Value, json};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use vr_lobby_agent_ui::{
    Composed, UiFile, UiFiles, compose, is_id, json_bytes, limits, sanitize_text, utf16_prefix,
    validate_layout, validate_widget,
};
use vr_lobby_bridge_proto::HOSTED_AGENT_ID;
use vr_lobby_bridge_proto::v2_page::{BridgeMessage, Change, ChangeAction};

use self::changes::{Changes, Files};
use self::runtime::{Effect, UiRuntime};
use crate::config_store::{create_private_dir, write_atomic};
use crate::hub::{Hub, now_ms};
use crate::page_link::{OP_TIMEOUT, PageError};
use crate::persona::Running;

const LAYOUT: &str = "layout.json";
/// What `state.json`, `panel.json` or `snapshot.json` may be at most when read back.
const MAX_STORE_BYTES: u64 = 4 * 1024 * 1024;

fn widget_path(id: &str) -> String {
    format!("widgets/{id}.json")
}

/// The limits, as `ui_get_panel` tells them.
pub fn limits_json() -> Value {
    json!({
        "widgets": limits::WIDGETS,
        "widget_nodes": limits::WIDGET_NODES,
        "widget_depth": limits::WIDGET_DEPTH,
        "widget_text_chars": limits::WIDGET_TEXT_CHARS,
        "children": limits::CHILDREN,
        "panel_actions": limits::PANEL_ACTIONS,
        "file_bytes": limits::FILE_BYTES,
        "document_bytes": limits::DOCUMENT_BYTES,
        "state_bytes": limits::STATE_BYTES,
        "state_keys": limits::STATE_KEYS,
        "state_string_chars": limits::STATE_STRING_CHARS,
        "timers": limits::TIMERS,
        "timer_seconds": limits::TIMER_SECONDS,
        "text_chars": limits::TEXT_CHARS,
        "title_chars": limits::TITLE_CHARS,
        "button_label_chars": limits::BUTTON_LABEL_CHARS,
        "control_label_chars": limits::CONTROL_LABEL_CHARS,
        "prompt_chars": limits::PROMPT_CHARS,
        "invoke_args_bytes": limits::INVOKE_ARGS_BYTES,
        "key_chars": limits::KEY_CHARS,
        "layout_rows": limits::LAYOUT_ROWS,
        "layout_row_widgets": limits::LAYOUT_ROW_WIDGETS,
    })
}

/// What a press on the panel can ask of the agent itself. The hosted coordinator provides it.
pub trait AgentControl: Send + Sync {
    /// Starts a turn of the conversation; an error says why not.
    fn prompt(&self, convo: &str, text: &str) -> Result<(), String>;
    fn cancel(&self, convo: &str);
}

fn read_store(path: &Path) -> Option<Value> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_STORE_BYTES {
        return None;
    }
    let value = serde_json::from_slice(&std::fs::read(path).ok()?).ok();
    if value.is_none() {
        tracing::warn!(file = %path.display(), "unusable; kept as .corrupt");
        let _ = std::fs::rename(path, path.with_extension("json.corrupt"));
    }
    value
}

fn write_store(dir: &Path, name: &str, value: &Value) {
    let written = create_private_dir(dir)
        .and_then(|()| write_atomic(&dir.join(name), format!("{value}\n").as_bytes()));
    if let Err(error) = written {
        tracing::error!(%error, "cannot write the panel's {name}");
    }
}

fn composed_of(files: &Files, last: &Composed) -> Composed {
    let files: UiFiles = files
        .iter()
        .map(|(path, json)| (path.clone(), UiFile::Json(json.clone())))
        .collect();
    compose(&files, &last.valid)
}

struct Inner {
    files: Files,
    composed: Composed,
    revision: u64,
    runtime: UiRuntime,
    changes: Changes,
    sent_change: Option<Change>,
}

impl Inner {
    fn panel(&self) -> Value {
        match &self.composed.panel {
            Some(panel) => {
                let mut out = serde_json::Map::new();
                out.insert("version".into(), 1.into());
                out.insert("revision".into(), self.revision.into());
                for key in ["title", "layout", "widgets"] {
                    out.insert(key.into(), panel[key].clone());
                }
                out.into()
            }
            None => Value::Null,
        }
    }

    fn state_json(&self) -> Value {
        json!(self.runtime.state())
    }

    fn full_frame(&self) -> BridgeMessage {
        BridgeMessage::UiPanel {
            revision: self.revision,
            panel: Some(self.panel()),
            state: self.state_json(),
            errors: Some(self.composed.errors.clone()),
        }
    }

    fn state_frame(&self) -> BridgeMessage {
        BridgeMessage::UiPanel {
            revision: self.revision,
            panel: None,
            state: self.state_json(),
            errors: None,
        }
    }

    fn adopt_defaults(&mut self) -> bool {
        self.runtime.apply_defaults(
            &self.composed.defaults,
            &self.composed.keys,
            &self.composed.timers,
            now_ms(),
        )
    }

    fn report(&self) -> Value {
        let widgets: Vec<Value> = self
            .composed
            .widgets
            .iter()
            .map(|w| json!({ "id": w.id, "title": w.title, "nodes": w.nodes }))
            .collect();
        json!({
            "ok": self.composed.errors.is_empty(),
            "errors": self.composed.errors,
            "warnings": self.composed.warnings,
            "widgets": widgets,
            "node_count": self.composed.node_count,
            "limits": limits_json(),
            "refused_actions": self.runtime.refused().collect::<Vec<_>>(),
        })
    }
}

/// The panel of one conversation.
pub struct Panel {
    persona: OnceLock<Arc<Running>>,
    pub convo: String,
    dir: PathBuf,
    hub: Weak<Hub>,
    inner: Mutex<Inner>,
    /// Told when a timer may have started.
    wake: Arc<Notify>,
    closed: CancellationToken,
}

impl Drop for Panel {
    fn drop(&mut self) {
        self.closed.cancel();
    }
}

impl Panel {
    /// The panel is that of a persona's conversation, whose tools are those of the persona.
    pub fn make_for(&self, running: Arc<Running>) {
        let _ = self.persona.set(running);
    }

    pub fn persona(&self) -> Option<&Arc<Running>> {
        self.persona.get()
    }

    /// Loads what an earlier run left in `dir`, and runs its timers.
    pub fn open(hub: &Arc<Hub>, convo: &str, dir: PathBuf) -> Arc<Self> {
        let files: Files = read_store(&dir.join("panel.json"))
            .and_then(|v| serde_json::from_value(v["files"].clone()).ok())
            .unwrap_or_default();
        let runtime = read_store(&dir.join("state.json"))
            .and_then(|v| UiRuntime::load(&v, now_ms()))
            .unwrap_or_default();
        let changes = read_store(&dir.join("snapshot.json"))
            .map(|v| Changes::load(&v, &files))
            .unwrap_or_default();
        let composed = composed_of(&files, &Composed::default());
        let mut inner = Inner {
            files,
            composed,
            revision: 1,
            runtime,
            sent_change: changes.pending().cloned(),
            changes,
        };
        inner.adopt_defaults();
        let panel = Arc::new(Self {
            persona: OnceLock::new(),
            convo: convo.to_owned(),
            dir,
            hub: Arc::downgrade(hub),
            inner: Mutex::new(inner),
            wake: Arc::default(),
            closed: CancellationToken::new(),
        });
        panel.save_state(&mut panel.lock());
        tokio::spawn(tick(
            Arc::downgrade(&panel),
            panel.wake.clone(),
            panel.closed.clone(),
        ));
        panel
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Frames of a panel that is not the one in front are not sent.
    fn send(&self, message: &BridgeMessage) {
        if let Some(hub) = self.hub.upgrade()
            && hub.panels.is_front(self)
        {
            hub.page.notify(message);
        }
    }

    fn save_state(&self, inner: &mut Inner) {
        if inner.runtime.take_dirty() {
            write_store(&self.dir, "state.json", &inner.runtime.saved());
        }
    }

    fn save_snapshot(&self, inner: &Inner) {
        match inner.changes.saved() {
            Some(saved) => write_store(&self.dir, "snapshot.json", &saved),
            None => {
                let _ = std::fs::remove_file(self.dir.join("snapshot.json"));
            }
        }
    }

    fn send_change(&self, inner: &mut Inner) {
        let change = inner.changes.pending().cloned();
        if change == inner.sent_change {
            return;
        }
        inner.sent_change = change.clone();
        self.send(&BridgeMessage::UiChange { change });
    }

    /// Makes `files` the documents: stored, composed, and shown when the panel differs.
    fn replace(&self, inner: &mut Inner, files: Files) {
        inner.files = files;
        write_store(
            &self.dir,
            "panel.json",
            &json!({ "version": 1, "files": inner.files }),
        );
        let next = composed_of(&inner.files, &inner.composed);
        let panel_changed = next.panel != inner.composed.panel;
        let notes_changed = next.errors != inner.composed.errors;
        inner.composed = next;
        if panel_changed {
            inner.revision += 1;
        }
        let state_changed = inner.adopt_defaults();
        self.save_state(inner);
        if panel_changed || notes_changed {
            self.send(&inner.full_frame());
        } else if state_changed {
            self.send(&inner.state_frame());
        }
        self.wake.notify_one();
    }

    /// Puts `doc` at `path`, unless the panel would then leave a widget out.
    fn put(&self, path: String, doc: Value) -> Result<Value, PageError> {
        let mut inner = self.lock();
        let mut files = inner.files.clone();
        files.insert(path, doc);
        let candidate = composed_of(&files, &inner.composed);
        let widgets = files.keys().filter(|p| p.as_str() != LAYOUT).count();
        if candidate.widgets.len() < widgets {
            let why = candidate.errors.join("\n");
            return Err(PageError::new("limit", why));
        }
        self.replace(&mut inner, files);
        Ok(json!({
            "ok": true,
            "revision": inner.revision,
            "warnings": inner.composed.warnings,
            "node_count": inner.composed.node_count,
        }))
    }

    fn check_document(doc: &Value) -> Result<(), PageError> {
        match json_bytes(doc) {
            Some(bytes) if bytes <= limits::FILE_BYTES => Ok(()),
            _ => Err(PageError::new(
                "limit",
                format!(
                    "a document may be at most {} bytes as JSON, and not nested that deeply",
                    limits::FILE_BYTES
                ),
            )),
        }
    }

    pub fn put_widget(&self, id: &str, doc: Value) -> Result<Value, PageError> {
        if !is_id(id) {
            let shown = sanitize_text(id, false);
            return Err(PageError::invalid(format!(
                "\"{}\" is not a widget id: a lower-case letter and then up to 31 of a-z, 0-9, _ and -, such as timer",
                utf16_prefix(&shown, 40)
            )));
        }
        Self::check_document(&doc)?;
        validate_widget(id, &doc).map_err(|errors| PageError::invalid(errors.join("\n")))?;
        self.put(widget_path(id), doc)
    }

    pub fn put_layout(&self, doc: Value) -> Result<Value, PageError> {
        Self::check_document(&doc)?;
        validate_layout(&doc).map_err(|errors| PageError::invalid(errors.join("\n")))?;
        self.put(LAYOUT.into(), doc)
    }

    pub fn delete_widget(&self, id: &str) -> Result<Value, PageError> {
        let mut inner = self.lock();
        let mut files = inner.files.clone();
        if !is_id(id) || files.remove(&widget_path(id)).is_none() {
            return Err(PageError::new(
                "not_found",
                "the panel has no widget of that id; ui_get_panel lists them",
            ));
        }
        self.replace(&mut inner, files);
        Ok(json!({ "ok": true, "revision": inner.revision, "warnings": inner.composed.warnings }))
    }

    /// `ui_get_panel`.
    pub fn check(&self) -> Value {
        let inner = self.lock();
        let mut report = inner.report();
        report["panel"] = inner.panel();
        report["state"] = inner.state_json();
        report
    }

    /// The stored documents, for an agent that wants to change one.
    pub fn documents(&self) -> Files {
        self.lock().files.clone()
    }

    pub fn revision(&self) -> u64 {
        self.lock().revision
    }

    /// What a client that connects gets: `ui.change`, then `ui.panel`.
    pub fn snapshot(&self) -> [BridgeMessage; 2] {
        let inner = self.lock();
        [
            BridgeMessage::UiChange {
                change: inner.changes.pending().cloned(),
            },
            inner.full_frame(),
        ]
    }

    /// Before a turn of the agent. Keeps a pending change.
    pub fn begin_turn(&self) {
        let mut inner = self.lock();
        let files = inner.files.clone();
        inner.changes.begin_turn(&files);
        self.save_snapshot(&inner);
        self.send_change(&mut inner);
    }

    /// After it, however it ended.
    pub fn end_turn(&self) -> Option<Change> {
        let mut inner = self.lock();
        let files = inner.files.clone();
        let change = inner.changes.end_turn(&files);
        self.save_snapshot(&inner);
        self.send_change(&mut inner);
        change
    }

    pub fn change_action(&self, action: ChangeAction) -> Result<(), String> {
        let mut inner = self.lock();
        let done = match action {
            ChangeAction::Keep => inner.changes.keep(),
            ChangeAction::Undo => match inner.changes.undo() {
                Some(before) => {
                    self.replace(&mut inner, before);
                    true
                }
                None => false,
            },
        };
        if !done {
            let verb = match action {
                ChangeAction::Keep => "keep",
                ChangeAction::Undo => "undo",
            };
            return Err(format!("There is no change to {verb}."));
        }
        self.save_snapshot(&inner);
        self.send_change(&mut inner);
        Ok(())
    }

    /// A `ui.input` of the page: the press of a button, a toggle, a slider let go.
    pub async fn input(
        &self,
        revision: u64,
        widget: &str,
        node: &str,
        value: Option<Value>,
    ) -> Result<(), String> {
        let (result, effect) = {
            let mut inner = self.lock();
            if revision != inner.revision {
                self.send(&inner.full_frame());
                return Err("The panel has changed; it was sent again.".into());
            }
            let Inner {
                runtime, composed, ..
            } = &mut *inner;
            let done = runtime.dispatch(widget, node, value.as_ref(), &composed.actions, now_ms());
            self.save_state(&mut inner);
            // Sent before a slow action answers: the control shows its new value at once. Sent on
            // a refusal as well, so that a toggle or slider is put back where it was.
            if done.changed || done.result.is_err() {
                self.send(&inner.state_frame());
            }
            self.wake.notify_one();
            (done.result, done.effect)
        };
        let Some((effect, origin)) = effect else {
            return result;
        };
        let outcome = self.carry_out(effect).await;
        let mut inner = self.lock();
        inner.runtime.finish(&origin, outcome, now_ms())
    }

    async fn carry_out(&self, effect: Effect) -> Result<(), String> {
        let hub = self.hub.upgrade().ok_or("the bridge is closing")?;
        match effect {
            Effect::Prompt(text) => hub
                .panels
                .agent()
                .ok_or("the agent is not running")?
                .prompt(&self.convo, &text),
            Effect::Cancel => {
                if let Some(agent) = hub.panels.agent() {
                    agent.cancel(&self.convo);
                }
                Ok(())
            }
            Effect::Invoke { op, args } => {
                let outcome = if op == "say" {
                    let text = args["text"].as_str().unwrap_or_default();
                    hub.say(HOSTED_AGENT_ID, text, Some(self.convo.clone()))
                        .await
                } else {
                    hub.page.request(&op, args, OP_TIMEOUT).await
                };
                outcome
                    .map(drop)
                    .map_err(|e| format!("{op} failed: {}", e.message))
            }
        }
    }
}

/// Counts the running timers of one panel down.
async fn tick(panel: Weak<Panel>, wake: Arc<Notify>, closed: CancellationToken) {
    loop {
        let Some(next) = panel
            .upgrade()
            .map(|p| p.lock().runtime.next_tick(now_ms()))
        else {
            return;
        };
        let due = async {
            match next {
                Some(wait) => tokio::time::sleep(wait).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            () = closed.cancelled() => return,
            () = wake.notified() => continue,
            () = due => {}
        }
        let Some(panel) = panel.upgrade() else {
            return;
        };
        let mut inner = panel.lock();
        if inner.runtime.advance(now_ms()) {
            panel.save_state(&mut inner);
            panel.send(&inner.state_frame());
        }
    }
}

#[derive(Default)]
struct Registry {
    /// By the `?acp=` of the MCP address a hosted agent was given.
    nonces: HashMap<String, Arc<Panel>>,
    front: Option<Arc<Panel>>,
}

/// The panels there are: who may write which, and which one the page shows.
#[derive(Default)]
pub struct Panels {
    registry: Mutex<Registry>,
    agent: Mutex<Option<Arc<dyn AgentControl>>>,
}

impl Panels {
    fn lock(&self) -> MutexGuard<'_, Registry> {
        self.registry.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Who a press on a panel reaches.
    pub fn set_agent(&self, agent: Option<Arc<dyn AgentControl>>) {
        *self.agent.lock().unwrap_or_else(|e| e.into_inner()) = agent;
    }

    fn agent(&self) -> Option<Arc<dyn AgentControl>> {
        self.agent.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Lets the MCP sessions that carry `nonce` write `panel`.
    pub fn admit(&self, nonce: &str, panel: Arc<Panel>) {
        self.lock().nonces.insert(nonce.to_owned(), panel);
    }

    /// Lets the MCP sessions that carry `nonce` write the panel of `convo`, kept in `dir`.
    pub fn register(hub: &Arc<Hub>, nonce: &str, convo: &str, dir: PathBuf) -> Arc<Panel> {
        let existing = hub
            .panels
            .lock()
            .nonces
            .values()
            .find(|p| p.dir == dir)
            .cloned();
        let panel = existing.unwrap_or_else(|| Panel::open(hub, convo, dir));
        hub.panels
            .lock()
            .nonces
            .insert(nonce.to_owned(), panel.clone());
        panel
    }

    pub fn unregister(&self, nonce: &str) {
        self.lock().nonces.remove(nonce);
    }

    pub fn by_nonce(&self, nonce: &str) -> Option<Arc<Panel>> {
        self.lock().nonces.get(nonce).cloned()
    }

    pub fn front(&self) -> Option<Arc<Panel>> {
        self.lock().front.clone()
    }

    fn is_front(&self, panel: &Panel) -> bool {
        self.lock()
            .front
            .as_ref()
            .is_some_and(|front| std::ptr::eq(front.as_ref(), panel))
    }

    /// Shows `panel` (or none) on the page from now on.
    pub fn bring(hub: &Hub, panel: Option<Arc<Panel>>) {
        hub.panels.lock().front = panel.clone();
        if let Some(panel) = panel {
            for frame in panel.snapshot() {
                hub.page.notify(&frame);
            }
        }
    }
}
