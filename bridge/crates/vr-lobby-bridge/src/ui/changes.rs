//! What the agent's turns did to the panel, for the player's Keep and Undo.
//!
//! Before a turn the panel's documents are copied; after it the copy is compared with what is
//! there. Undo puts the copy back. The copy is written beside the panel, so that a pending change
//! outlives the bridge.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use vr_lobby_agent_ui::{canonical, is_id};
use vr_lobby_bridge_proto::v2_page::{Change, ChangeEntry, ChangeKind, ChangeWhat};

/// A panel's documents by path: `layout.json` and `widgets/<id>.json`.
pub type Files = BTreeMap<String, Value>;

const MAX_CHANGES: usize = 32;
const LABEL_CHARS: usize = 80;

const KINDS: [(ChangeKind, &str); 3] = [
    (ChangeKind::Added, "added"),
    (ChangeKind::Updated, "updated"),
    (ChangeKind::Removed, "removed"),
];

fn entry(kind: ChangeKind, what: ChangeWhat, id: Option<&str>) -> ChangeEntry {
    ChangeEntry {
        kind,
        what,
        id: id.map(Into::into),
    }
}

/// The entries and the label of what differs; `None` when nothing does.
pub fn describe(before: &Files, after: &Files) -> Option<Change> {
    let mut paths: Vec<(&String, ChangeKind)> = Vec::new();
    for (path, old) in before {
        match after.get(path) {
            None => paths.push((path, ChangeKind::Removed)),
            Some(new) if canonical(new) != canonical(old) => {
                paths.push((path, ChangeKind::Updated));
            }
            Some(_) => {}
        }
    }
    for path in after.keys().filter(|p| !before.contains_key(*p)) {
        paths.push((path, ChangeKind::Added));
    }
    if paths.is_empty() {
        return None;
    }
    paths.sort_by(|a, b| a.0.cmp(b.0));

    let mut widgets = Vec::new();
    let mut layout = None;
    for (path, kind) in paths {
        let id = path
            .strip_prefix("widgets/")
            .and_then(|p| p.strip_suffix(".json"));
        match id {
            Some(id) if is_id(id) => widgets.push((id, kind)),
            _ => layout = Some(kind),
        }
    }

    let mut changes = Vec::new();
    let mut parts = Vec::new();
    for (kind, verb) in KINDS {
        let of_kind: Vec<&str> = widgets
            .iter()
            .filter(|(_, k)| *k == kind)
            .map(|(id, _)| *id)
            .collect();
        changes.extend(
            of_kind
                .iter()
                .map(|id| entry(kind, ChangeWhat::Widget, Some(id))),
        );
        match of_kind.as_slice() {
            [] => {}
            [one] => parts.push(format!("{verb} the {one} widget")),
            many => parts.push(format!("{verb} {} widgets", many.len())),
        }
    }
    if let Some(kind) = layout {
        changes.push(entry(kind, ChangeWhat::Layout, None));
        let verb = KINDS.iter().find(|(k, _)| *k == kind).map_or("", |k| k.1);
        parts.push(format!("{verb} the layout"));
    }

    let mut label = parts.join(", ");
    if label.len() > LABEL_CHARS {
        let mut short = Vec::new();
        match widgets.len() {
            0 => {}
            1 => short.push("1 widget".to_owned()),
            n => short.push(format!("{n} widgets")),
        }
        if layout.is_some() {
            short.push("the layout".into());
        }
        label = format!("changed {}", short.join(" and "));
    }
    let mut chars = label.chars();
    let label = chars
        .next()
        .map(|c| c.to_uppercase().chain(chars).collect())
        .unwrap_or_default();
    changes.truncate(MAX_CHANGES);
    Some(Change { label, changes })
}

/// The copy from before the pending change, and what the change is.
#[derive(Default)]
pub struct Changes {
    before: Option<Files>,
    change: Option<Change>,
    /// Between [`Changes::begin_turn`] and [`Changes::end_turn`].
    in_turn: bool,
}

impl Changes {
    /// What [`Changes::saved`] wrote, against the panel as it is now. A copy left by a turn that
    /// never ended counts like a pending one: both are what the player can still undo.
    pub fn load(saved: &Value, now: &Files) -> Self {
        let before: Option<Files> = saved
            .get("files")
            .and_then(Value::as_object)
            .map(|files| files.iter().map(|(k, v)| (k.clone(), v.clone())).collect());
        let mut changes = Self {
            before,
            change: None,
            in_turn: true,
        };
        changes.end_turn(now);
        changes
    }

    /// What has to survive a restart; `None` when nothing does.
    pub fn saved(&self) -> Option<Value> {
        self.before
            .as_ref()
            .map(|files| json!({ "version": 1, "files": files }))
    }

    pub fn pending(&self) -> Option<&Change> {
        self.change.as_ref()
    }

    fn forget(&mut self) {
        *self = Self::default();
    }

    /// Before a turn. Keeps a change that was pending.
    pub fn begin_turn(&mut self, now: &Files) {
        self.forget();
        self.before = Some(now.clone());
        self.in_turn = true;
    }

    /// After the turn, however it ended: what it changed, which is then pending.
    pub fn end_turn(&mut self, now: &Files) -> Option<Change> {
        if !self.in_turn {
            return self.change.clone();
        }
        self.in_turn = false;
        self.change = self.before.as_ref().and_then(|b| describe(b, now));
        if self.change.is_none() {
            self.forget();
        }
        self.change.clone()
    }

    /// False when nothing was pending.
    pub fn keep(&mut self) -> bool {
        let pending = self.change.is_some();
        if pending {
            self.forget();
        }
        pending
    }

    /// The documents to put back.
    pub fn undo(&mut self) -> Option<Files> {
        self.change.as_ref()?;
        let before = self.before.take();
        self.forget();
        before
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(list: &[(&str, i64)]) -> Files {
        list.iter()
            .map(|(path, n)| ((*path).to_owned(), json!({ "n": n })))
            .collect()
    }

    #[test]
    fn a_turn_is_described_and_undone() {
        let before = files(&[("widgets/timer.json", 1), ("widgets/old.json", 1)]);
        let after = files(&[
            ("widgets/timer.json", 2),
            ("widgets/new.json", 1),
            ("layout.json", 1),
        ]);
        let mut changes = Changes::default();
        changes.begin_turn(&before);
        let change = changes.end_turn(&after).unwrap();
        // Too long to name each, so they are counted.
        assert_eq!(change.label, "Changed 3 widgets and the layout");
        assert_eq!(change.changes.len(), 4);

        let restored = Changes::load(&changes.saved().unwrap(), &after);
        assert_eq!(restored.pending(), Some(&change));
        assert_eq!(changes.undo(), Some(before.clone()));
        assert_eq!(changes.pending(), None);
        assert_eq!(changes.saved(), None);

        changes.begin_turn(&before);
        assert_eq!(changes.end_turn(&before), None);
        assert!(!changes.keep());
        changes.begin_turn(&before);
        assert_eq!(
            changes
                .end_turn(&files(&[("widgets/timer.json", 1)]))
                .unwrap()
                .label,
            "Removed the old widget"
        );
        assert!(changes.keep());
    }
}
