//! What every widget gets to draw with.

use comm_core::metric::id;
use comm_core::reason::Reason;
use comm_core::series::History;
use comm_core::store::{LobbyState, MetricStore};
use comm_core::text::{reason_label, text, Lang, Text};
use comm_core::thresholds::Thresholds;

/// A process, or every process of one name.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ProcessItem {
    pub name: String,
    /// 0 for a summed row.
    pub pid: i32,
    pub count: u32,
    /// % of one core.
    pub cpu_core_pct: f64,
    pub rss_mib: f64,
}

/// Both process lists as of the last scan (the rows are not metrics).
#[derive(Debug, Default)]
pub struct ProcessLists {
    pub by_cpu: Vec<ProcessItem>,
    pub by_ram: Vec<ProcessItem>,
    /// hide_rules.json's last load failed.
    pub hide_rules_error: bool,
    /// Bumped on every scan: the list cards redraw only when it moves.
    pub generation: u64,
}

pub struct WidgetContext<'a> {
    pub store: &'a MetricStore,
    pub processes: Option<&'a ProcessLists>,
    pub thresholds: Thresholds,
    /// Monotonic seconds: the graphs' right edge.
    pub now: f64,
    pub graph_seconds: u32,
    /// 12 or 24; 0 hides the clock.
    pub clock_format: u32,
    pub lang: Lang,
}

impl<'a> WidgetContext<'a> {
    pub fn new(store: &'a MetricStore) -> Self {
        Self {
            store,
            processes: None,
            thresholds: Thresholds::default(),
            now: 0.0,
            graph_seconds: 30,
            clock_format: 24,
            lang: Lang::En,
        }
    }

    pub fn texts(&self) -> &'static Text {
        text(self.lang)
    }

    pub fn ok(&self, id: u16) -> bool {
        self.store.get(id).is_some_and(|v| v.ok())
    }

    /// NaN when not there.
    pub fn f(&self, id: u16) -> f64 {
        self.store.f32(id)
    }

    /// An i32 or enum value, 0 when not there.
    pub fn i(&self, id: u16) -> i64 {
        self.store.int_or(id, 0)
    }

    /// "" when not there.
    pub fn s(&self, id: u16) -> &str {
        self.store.text(id).unwrap_or("")
    }

    pub fn reason(&self, id: u16) -> Reason {
        self.store.get(id).map_or(Reason::SensorMissing, |v| v.reason())
    }

    /// "N/A: <reason>"
    pub fn na(&self, id: u16) -> String {
        let t = self.texts();
        format!("{}{}", t.na_prefix, reason_label(t, self.reason(id)))
    }

    pub fn lobby_state(&self) -> LobbyState {
        self.store.lobby_state()
    }

    /// A game or other scene app is in front.
    pub fn app_running(&self) -> bool {
        self.ok(id::SCENE_APP_NAME) || self.ok(id::SCENE_APP_KEY)
    }
}

/// The graphs one widget keeps between redraws.
#[derive(Clone, Debug, Default)]
pub struct Histories {
    /// fps, vph W, CPU °C or GPU load; Power & batteries: battery W.
    pub a: History,
    /// GPU °C; Classic: GPU load.
    pub b: History,
    /// The worst CPU frame time per read; Classic: vph W.
    pub c: History,
    /// The worst GPU frame time per read; Classic: CPU °C.
    pub d: History,
    /// Classic: GPU °C.
    pub e: History,
}
