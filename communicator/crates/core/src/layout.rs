//! The widget grid: columns, each an ordered list of widgets, plus a version number. It is config.json's `layout`
//! key. A widget that is not in it is off, so its sources are not read.

use serde_json::Value;

use crate::layout_edit::is_repeatable;
use crate::metric::WidgetType as W;

/// Most columns (8 × 512 px is already twice the 2048 cap).
pub const MAX_COLUMNS: usize = 8;
pub const MAX_WIDGETS_PER_COLUMN: usize = 16;
/// Most process rows a CPU / RAM items widget may show.
pub const MAX_LIST_ITEMS: u32 = 50;
pub const DEFAULT_LIST_ITEMS: u32 = 15;

/// One widget in the grid, with its own settings. Settings a type does not use keep their defaults.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Widget {
    pub kind: W,
    /// The short card ([`has_compact_view`] types only).
    pub compact: bool,
    /// CPU / RAM items: rows shown.
    pub max_items: u32,
    /// CPU / RAM items: one row per process name.
    pub sum_same_name: bool,
    /// CPU / RAM items: processes matching hide_rules.json left out.
    pub hide_system: bool,
}

impl Widget {
    pub fn new(kind: W) -> Self {
        Self { kind, compact: true, max_items: DEFAULT_LIST_ITEMS, sum_same_name: false, hide_system: false }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Layout {
    /// Bumped on every applied edit; the editor's compare-and-set checks it.
    pub version: u32,
    pub columns: Vec<Vec<Widget>>,
}

pub fn has_compact_view(kind: W) -> bool {
    matches!(kind, W::Frame | W::Cpu | W::Power | W::Battery | W::Temp | W::Network | W::General)
}

/// What a layout without `compact` means.
pub fn compact_when_missing(kind: W) -> bool {
    !matches!(kind, W::Battery | W::Temp)
}

pub fn is_process_list(kind: W) -> bool {
    matches!(kind, W::CpuItems | W::RamItems)
}

/// Cards drawn in the frame-perf-redux fork's look.
pub fn is_redux_card(kind: W) -> bool {
    matches!(kind, W::Overview | W::Memory | W::LinkAudio | W::PowerBattery)
}

/// The keys saved layouts use. The Redux cards keep the fork's, so its layouts load.
const KEYS: [(W, &str); 16] = [
    (W::Frame, "frame"),
    (W::Cpu, "cpu"),
    (W::GpuRam, "gpu_ram"),
    (W::Power, "power"),
    (W::Battery, "battery"),
    (W::Temp, "temp"),
    (W::CpuItems, "cpu_items"),
    (W::RamItems, "ram_items"),
    (W::Network, "network"),
    (W::General, "general"),
    (W::Classic, "classic"),
    (W::Overview, "overview"),
    (W::Memory, "memory"),
    (W::LinkAudio, "link_audio"),
    (W::PowerBattery, "power_battery"),
    (W::Lobby, "lobby"),
];

/// `None` for [`W::None`] and reserved types.
pub fn widget_key(kind: W) -> Option<&'static str> {
    KEYS.iter().find(|(k, _)| *k == kind).map(|(_, key)| *key)
}

pub fn parse_widget_key(key: &str) -> Option<W> {
    KEYS.iter().find(|(_, k)| *k == key).map(|(kind, _)| *kind)
}

fn column(kinds: &[W]) -> Vec<Widget> {
    kinds.iter().map(|&k| Widget::new(k)).collect()
}

/// The first-run layout: the fixed panel, with the lobby under it.
pub fn default_layout() -> Layout {
    Layout { version: 1, columns: vec![column(&[W::Classic, W::Lobby])] }
}

/// Two columns of cards showing what the fixed panel shows: graphs on the left, text rows on the right.
pub fn card_layout() -> Layout {
    Layout {
        version: 1,
        columns: vec![
            column(&[W::Frame, W::Power, W::Temp, W::Cpu]),
            column(&[W::GpuRam, W::Network, W::Battery, W::General, W::Lobby]),
        ],
    }
}

/// The frame-perf-redux fork's layout (without its Streaming card, which needs a PC helper).
pub fn redux_layout() -> Layout {
    Layout { version: 1, columns: vec![column(&[W::Overview, W::Memory, W::LinkAudio, W::PowerBattery, W::Lobby])] }
}

/// A built-in layout: the Profiles page's buttons and `--preset`.
pub struct Preset {
    pub key: &'static str,
    pub build: fn() -> Layout,
}

/// In button order.
pub const PRESETS: [Preset; 3] = [
    Preset { key: "classic", build: default_layout },
    Preset { key: "cards", build: card_layout },
    Preset { key: "redux", build: redux_layout },
];

pub fn find_preset(key: &str) -> Option<&'static Preset> {
    PRESETS.iter().find(|p| p.key == key)
}

/// The first preset with the same widgets (the version is not compared).
pub fn matching_preset(layout: &Layout) -> Option<&'static Preset> {
    PRESETS.iter().find(|p| layout.same_widgets(&(p.build)()))
}

impl Layout {
    pub fn same_widgets(&self, other: &Layout) -> bool {
        self.columns == other.columns
    }

    pub fn widgets(&self) -> impl Iterator<Item = &Widget> {
        self.columns.iter().flatten()
    }

    /// Each widget with whether its card is compact, for the scheduler.
    pub fn enabled(&self) -> Vec<(W, bool)> {
        self.widgets().map(|w| (w.kind, has_compact_view(w.kind) && w.compact)).collect()
    }

    /// `indent` is the spaces before each line after the first; 0 writes one line.
    pub fn to_json(&self, indent: usize) -> String {
        let pretty = indent > 0;
        let pad = " ".repeat(indent);
        let (nl, sp) = if pretty { ("\n", " ") } else { ("", "") };
        let in1 = if pretty { format!("{pad}  ") } else { String::new() };
        let in2 = if pretty { format!("{pad}    ") } else { String::new() };
        let mut out = format!("{{{nl}{in1}\"version\":{sp}{},{nl}{in1}\"columns\":{sp}[", self.version);
        for (c, widgets) in self.columns.iter().enumerate() {
            out.push_str(if c > 0 { "," } else { "" });
            out.push_str(&format!("{nl}{in2}["));
            let mut first = true;
            for w in widgets {
                let Some(key) = widget_key(w.kind) else { continue };
                let comma = if first { "" } else { "," };
                first = false;
                out.push_str(&format!("{comma}{sp}{{{sp}\"type\":{sp}\"{key}\""));
                // Only when it differs from what a missing key means.
                if has_compact_view(w.kind) && w.compact != compact_when_missing(w.kind) {
                    out.push_str(&format!(",{sp}\"compact\":{sp}{}", w.compact));
                }
                if is_process_list(w.kind) {
                    out.push_str(&format!(",{sp}\"max_items\":{sp}{}", w.max_items));
                    if w.sum_same_name {
                        out.push_str(&format!(",{sp}\"sum_same_name\":{sp}true"));
                    }
                    if w.hide_system {
                        out.push_str(&format!(",{sp}\"hide_system\":{sp}true"));
                    }
                }
                out.push_str(&format!("{sp}}}"));
            }
            out.push_str(if widgets.is_empty() { "" } else { sp });
            out.push(']');
        }
        out.push_str(&format!("{nl}{in1}]{nl}{pad}}}"));
        out
    }

    /// Reads what [`Layout::to_json`] writes. Unknown widgets and keys are skipped and settings out of range clamped,
    /// each with a warning. A layout that listed widgets but kept none becomes the default; one that listed none (every
    /// card removed in the editor) stays empty.
    pub fn from_json(value: &Value, warnings: &mut Vec<String>) -> Result<Layout, String> {
        let Some(object) = value.as_object() else {
            return Err("layout must be { \"version\": N, \"columns\": [...] }".into());
        };
        let Some(columns) = object.get("columns").and_then(Value::as_array) else {
            return Err("layout.columns must be an array of columns".into());
        };
        let mut layout = Layout { version: 1, columns: Vec::new() };
        if let Some(version) = object.get("version") {
            match version.as_f64().filter(|v| (1.0..=f64::from(u32::MAX)).contains(v)) {
                Some(v) => layout.version = v as u32,
                None => warnings.push("layout.version must be a whole number >= 1, using 1".into()),
            }
        }
        for key in object.keys().filter(|k| *k != "version" && *k != "columns") {
            warnings.push(format!("unknown key: layout.{key}"));
        }
        let mut seen = Vec::new();
        let mut listed = false;
        for (c, column) in columns.iter().enumerate() {
            let at = format!("layout.columns[{c}]");
            if layout.columns.len() >= MAX_COLUMNS {
                warnings.push(format!("{at}: more than {MAX_COLUMNS} columns, the rest are skipped"));
                break;
            }
            let Some(items) = column.as_array() else {
                warnings.push(format!("{at} must be an array of widgets, skipped"));
                continue;
            };
            listed |= !items.is_empty();
            let widgets = read_column(items, &at, &mut seen, warnings);
            if widgets.is_empty() {
                warnings.push(format!("{at} has no widgets, dropped"));
                continue;
            }
            layout.columns.push(widgets);
        }
        if layout.columns.is_empty() && listed {
            warnings.push("layout has no usable widgets: using the default layout".into());
            layout.columns = default_layout().columns;
        }
        Ok(layout)
    }

    pub fn parse(text: &str, warnings: &mut Vec<String>) -> Result<Layout, String> {
        let value: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
        Self::from_json(&value, warnings)
    }
}

fn read_column(items: &[Value], at: &str, seen: &mut Vec<W>, warnings: &mut Vec<String>) -> Vec<Widget> {
    let mut widgets = Vec::new();
    for (i, item) in items.iter().enumerate() {
        let at = format!("{at}[{i}]");
        if widgets.len() >= MAX_WIDGETS_PER_COLUMN {
            warnings
                .push(format!("{at}: more than {MAX_WIDGETS_PER_COLUMN} widgets in one column, the rest are skipped"));
            break;
        }
        let name = item.get("type").and_then(Value::as_str);
        let Some(kind) = name.and_then(parse_widget_key) else {
            let named = name.map_or(String::new(), |n| format!(" \"{n}\""));
            warnings.push(format!("{at}: unknown widget{named}, skipped"));
            continue;
        };
        if !is_repeatable(kind) && seen.contains(&kind) {
            warnings.push(format!("{at}: a second \"{}\", skipped", name.unwrap_or_default()));
            continue;
        }
        seen.push(kind);
        widgets.push(read_widget(kind, item, &at, warnings));
    }
    widgets
}

fn read_widget(kind: W, item: &Value, at: &str, warnings: &mut Vec<String>) -> Widget {
    let mut widget = Widget::new(kind);
    widget.compact = compact_when_missing(kind);
    for (key, value) in item.as_object().into_iter().flatten() {
        let flag = |field: &mut bool, warnings: &mut Vec<String>| match value.as_bool() {
            Some(v) => *field = v,
            None => warnings.push(format!("{at}.{key} must be true or false")),
        };
        match key.as_str() {
            "type" => {}
            "compact" if has_compact_view(kind) => flag(&mut widget.compact, warnings),
            "sum_same_name" if is_process_list(kind) => flag(&mut widget.sum_same_name, warnings),
            "hide_system" if is_process_list(kind) => flag(&mut widget.hide_system, warnings),
            "max_items" if is_process_list(kind) => match value.as_f64() {
                Some(n) => {
                    let clamped = n.round().clamp(1.0, f64::from(MAX_LIST_ITEMS));
                    if clamped != n {
                        warnings.push(format!("{at}.max_items clamped to {clamped}"));
                    }
                    widget.max_items = clamped as u32;
                }
                None => warnings.push(format!("{at}.max_items must be a number")),
            },
            _ => warnings.push(format!("{at}: unknown key {key} for {}", widget_key(kind).unwrap_or_default())),
        }
    }
    widget
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> (Layout, Vec<String>) {
        let mut warnings = Vec::new();
        (Layout::parse(text, &mut warnings).unwrap(), warnings)
    }

    #[test]
    fn every_preset_reads_back_as_it_was_written() {
        for preset in &PRESETS {
            let mut layout = (preset.build)();
            layout.columns[0].push(Widget { max_items: 7, hide_system: true, ..Widget::new(W::CpuItems) });
            for indent in [0, 2] {
                let (read, warnings) = parse(&layout.to_json(indent));
                assert_eq!(read, layout);
                assert!(warnings.is_empty(), "{warnings:?}");
            }
        }
        assert_eq!(matching_preset(&redux_layout()).unwrap().key, "redux");
    }

    #[test]
    fn what_cannot_be_used_is_skipped_or_clamped_with_a_warning() {
        let (layout, warnings) = parse(
            r#"{"version":3,"columns":[[{"type":"nope"},{"type":"temp"},{"type":"temp"},
               {"type":"cpu_items","max_items":999}],[]]}"#,
        );
        assert_eq!(layout.version, 3);
        assert_eq!(layout.columns.len(), 1);
        assert!(!layout.columns[0][0].compact);
        assert_eq!(layout.columns[0][1].max_items, MAX_LIST_ITEMS);
        assert_eq!(warnings.len(), 4, "{warnings:?}");
    }

    #[test]
    fn an_emptied_layout_stays_empty_and_a_broken_one_becomes_the_default() {
        assert!(parse(r#"{"columns":[]}"#).0.columns.is_empty());
        assert_eq!(parse(r#"{"columns":[[{"type":"nope"}]]}"#).0.columns, default_layout().columns);
        assert!(Layout::parse("[]", &mut Vec::new()).is_err());
    }
}
