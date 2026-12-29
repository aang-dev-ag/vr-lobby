//! From the files of a panel to one panel document (contract §1, §2, §6). Pure: the same files
//! and the same cache give the same result.
//!
//! A file that is invalid now but was valid before keeps being shown in its last valid version.
//! The caller keeps that memory: it passes the `valid` map of the previous result as
//! `last_valid`. A file that is gone is forgotten.

use std::collections::BTreeMap;

use indexmap::{IndexMap, IndexSet};
use serde_json::{Map, Value};

use crate::format::{sanitize_text, utf16_prefix};
use crate::schema::{
    DEFAULT_PANEL_TITLE, Layout, TIMER_FIELDS, ValidWidget, is_id, limits, validate_layout,
    validate_widget,
};

/// A file of the panel as read: parsed, or why it could not be.
#[derive(Debug, Clone)]
pub enum UiFile {
    Json(Value),
    Unreadable(String),
}

/// By path: `layout.json` and `widgets/<name>.json`. Other paths are ignored.
pub type UiFiles = BTreeMap<String, UiFile>;

#[derive(Debug, Clone)]
pub enum Valid {
    Widget(Box<ValidWidget>),
    Layout(Layout),
}

pub type ValidCache = BTreeMap<String, Valid>;

/// A button, toggle or slider of the current document and the action it declares, if any.
#[derive(Debug, Clone, PartialEq)]
pub struct Control {
    pub node: Value,
    pub action: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WidgetSummary {
    pub id: String,
    pub title: String,
    pub nodes: usize,
}

#[derive(Debug, Default)]
pub struct Composed {
    /// Without `revision`. `None` when there is no valid widget.
    pub panel: Option<Value>,
    /// Each starts with the file it is about.
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
    /// By `"<widget>/<node>"`.
    pub actions: IndexMap<String, Control>,
    /// Of the widgets shown, the first in id order winning.
    pub defaults: IndexMap<String, Value>,
    /// Every state key the panel reads or writes.
    pub keys: IndexSet<String>,
    /// Every timer key its actions name.
    pub timers: IndexSet<String>,
    pub widgets: Vec<WidgetSummary>,
    pub node_count: usize,
    /// Pass it as `last_valid` the next time.
    pub valid: ValidCache,
}

fn widget_name(path: &str) -> Option<&str> {
    let name = path.strip_prefix("widgets/")?.strip_suffix(".json")?;
    (!name.is_empty() && !name.contains('/')).then_some(name)
}

fn build(shown: &[ValidWidget], layout: Option<&Layout>) -> Value {
    let ids: IndexSet<&str> = shown.iter().map(|w| w.id.as_str()).collect();
    let mut rows: Vec<Vec<&str>> = Vec::new();
    let mut placed: IndexSet<&str> = IndexSet::new();
    for row in layout.map(|l| l.rows.as_slice()).unwrap_or_default() {
        let kept: Vec<&str> = row
            .iter()
            .map(String::as_str)
            .filter(|id| ids.contains(id))
            .collect();
        placed.extend(kept.iter().copied());
        if !kept.is_empty() {
            rows.push(kept);
        }
    }
    for w in shown {
        if !placed.contains(w.id.as_str()) {
            rows.push(vec![&w.id]);
        }
    }
    let mut arrangement = Map::new();
    arrangement.insert(
        "gap".into(),
        layout.map_or_else(|| 16.into(), |l| l.gap.clone()),
    );
    arrangement.insert(
        "padding".into(),
        layout.map_or_else(|| 24.into(), |l| l.padding.clone()),
    );
    arrangement.insert("rows".into(), Value::from(rows));

    let title = layout
        .and_then(|l| l.title.as_deref())
        .unwrap_or(DEFAULT_PANEL_TITLE);
    let mut panel = Map::new();
    panel.insert("version".into(), 1.into());
    panel.insert("title".into(), title.into());
    panel.insert("layout".into(), arrangement.into());
    panel.insert(
        "widgets".into(),
        Value::Array(shown.iter().map(|w| w.widget.clone()).collect()),
    );
    panel.into()
}

pub fn compose(files: &UiFiles, last_valid: &ValidCache) -> Composed {
    let mut out = Composed::default();
    let mut shown: Vec<ValidWidget> = Vec::new();

    // The map is ordered by path, and so by id.
    for (path, file) in files {
        let Some(id) = widget_name(path) else {
            continue;
        };
        if !is_id(id) {
            let name = sanitize_text(id, false);
            out.errors.push(format!("widgets/{}.json: left out because of its name; a widget file is <id>.json, where id is a lower-case letter and then up to 31 of a-z, 0-9, _ and -, such as timer.json", utf16_prefix(&name, 40)));
            continue;
        }
        let result = match file {
            UiFile::Json(json) => validate_widget(id, json),
            UiFile::Unreadable(why) => Err(vec![format!("{path}: {why}")]),
        };
        match result {
            Ok(widget) => {
                out.warnings.extend(widget.warnings.iter().cloned());
                out.valid
                    .insert(path.clone(), Valid::Widget(Box::new(widget.clone())));
                shown.push(widget);
            }
            Err(errors) => {
                out.errors.extend(errors);
                if let Some(before @ Valid::Widget(widget)) = last_valid.get(path) {
                    out.valid.insert(path.clone(), before.clone());
                    shown.push((**widget).clone());
                    out.warnings.push(format!(
                        "{path}: is invalid; its last valid version is shown until it is fixed"
                    ));
                }
            }
        }
    }

    // The whole-panel limits. What does not fit is left out, later ids first.
    if shown.len() > limits::WIDGETS {
        for w in &shown[limits::WIDGETS..] {
            out.errors.push(format!(
                "widgets/{}.json: left out: the panel has {} widgets and at most {} are allowed; remove or merge some",
                w.id,
                shown.len(),
                limits::WIDGETS
            ));
        }
        shown.truncate(limits::WIDGETS);
    }
    let mut action_count = 0;
    shown.retain(|w| {
        if action_count + w.actions > limits::PANEL_ACTIONS {
            out.errors.push(format!(
                "widgets/{}.json: left out: with its {} actions the panel would have more than {}; remove some controls",
                w.id,
                w.actions,
                limits::PANEL_ACTIONS
            ));
            return false;
        }
        action_count += w.actions;
        true
    });

    // The layout.
    let mut layout = None;
    if let Some(file) = files.get("layout.json") {
        let result = match file {
            UiFile::Json(json) => validate_layout(json),
            UiFile::Unreadable(why) => Err(vec![format!("layout.json: {why}")]),
        };
        match result {
            Ok(valid) => {
                out.valid
                    .insert("layout.json".into(), Valid::Layout(valid.clone()));
                layout = Some(valid);
            }
            Err(errors) => {
                out.errors.extend(errors);
                if let Some(before @ Valid::Layout(valid)) = last_valid.get("layout.json") {
                    out.valid.insert("layout.json".into(), before.clone());
                    layout = Some(valid.clone());
                    out.warnings.push(
                        "layout.json: is invalid; its last valid version is used until it is fixed"
                            .into(),
                    );
                } else {
                    out.warnings.push(
                        "layout.json: is invalid; every widget is shown in id order, one per row"
                            .into(),
                    );
                }
            }
        }
    }

    let mut panel = (!shown.is_empty()).then(|| build(&shown, layout.as_ref()));
    // Room for `"revision":<number>,` which the store adds.
    let room = limits::DOCUMENT_BYTES - 32;
    while panel.as_ref().is_some_and(|p| p.to_string().len() > room) {
        let Some(last) = shown.pop() else { break };
        out.errors.push(format!(
            "widgets/{}.json: left out: the panel as JSON would be more than {} bytes; make the widgets smaller",
            last.id,
            limits::DOCUMENT_BYTES
        ));
        panel = (!shown.is_empty()).then(|| build(&shown, layout.as_ref()));
    }
    out.panel = panel;

    if let Some(layout) = &layout {
        for id in layout.rows.iter().flatten() {
            if !shown.iter().any(|w| &w.id == id) {
                out.warnings.push(format!("layout.json: rows names \"{id}\", which is not a valid widget (widgets/{id}.json); it is left out"));
            }
        }
    }

    for w in &shown {
        out.node_count += w.nodes;
        for node in &w.controls {
            let id = node["id"].as_str().unwrap_or_default();
            out.actions.insert(
                format!("{}/{id}", w.id),
                Control {
                    node: node.clone(),
                    action: node.get("action").cloned(),
                },
            );
        }
        out.keys.extend(w.keys.iter().cloned());
        out.timers.extend(w.timers.iter().cloned());
        for (key, value) in &w.defaults {
            match out.defaults.get(key) {
                None => {
                    out.defaults.insert(key.clone(), value.clone());
                }
                Some(before) if before != value => out.warnings.push(format!(
                    "widgets/{}.json: defaults.{key}: another widget already gives this key a different default; that one is used",
                    w.id
                )),
                Some(_) => {}
            }
        }
    }

    // What a timer owns only a timer may write: say so before a press is refused.
    let owned: IndexSet<String> = out
        .timers
        .iter()
        .flat_map(|key| TIMER_FIELDS.map(|field| format!("{key}.{field}")))
        .collect();
    for w in &shown {
        for node in &w.controls {
            let place = format!(
                "widgets/{}.json: control \"{}\"",
                w.id,
                node["id"].as_str().unwrap_or_default()
            );
            let kind = node["type"].as_str().unwrap_or_default();
            if kind != "button"
                && let Some(bind) = node["bind"].as_str()
                && owned.contains(bind)
            {
                out.warnings.push(format!("{place}: bind \"{bind}\" belongs to a timer, so this {kind} will be refused; bind another key or use timer actions"));
            }
            let action = &node["action"];
            if let (Some(kind), Some(key)) = (action["kind"].as_str(), action["key"].as_str())
                && kind.starts_with("state.")
                && owned.contains(key)
            {
                out.warnings.push(format!("{place}: {kind} on \"{key}\" will be refused: that key belongs to a timer; use timer.start, timer.pause or timer.reset"));
            }
        }
        for key in w.defaults.keys() {
            if owned.contains(key) && !key.ends_with(".total") && !key.ends_with(".remaining") {
                out.warnings.push(format!("widgets/{}.json: defaults.{key}: belongs to a timer and is not set; only <timer>.total and <timer>.remaining can have defaults", w.id));
            }
        }
    }

    out.widgets = shown
        .iter()
        .map(|w| WidgetSummary {
            id: w.id.clone(),
            title: w.title.clone().unwrap_or_else(|| w.id.clone()),
            nodes: w.nodes,
        })
        .collect();
    out
}

/// The files as the test vectors give them: `{ "layout.json": …, "widgets/timer.json": … }`.
pub fn files_from_json(record: &Map<String, Value>) -> UiFiles {
    record
        .iter()
        .map(|(path, json)| (path.clone(), UiFile::Json(json.clone())))
        .collect()
}
