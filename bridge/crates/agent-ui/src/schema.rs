//! The validators for a widget file and the layout file.

use indexmap::{IndexMap, IndexSet};
use serde_json::{Map, Value};

use crate::format::{
    canonical, canonical_number, json_bytes, sanitize_text, utf16_len, utf16_prefix,
};

/// Contract §6, plus the smaller bounds §1–§4 give.
pub mod limits {
    pub const WIDGETS: usize = 8;
    pub const WIDGET_NODES: usize = 64;
    pub const WIDGET_DEPTH: usize = 12;
    pub const WIDGET_TEXT_CHARS: usize = 2000;
    pub const CHILDREN: usize = 16;
    pub const PANEL_ACTIONS: usize = 16;
    pub const FILE_BYTES: usize = 64 * 1024;
    pub const DOCUMENT_BYTES: usize = 64 * 1024;
    pub const STATE_BYTES: usize = 16 * 1024;
    pub const STATE_KEYS: usize = 256;
    pub const STATE_STRING_CHARS: usize = 500;
    pub const TIMERS: usize = 8;
    pub const TIMER_SECONDS: i64 = 86_400;
    pub const TEXT_CHARS: usize = 500;
    pub const TITLE_CHARS: usize = 60;
    pub const BUTTON_LABEL_CHARS: usize = 40;
    pub const CONTROL_LABEL_CHARS: usize = 60;
    pub const PROMPT_CHARS: usize = 1000;
    pub const INVOKE_ARGS_BYTES: usize = 8 * 1024;
    pub const KEY_CHARS: usize = 64;
    pub const LAYOUT_ROWS: usize = 8;
    pub const LAYOUT_ROW_WIDGETS: usize = 4;
}

/// The state keys a timer owns, as suffixes of its key.
pub const TIMER_FIELDS: [&str; 4] = ["running", "remaining", "total", "done"];
/// So short that `<key>.remaining` is a state key.
const TIMER_KEY_CHARS: usize = limits::KEY_CHARS - ".remaining".len();

pub const TONES: [&str; 5] = ["ink", "muted", "live", "warn", "danger"];
pub const FORMATS: [&str; 5] = ["text", "integer", "decimal1", "percent", "duration"];
pub const WORLD_OPS: [&str; 7] = [
    "play_sound",
    "spawn",
    "update",
    "remove",
    "say",
    "rules_load",
    "rules_unload",
];
pub const ACTION_KINDS: [&str; 9] = [
    "timer.start",
    "timer.pause",
    "timer.reset",
    "state.set",
    "state.add",
    "state.toggle",
    "prompt",
    "world.invoke",
    "agent.cancel",
];
pub const NODE_TYPES: [&str; 13] = [
    "column", "row", "spacer", "divider", "label", "text", "value", "status", "badge", "progress",
    "button", "toggle", "slider",
];
const RESERVED_TYPES: [&str; 7] = [
    "table",
    "list",
    "image",
    "icon",
    "input",
    "textinput",
    "text_input",
];
pub const DEFAULT_PANEL_TITLE: &str = "agent panel";

const MAX_ERRORS: usize = 24;

/// A widget that passed: rebuilt from the checked values only.
#[derive(Debug, Clone, PartialEq)]
pub struct ValidWidget {
    pub id: String,
    pub title: Option<String>,
    /// `{ id, title?, root }`, as it goes into the panel document.
    pub widget: Value,
    pub defaults: IndexMap<String, Value>,
    /// The buttons, toggles and sliders, in document order.
    pub controls: Vec<Value>,
    pub nodes: usize,
    /// How many nodes declare an action.
    pub actions: usize,
    /// Every state key the widget reads or writes, a timer's four included.
    pub keys: IndexSet<String>,
    /// The timer keys its actions name.
    pub timers: IndexSet<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Layout {
    pub title: Option<String>,
    pub gap: Value,
    pub padding: Value,
    pub rows: Vec<Vec<String>>,
}

impl Layout {
    /// `{ gap, padding, rows, title? }`.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("gap".into(), self.gap.clone());
        out.insert("padding".into(), self.padding.clone());
        out.insert("rows".into(), Value::from(self.rows.clone()));
        if let Some(title) = &self.title {
            out.insert("title".into(), Value::from(title.clone()));
        }
        Value::Object(out)
    }
}

/// `a lower-case letter, then up to 31 of a-z, 0-9, _ and -`: a widget id and a control's id.
pub fn is_id(id: &str) -> bool {
    let mut chars = id.chars();
    id.len() <= 32
        && chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

fn is_dotted(key: &str, segments: usize) -> bool {
    let mut count = 0;
    for part in key.split('.') {
        count += 1;
        let mut chars = part.chars();
        let ok = chars.next().is_some_and(|c| c.is_ascii_lowercase())
            && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
        if !ok || count > segments {
            return false;
        }
    }
    true
}

/// A state key: lower-case words joined by dots, at most 4 words and 64 characters.
pub fn is_state_key(key: &str) -> bool {
    key.len() <= limits::KEY_CHARS && is_dotted(key, 4)
}

/// A timer key: a state key of at most 3 words, short enough that `<key>.remaining` is one.
pub fn is_timer_key(key: &str) -> bool {
    key.len() <= TIMER_KEY_CHARS && is_dotted(key, 3)
}

fn finite(v: &Value) -> Option<f64> {
    v.as_f64().filter(|x| x.is_finite())
}

fn is_scalar(v: &Value) -> bool {
    matches!(v, Value::String(_) | Value::Bool(_)) || finite(v).is_some()
}

/// How a refused value is named in an error.
fn show(v: Option<&Value>) -> String {
    match v {
        None => "nothing".into(),
        Some(Value::String(s)) => {
            let long = utf16_len(s) > 40;
            let cut = if long { utf16_prefix(s, 40) } else { s };
            let quoted = Value::from(sanitize_text(cut, false)).to_string();
            if long { format!("{quoted}…") } else { quoted }
        }
        Some(v @ (Value::Number(_) | Value::Bool(_) | Value::Null)) => canonical(v).to_string(),
        Some(Value::Array(_)) => "a list".into(),
        Some(Value::Object(_)) => "an object".into(),
    }
}

fn at(path: &str, key: &str) -> String {
    if path.is_empty() {
        key.into()
    } else {
        format!("{path}.{key}")
    }
}

fn article(word: &str) -> String {
    if word.starts_with(['a', 'e', 'i', 'o', 'u']) {
        format!("an {word}")
    } else {
        format!("a {word}")
    }
}

#[derive(Default, Clone, Copy)]
struct Text {
    required: bool,
    newlines: bool,
    uncounted: bool,
    non_empty: bool,
}

const REQUIRED: Text = Text {
    required: true,
    newlines: false,
    uncounted: false,
    non_empty: false,
};
const OPTIONAL: Text = Text {
    required: false,
    newlines: false,
    uncounted: false,
    non_empty: false,
};
const UNCOUNTED: Text = Text {
    required: false,
    newlines: false,
    uncounted: true,
    non_empty: false,
};

/// Collects refusals for one file, and what a widget adds up to.
#[derive(Default)]
struct Check {
    file: String,
    errors: Vec<String>,
    warnings: Vec<String>,
    dropped: usize,
    nodes: usize,
    text: usize,
    actions: usize,
    ids: IndexSet<String>,
    controls: Vec<Value>,
    keys: IndexSet<String>,
    timers: IndexSet<String>,
    too_many: bool,
    too_much_text: bool,
}

fn put(out: &mut Map<String, Value>, key: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        out.insert(key.into(), value.into());
    }
}

impl Check {
    fn new(file: impl Into<String>) -> Self {
        Self {
            file: file.into(),
            ..Self::default()
        }
    }

    fn fail(&mut self, path: &str, message: impl AsRef<str>) {
        let message = message.as_ref();
        if self.errors.len() < MAX_ERRORS {
            self.errors.push(if path.is_empty() {
                format!("{}: {message}", self.file)
            } else {
                format!("{}: {path}: {message}", self.file)
            });
        } else {
            self.dropped += 1;
        }
    }

    fn refused(&self) -> usize {
        self.errors.len() + self.dropped
    }

    fn into_errors(mut self) -> Vec<String> {
        if self.dropped > 0 {
            self.errors
                .push(format!("{}: and {} more", self.file, self.dropped));
        }
        self.errors
    }

    /// Refuses the properties of `obj` that are not in `allowed`.
    fn known(&mut self, obj: &Map<String, Value>, path: &str, allowed: &[&str], what: &str) {
        for key in obj.keys() {
            if allowed.contains(&key.as_str()) {
                continue;
            }
            let plain = !key.is_empty()
                && key.len() <= 40
                && key
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
            let name = if plain { key.as_str() } else { "?" };
            self.fail(
                &at(path, name),
                format!("unknown property ({what} may have: {})", allowed.join(", ")),
            );
        }
    }

    fn number(
        &mut self,
        obj: &Map<String, Value>,
        key: &str,
        path: &str,
        (min, max): (f64, f64),
        integer: bool,
        required: bool,
    ) -> Option<Value> {
        let what = if integer {
            "a whole number"
        } else {
            "a number"
        };
        let Some(v) = obj.get(key) else {
            if required {
                self.fail(
                    &at(path, key),
                    format!("missing; give {what} from {min} to {max}"),
                );
            }
            return None;
        };
        match (v, finite(v)) {
            (Value::Number(n), Some(x))
                if x >= min && x <= max && (!integer || x.fract() == 0.0) =>
            {
                Some(Value::Number(canonical_number(n)))
            }
            _ => {
                self.fail(
                    &at(path, key),
                    format!("must be {what} from {min} to {max}, got {}", show(Some(v))),
                );
                None
            }
        }
    }

    fn choice(
        &mut self,
        obj: &Map<String, Value>,
        key: &str,
        path: &str,
        allowed: &[&str],
    ) -> Option<String> {
        let v = obj.get(key)?;
        match v.as_str() {
            Some(s) if allowed.contains(&s) => Some(s.into()),
            _ => {
                self.fail(
                    &at(path, key),
                    format!(
                        "must be one of {}, got {}",
                        allowed.join(", "),
                        show(Some(v))
                    ),
                );
                None
            }
        }
    }

    /// A text property: cleaned, at most `max` characters, counted towards the widget's text.
    fn string(
        &mut self,
        obj: &Map<String, Value>,
        key: &str,
        path: &str,
        max: usize,
        opts: Text,
    ) -> Option<String> {
        let Some(v) = obj.get(key) else {
            if opts.required {
                self.fail(
                    &at(path, key),
                    format!("missing; give a text of at most {max} characters"),
                );
            }
            return None;
        };
        let Some(raw) = v.as_str() else {
            self.fail(
                &at(path, key),
                format!(
                    "must be a text of at most {max} characters, got {}",
                    show(Some(v))
                ),
            );
            return None;
        };
        let text = sanitize_text(raw, opts.newlines);
        let length = utf16_len(&text);
        if length > max {
            self.fail(
                &at(path, key),
                format!("is {length} characters; at most {max} are allowed"),
            );
            return None;
        }
        if opts.non_empty && text.trim().is_empty() {
            self.fail(&at(path, key), "must not be empty");
            return None;
        }
        if !opts.uncounted {
            self.text += length;
            if self.text > limits::WIDGET_TEXT_CHARS && !self.too_much_text {
                self.too_much_text = true;
                self.fail(
                    path,
                    format!(
                        "the widget's text adds up to more than {} characters; shorten it",
                        limits::WIDGET_TEXT_CHARS
                    ),
                );
            }
        }
        Some(text)
    }

    fn state_key(
        &mut self,
        obj: &Map<String, Value>,
        key: &str,
        path: &str,
        required: bool,
    ) -> Option<String> {
        let Some(v) = obj.get(key) else {
            if required {
                self.fail(
                    &at(path, key),
                    "missing; give a state key such as \"score\" or \"timer.remaining\"",
                );
            }
            return None;
        };
        match v.as_str() {
            Some(s) if is_state_key(s) => {
                self.keys.insert(s.into());
                Some(s.into())
            }
            _ => {
                self.fail(
                    &at(path, key),
                    format!(
                        "must be a state key: lower-case words of a-z, 0-9 and _ joined by dots, at most 4 words and {} characters, such as \"score.red\"; got {}",
                        limits::KEY_CHARS,
                        show(Some(v))
                    ),
                );
                None
            }
        }
    }

    fn timer_key(&mut self, obj: &Map<String, Value>, path: &str) -> Option<String> {
        let v = obj.get("key");
        match v.and_then(Value::as_str) {
            Some(s) if is_timer_key(s) => {
                self.timers.insert(s.into());
                for field in TIMER_FIELDS {
                    self.keys.insert(format!("{s}.{field}"));
                }
                Some(s.into())
            }
            _ => {
                let got = match v {
                    None => "missing".into(),
                    Some(v) => format!("got {}", show(Some(v))),
                };
                self.fail(
                    &format!("{path}.key"),
                    format!("{got}; a timer key is lower-case words of a-z, 0-9 and _ joined by dots, at most 3 words and {TIMER_KEY_CHARS} characters, such as \"timer\""),
                );
                None
            }
        }
    }
}

const COMMON: [&str; 3] = ["grow", "width", "height"];

fn node_props(kind: &str) -> &'static [&'static str] {
    match kind {
        "column" | "row" => &["children", "gap", "padding", "justify", "align"],
        "spacer" => &["size"],
        "label" => &["text"],
        "text" => &["text", "bind", "format", "style", "tone", "align", "lines"],
        "value" => &["text", "bind", "format", "style", "tone", "align"],
        "status" => &["bind", "on", "off", "on_text", "off_text"],
        "badge" => &["text", "bind", "format", "tone"],
        "progress" => &["bind", "max", "tone"],
        "button" => &["id", "label", "tone", "action"],
        "toggle" => &["id", "bind", "label", "action"],
        "slider" => &[
            "id", "bind", "min", "max", "step", "label", "format", "action",
        ],
        _ => &[],
    }
}

fn action_props(kind: &str) -> &'static [&'static str] {
    match kind {
        "timer.start" | "timer.reset" => &["key", "seconds"],
        "timer.pause" | "state.toggle" => &["key"],
        "state.set" => &["key", "value"],
        "state.add" => &["key", "value", "min", "max"],
        "prompt" => &["text"],
        "world.invoke" => &["op", "args"],
        _ => &[],
    }
}

fn check_action(c: &mut Check, raw: &Value, path: &str) -> Option<Value> {
    let Some(raw_obj) = raw.as_object() else {
        c.fail(
            path,
            format!(
                "must be an object with \"kind\", one of {}; got {}",
                ACTION_KINDS.join(", "),
                show(Some(raw))
            ),
        );
        return None;
    };
    let kind = match raw_obj.get("kind").and_then(Value::as_str) {
        Some(k) if ACTION_KINDS.contains(&k) => k,
        _ => {
            c.fail(
                &format!("{path}.kind"),
                format!(
                    "must be one of {}, got {}",
                    ACTION_KINDS.join(", "),
                    show(raw_obj.get("kind"))
                ),
            );
            return None;
        }
    };
    let before = c.refused();
    let mut allowed = vec!["kind"];
    allowed.extend_from_slice(action_props(kind));
    c.known(
        raw_obj,
        path,
        &allowed,
        &format!("{} action", article(kind)),
    );
    let mut out = Map::new();
    out.insert("kind".into(), kind.into());
    match kind {
        "timer.start" | "timer.pause" | "timer.reset" => {
            put(&mut out, "key", c.timer_key(raw_obj, path));
            if kind != "timer.pause" {
                let seconds = c.number(
                    raw_obj,
                    "seconds",
                    path,
                    (1.0, limits::TIMER_SECONDS as f64),
                    true,
                    false,
                );
                put(&mut out, "seconds", seconds);
            }
        }
        "state.set" => {
            put(&mut out, "key", c.state_key(raw_obj, "key", path, true));
            match raw_obj.get("value") {
                Some(Value::String(_)) => {
                    let value = c.string(
                        raw_obj,
                        "value",
                        path,
                        limits::STATE_STRING_CHARS,
                        UNCOUNTED,
                    );
                    put(&mut out, "value", value);
                }
                Some(v) if is_scalar(v) => {
                    out.insert("value".into(), canonical(v));
                }
                v => c.fail(
                    &format!("{path}.value"),
                    format!(
                        "must be a number, a text of at most {} characters, true or false; got {}",
                        limits::STATE_STRING_CHARS,
                        show(v)
                    ),
                ),
            }
        }
        "state.add" => {
            put(&mut out, "key", c.state_key(raw_obj, "key", path, true));
            match raw_obj.get("value") {
                Some(v) if finite(v).is_some() => {
                    out.insert("value".into(), canonical(v));
                }
                v => c.fail(
                    &format!("{path}.value"),
                    format!("must be a number (negative subtracts), got {}", show(v)),
                ),
            }
            for bound in ["min", "max"] {
                let Some(v) = raw_obj.get(bound) else {
                    continue;
                };
                if finite(v).is_some() {
                    out.insert(bound.into(), canonical(v));
                } else {
                    c.fail(
                        &format!("{path}.{bound}"),
                        format!("must be a number, got {}", show(Some(v))),
                    );
                }
            }
            if let (Some(min), Some(max)) = (out.get("min"), out.get("max"))
                && finite(min) > finite(max)
            {
                let message =
                    format!("is {min}, above max {max}; min must not be greater than max");
                c.fail(&format!("{path}.min"), message);
            }
        }
        "state.toggle" => put(&mut out, "key", c.state_key(raw_obj, "key", path, true)),
        "prompt" => {
            let opts = Text {
                required: true,
                newlines: true,
                uncounted: true,
                non_empty: true,
            };
            let text = c.string(raw_obj, "text", path, limits::PROMPT_CHARS, opts);
            put(&mut out, "text", text);
        }
        "world.invoke" => {
            match raw_obj.get("op").and_then(Value::as_str) {
                Some(op) if WORLD_OPS.contains(&op) => {
                    out.insert("op".into(), op.into());
                }
                _ => c.fail(
                    &format!("{path}.op"),
                    format!(
                        "must be one of {}, got {}",
                        WORLD_OPS.join(", "),
                        show(raw_obj.get("op"))
                    ),
                ),
            }
            match raw_obj.get("args") {
                Some(args @ Value::Object(_)) => match json_bytes(args) {
                    None => c.fail(&format!("{path}.args"), "is nested too deeply to be sent"),
                    Some(bytes) if bytes > limits::INVOKE_ARGS_BYTES => c.fail(
                        &format!("{path}.args"),
                        format!(
                            "is {bytes} bytes as JSON; at most {} are allowed",
                            limits::INVOKE_ARGS_BYTES
                        ),
                    ),
                    Some(_) => {
                        out.insert("args".into(), canonical(args));
                    }
                },
                args => c.fail(
                    &format!("{path}.args"),
                    format!(
                        "must be an object: the arguments of the op, as the world_* tool takes them; got {}",
                        show(args)
                    ),
                ),
            }
        }
        _ => {}
    }
    (c.refused() == before).then(|| Value::Object(out))
}

fn check_node(c: &mut Check, raw: &Value, path: &str, depth: usize) -> Option<Value> {
    let Some(raw_obj) = raw.as_object() else {
        c.fail(
            path,
            format!(
                "must be a node: an object with \"type\", one of {}; got {}",
                NODE_TYPES.join(", "),
                show(Some(raw))
            ),
        );
        return None;
    };
    c.nodes += 1;
    if c.nodes > limits::WIDGET_NODES {
        if !c.too_many {
            c.fail(
                path,
                format!(
                    "the widget has more than {} nodes; split it into two widgets",
                    limits::WIDGET_NODES
                ),
            );
        }
        c.too_many = true;
        return None;
    }
    let type_path = format!("{path}.type");
    let kind = match raw_obj.get("type").and_then(Value::as_str) {
        Some(k) if NODE_TYPES.contains(&k) => k,
        Some(k) if RESERVED_TYPES.contains(&k) => {
            c.fail(
                &type_path,
                format!(
                    "\"{k}\" is reserved for later and not available in v1; use one of {}",
                    NODE_TYPES.join(", ")
                ),
            );
            return None;
        }
        _ => {
            c.fail(
                &type_path,
                format!(
                    "must be one of {}, got {}",
                    NODE_TYPES.join(", "),
                    show(raw_obj.get("type"))
                ),
            );
            return None;
        }
    };
    let props = node_props(kind);
    let control = matches!(kind, "button" | "toggle" | "slider");
    let mut allowed = vec!["type"];
    allowed.extend_from_slice(props);
    allowed.extend_from_slice(&COMMON);
    c.known(raw_obj, path, &allowed, &article(kind));
    let mut out = Map::new();
    out.insert("type".into(), kind.into());

    if control {
        let id = raw_obj.get("id");
        match id.and_then(Value::as_str) {
            Some(s) if is_id(s) => {
                if c.ids.insert(s.into()) {
                    out.insert("id".into(), s.into());
                } else {
                    c.fail(
                        &format!("{path}.id"),
                        format!(
                            "\"{s}\" is used twice in this widget; every control needs its own id"
                        ),
                    );
                }
            }
            _ => {
                let got = match id {
                    None => format!("missing; {} needs an id", article(kind)),
                    Some(v) => format!("got {}", show(Some(v))),
                };
                c.fail(
                    &format!("{path}.id"),
                    format!("{got}: a lower-case letter, then up to 31 of a-z, 0-9, _ and -, such as \"start\""),
                );
            }
        }
    }

    let has_text = props.contains(&"text") && raw_obj.contains_key("text");
    let has_bind = props.contains(&"bind") && raw_obj.contains_key("bind");
    if matches!(kind, "text" | "value" | "badge") {
        if has_text && has_bind {
            c.fail(
                path,
                "has both \"text\" and \"bind\"; give one: \"text\" for fixed words, \"bind\" for a state value",
            );
        } else if !has_text && !has_bind {
            c.fail(
                path,
                format!(
                    "{} needs \"text\" (fixed words) or \"bind\" (a state key)",
                    article(kind)
                ),
            );
        }
    }

    match kind {
        "column" | "row" => {
            let children_path = format!("{path}.children");
            let mut list = Vec::new();
            match raw_obj.get("children") {
                Some(Value::Array(children)) if children.len() > limits::CHILDREN => c.fail(
                    &children_path,
                    format!(
                        "has {} nodes; at most {} are allowed: group some in a row or column",
                        children.len(),
                        limits::CHILDREN
                    ),
                ),
                Some(Value::Array(children))
                    if !children.is_empty() && depth >= limits::WIDGET_DEPTH =>
                {
                    c.fail(
                        &children_path,
                        format!(
                            "is nested more than {} deep; flatten the widget",
                            limits::WIDGET_DEPTH
                        ),
                    );
                }
                Some(Value::Array(children)) => {
                    for (i, child) in children.iter().enumerate() {
                        let child =
                            check_node(c, child, &format!("{path}.children[{i}]"), depth + 1);
                        list.extend(child);
                        if c.too_many {
                            break;
                        }
                    }
                }
                other => {
                    let got = match other {
                        None => "missing".into(),
                        Some(v) => format!("got {}", show(Some(v))),
                    };
                    c.fail(
                        &children_path,
                        format!(
                            "{got}; give a list of at most {} nodes (it may be empty)",
                            limits::CHILDREN
                        ),
                    );
                }
            }
            out.insert("children".into(), Value::Array(list));
            let gap = c.number(raw_obj, "gap", path, (0.0, 64.0), false, false);
            put(&mut out, "gap", gap);
            let padding = c.number(raw_obj, "padding", path, (0.0, 64.0), false, false);
            put(&mut out, "padding", padding);
            let justify = c.choice(
                raw_obj,
                "justify",
                path,
                &["start", "center", "between", "end"],
            );
            put(&mut out, "justify", justify);
            let align = c.choice(
                raw_obj,
                "align",
                path,
                &["start", "center", "end", "stretch"],
            );
            put(&mut out, "align", align);
        }
        "spacer" => {
            let size = c.number(raw_obj, "size", path, (0.0, 256.0), false, false);
            put(&mut out, "size", size);
        }
        "label" => {
            let text = c.string(raw_obj, "text", path, limits::TEXT_CHARS, REQUIRED);
            put(&mut out, "text", text);
        }
        "text" | "value" | "badge" => {
            if has_text {
                let opts = Text {
                    newlines: kind == "text",
                    ..OPTIONAL
                };
                let text = c.string(raw_obj, "text", path, limits::TEXT_CHARS, opts);
                put(&mut out, "text", text);
            }
            if has_bind {
                put(&mut out, "bind", c.state_key(raw_obj, "bind", path, false));
            }
            put(
                &mut out,
                "format",
                c.choice(raw_obj, "format", path, &FORMATS),
            );
            if kind == "text" {
                let style = c.choice(
                    raw_obj,
                    "style",
                    path,
                    &["body", "title", "label", "display"],
                );
                put(&mut out, "style", style);
            }
            if kind == "value" {
                let style = c.choice(raw_obj, "style", path, &["display", "title"]);
                put(&mut out, "style", style);
            }
            put(&mut out, "tone", c.choice(raw_obj, "tone", path, &TONES));
            if kind != "badge" {
                let align = c.choice(raw_obj, "align", path, &["start", "center", "end"]);
                put(&mut out, "align", align);
            }
            if kind == "text" {
                let lines = c.number(raw_obj, "lines", path, (1.0, 8.0), true, false);
                put(&mut out, "lines", lines);
            }
        }
        "status" => {
            put(&mut out, "bind", c.state_key(raw_obj, "bind", path, true));
            put(&mut out, "on", c.choice(raw_obj, "on", path, &TONES));
            put(&mut out, "off", c.choice(raw_obj, "off", path, &TONES));
            let on = c.string(raw_obj, "on_text", path, limits::TEXT_CHARS, OPTIONAL);
            put(&mut out, "on_text", on);
            let off = c.string(raw_obj, "off_text", path, limits::TEXT_CHARS, OPTIONAL);
            put(&mut out, "off_text", off);
        }
        "progress" => {
            put(&mut out, "bind", c.state_key(raw_obj, "bind", path, true));
            match raw_obj.get("max") {
                Some(Value::Object(max)) => {
                    let max_path = format!("{path}.max");
                    c.known(max, &max_path, &["bind"], "a bound max");
                    if let Some(key) = c.state_key(max, "bind", &max_path, true) {
                        let mut bound = Map::new();
                        bound.insert("bind".into(), key.into());
                        out.insert("max".into(), bound.into());
                    }
                }
                Some(v) if finite(v).is_some_and(|x| x > 0.0) => {
                    out.insert("max".into(), canonical(v));
                }
                Some(v) => c.fail(
                    &format!("{path}.max"),
                    format!(
                        "must be a number above 0 or {{ \"bind\": state key }}, got {}",
                        show(Some(v))
                    ),
                ),
                None => {}
            }
            put(&mut out, "tone", c.choice(raw_obj, "tone", path, &TONES));
        }
        "button" => {
            let label = c.string(raw_obj, "label", path, limits::BUTTON_LABEL_CHARS, REQUIRED);
            put(&mut out, "label", label);
            let tone = c.choice(raw_obj, "tone", path, &["default", "primary", "danger"]);
            put(&mut out, "tone", tone);
            if !raw_obj.contains_key("action") {
                c.fail(
                    &format!("{path}.action"),
                    format!(
                        "missing; a button needs an action: an object with \"kind\", one of {}",
                        ACTION_KINDS.join(", ")
                    ),
                );
            }
        }
        "toggle" => {
            put(&mut out, "bind", c.state_key(raw_obj, "bind", path, true));
            let label = c.string(
                raw_obj,
                "label",
                path,
                limits::CONTROL_LABEL_CHARS,
                OPTIONAL,
            );
            put(&mut out, "label", label);
        }
        "slider" => {
            put(&mut out, "bind", c.state_key(raw_obj, "bind", path, true));
            let min = c.number(raw_obj, "min", path, (-1e9, 1e9), false, true);
            let max = c.number(raw_obj, "max", path, (-1e9, 1e9), false, true);
            put(&mut out, "min", min.clone());
            put(&mut out, "max", max.clone());
            if let (Some(min), Some(max)) = (&min, &max)
                && finite(min) >= finite(max)
            {
                c.fail(
                    &format!("{path}.min"),
                    format!("is {min}, not below max {max}; min must be less than max"),
                );
            }
            let step = raw_obj.get("step");
            match step {
                Some(v) if finite(v).is_some_and(|x| x > 0.0 && x <= 2e9) => {
                    out.insert("step".into(), canonical(v));
                }
                _ => {
                    let got = match step {
                        None => "missing".into(),
                        Some(v) => format!("got {}", show(Some(v))),
                    };
                    c.fail(
                        &format!("{path}.step"),
                        format!("{got}; give a number above 0, such as 1"),
                    );
                }
            }
            let label = c.string(
                raw_obj,
                "label",
                path,
                limits::CONTROL_LABEL_CHARS,
                OPTIONAL,
            );
            put(&mut out, "label", label);
            put(
                &mut out,
                "format",
                c.choice(raw_obj, "format", path, &FORMATS),
            );
        }
        _ => {}
    }

    if control && let Some(raw_action) = raw_obj.get("action") {
        let action = check_action(c, raw_action, &format!("{path}.action"));
        if let Some(action) = action {
            out.insert("action".into(), action);
            c.actions += 1;
        }
    }
    let grow = c.number(raw_obj, "grow", path, (0.0, 8.0), false, false);
    put(&mut out, "grow", grow);
    let width = c.number(raw_obj, "width", path, (8.0, 1000.0), false, false);
    put(&mut out, "width", width);
    let height = c.number(raw_obj, "height", path, (8.0, 1000.0), false, false);
    put(&mut out, "height", height);
    let out = Value::Object(out);
    if control {
        c.controls.push(out.clone());
    }
    Some(out)
}

/// Checks one widget file. `id` is its name without `.json`.
pub fn validate_widget(id: &str, json: &Value) -> Result<ValidWidget, Vec<String>> {
    let mut c = Check::new(format!(
        "widgets/{}.json",
        utf16_prefix(&sanitize_text(id, false), 64)
    ));
    if !is_id(id) {
        c.fail("", "the file name must be <id>.json, where id is a lower-case letter and then up to 31 of a-z, 0-9, _ and -, such as timer.json");
        return Err(c.into_errors());
    }
    let Some(obj) = json.as_object() else {
        c.fail("", format!("must be an object such as {{ \"title\": \"…\", \"root\": {{ \"type\": \"column\", \"children\": [] }} }}; got {}", show(Some(json))));
        return Err(c.into_errors());
    };
    match json_bytes(json) {
        None => {
            c.fail("", "is nested too deeply");
            return Err(c.into_errors());
        }
        Some(bytes) if bytes > limits::FILE_BYTES => {
            c.fail(
                "",
                format!(
                    "is {bytes} bytes; a widget file may be at most {}",
                    limits::FILE_BYTES
                ),
            );
            return Err(c.into_errors());
        }
        Some(_) => {}
    }
    c.known(obj, "", &["title", "defaults", "root"], "a widget file");
    let title = c.string(obj, "title", "", limits::TITLE_CHARS, UNCOUNTED);

    let mut defaults = IndexMap::new();
    match obj.get("defaults") {
        None => {}
        Some(Value::Object(raw)) if raw.len() > limits::STATE_KEYS => c.fail(
            "defaults",
            format!(
                "has {} keys; the state holds at most {}",
                raw.len(),
                limits::STATE_KEYS
            ),
        ),
        Some(Value::Object(raw)) => {
            for (key, value) in raw {
                if !is_state_key(key) {
                    let shown = show(Some(&Value::from(key.as_str())));
                    c.fail("defaults", format!("{shown} is not a state key: lower-case words of a-z, 0-9 and _ joined by dots, at most 4 words and {} characters", limits::KEY_CHARS));
                } else if let Value::String(text) = value {
                    let text = sanitize_text(text, false);
                    let length = utf16_len(&text);
                    if length > limits::STATE_STRING_CHARS {
                        c.fail(
                            &format!("defaults.{key}"),
                            format!(
                                "is {length} characters; a state text may be at most {}",
                                limits::STATE_STRING_CHARS
                            ),
                        );
                    } else {
                        defaults.insert(key.clone(), Value::from(text));
                    }
                } else if is_scalar(value) {
                    defaults.insert(key.clone(), canonical(value));
                } else {
                    c.fail(
                        &format!("defaults.{key}"),
                        format!(
                            "must be a number, a text, true or false; got {}",
                            show(Some(value))
                        ),
                    );
                }
                c.keys.insert(key.clone());
            }
        }
        Some(other) => c.fail(
            "defaults",
            format!(
                "must be an object from state keys to values, such as {{ \"score\": 0 }}; got {}",
                show(Some(other))
            ),
        ),
    }

    let root = match obj.get("root") {
        None => {
            c.fail("root", "missing; give the widget's top node, such as { \"type\": \"column\", \"children\": [] }");
            None
        }
        Some(raw) => check_node(&mut c, raw, "root", 1),
    };

    match root {
        Some(root) if c.errors.is_empty() => {
            let mut widget = Map::new();
            widget.insert("id".into(), id.into());
            put(&mut widget, "title", title.clone());
            widget.insert("root".into(), root);
            Ok(ValidWidget {
                id: id.into(),
                title,
                widget: widget.into(),
                defaults,
                controls: c.controls,
                nodes: c.nodes,
                actions: c.actions,
                keys: c.keys,
                timers: c.timers,
                warnings: c.warnings,
            })
        }
        _ => Err(c.into_errors()),
    }
}

/// Checks the layout file. Whether its ids name widgets is for [`crate::compose`] to say.
pub fn validate_layout(json: &Value) -> Result<Layout, Vec<String>> {
    let mut c = Check::new("layout.json");
    let Some(obj) = json.as_object() else {
        c.fail(
            "",
            format!(
                "must be an object such as {{ \"rows\": [[\"timer\", \"score\"]] }}; got {}",
                show(Some(json))
            ),
        );
        return Err(c.into_errors());
    };
    match json_bytes(json) {
        None => {
            c.fail("", "is nested too deeply");
            return Err(c.into_errors());
        }
        Some(bytes) if bytes > limits::FILE_BYTES => {
            c.fail(
                "",
                format!(
                    "is {bytes} bytes; the layout file may be at most {}",
                    limits::FILE_BYTES
                ),
            );
            return Err(c.into_errors());
        }
        Some(_) => {}
    }
    c.known(
        obj,
        "",
        &["title", "gap", "padding", "rows"],
        "the layout file",
    );
    let title = c.string(obj, "title", "", limits::TITLE_CHARS, UNCOUNTED);
    let gap = c.number(obj, "gap", "", (0.0, 64.0), false, false);
    let padding = c.number(obj, "padding", "", (0.0, 64.0), false, false);
    let mut rows = Vec::new();
    let shape = format!(
        "a list of 1 to {} rows, each a list of 1 to {} widget ids, such as [[\"timer\", \"score\"], [\"sounds\"]]",
        limits::LAYOUT_ROWS,
        limits::LAYOUT_ROW_WIDGETS
    );
    match obj.get("rows") {
        Some(Value::Array(raw)) if !raw.is_empty() && raw.len() <= limits::LAYOUT_ROWS => {
            let mut seen = IndexSet::new();
            for (r, row) in raw.iter().enumerate() {
                let row_path = format!("rows[{r}]");
                let row = match row {
                    Value::Array(row)
                        if !row.is_empty() && row.len() <= limits::LAYOUT_ROW_WIDGETS =>
                    {
                        row
                    }
                    other => {
                        let got = match other {
                            Value::Array(row) => format!("has {} ids", row.len()),
                            other => format!("got {}", show(Some(other))),
                        };
                        c.fail(
                            &row_path,
                            format!(
                                "{got}; a row is a list of 1 to {} widget ids",
                                limits::LAYOUT_ROW_WIDGETS
                            ),
                        );
                        continue;
                    }
                };
                let mut ids = Vec::new();
                for (i, id) in row.iter().enumerate() {
                    let id_path = format!("rows[{r}][{i}]");
                    match id.as_str() {
                        Some(s) if is_id(s) => {
                            if seen.insert(s.to_owned()) {
                                ids.push(s.to_owned());
                            } else {
                                c.fail(&id_path, format!("\"{s}\" is named twice; a widget can be shown once"));
                            }
                        }
                        _ => c.fail(
                            &id_path,
                            format!(
                                "must be a widget id (the name of a file in widgets/ without .json), got {}",
                                show(Some(id))
                            ),
                        ),
                    }
                }
                rows.push(ids);
            }
        }
        other => {
            let got = match other {
                None => "missing".into(),
                Some(Value::Array(raw)) => format!("has {} rows", raw.len()),
                Some(v) => format!("got {}", show(Some(v))),
            };
            c.fail("rows", format!("{got}; give {shape}"));
        }
    }
    if !c.errors.is_empty() {
        return Err(c.into_errors());
    }
    Ok(Layout {
        title,
        gap: gap.unwrap_or_else(|| 16.into()),
        padding: padding.unwrap_or_else(|| 24.into()),
        rows,
    })
}
