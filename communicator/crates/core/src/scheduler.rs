//! Demand-driven reading. A source is read only when a widget on the panel needs it **and** someone is looking.
//! Nothing else ever starts a read.
//!
//! The scheduler only says which sources are due; the caller reads them.

use crate::metric::{MetricDef, SourceId, WidgetType, PER_UPDATE_MS};
use crate::registry::{self, WidgetReads};

/// A source counts as due this much early, so sources sharing the tick run together.
const DUE_SLACK_SEC: f64 = 0.05;
/// After the first read of a delta source, the next comes this soon.
const RESUME_REFILL_SEC: f64 = 0.25;
/// A source read only because it is pinned is read at most this often.
const PINNED_ONLY_SEC: f64 = 1.0;

/// The signals that decide whether anyone is looking.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Demand {
    pub hud_shown: bool,
    /// The headset is on a head.
    pub hmd_in_use: bool,
    /// The dashboard tab is visible.
    pub editor_open: bool,
    /// Direct Record reads with the panel hidden too.
    pub record: bool,
}

impl Demand {
    pub fn looking(self) -> bool {
        (self.hud_shown && self.hmd_in_use) || self.editor_open || self.record
    }
}

#[derive(Clone, Copy, Default)]
struct State {
    /// Seconds; 0 when no metric uses the source.
    interval: f64,
    refs: u32,
    reads: u64,
    last_read: Option<f64>,
    next_due: f64,
    /// The next read is the first since it became active.
    pending_resume: bool,
    /// When set, the next read is the refill and the one after is due then.
    after_refill: Option<f64>,
    /// `update_interval_ms` moves it.
    per_update: bool,
    pinned_only: bool,
    /// Widgets owning or reading a metric of it.
    owners: u64,
}

impl State {
    fn read_interval(&self) -> f64 {
        if self.pinned_only {
            self.interval.max(PINNED_ONLY_SEC)
        } else {
            self.interval
        }
    }
}

/// A source to read now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Due {
    pub source: SourceId,
    /// First read since the source was inactive: delta sources rebuild their baseline.
    pub resumed: bool,
}

fn bit(widget: WidgetType) -> u64 {
    1 << widget as u32
}

/// Sources whose values are differences between two reads.
fn reads_deltas(source: SourceId) -> bool {
    matches!(source, SourceId::CpuLoad | SourceId::Network | SourceId::Processes | SourceId::SelfCost)
}

/// Sources only a full (not compact) card shows.
fn full_card_only(source: SourceId) -> bool {
    matches!(source, SourceId::Uptime | SourceId::SelfCost | SourceId::SceneApp | SourceId::SessionLog)
}

pub struct Scheduler {
    sources: [State; SourceId::COUNT],
    widgets: Vec<(WidgetType, bool)>,
    demand: Demand,
    pinned: u32,
    recomputes: u64,
    now: f64,
}

impl Default for Scheduler {
    fn default() -> Self {
        Self::new(registry::registry(), registry::widget_reads())
    }
}

impl Scheduler {
    pub fn new(defs: &[MetricDef], reads: &[WidgetReads]) -> Self {
        let mut sources = [State { pending_resume: true, ..State::default() }; SourceId::COUNT];
        for def in defs.iter().filter(|d| d.interval_ms > 0) {
            let s = &mut sources[def.source.index()];
            let sec = f64::from(def.interval_ms) / 1000.0;
            if s.interval == 0.0 || sec < s.interval {
                s.interval = sec;
            }
            s.per_update |= def.interval_ms == PER_UPDATE_MS;
            s.owners |= bit(def.owner);
        }
        for read in reads {
            for id in &read.ids {
                if let Some(def) = defs.iter().find(|d| d.id == *id && d.interval_ms > 0) {
                    sources[def.source.index()].owners |= bit(read.reader);
                }
            }
        }
        Self { sources, widgets: Vec::new(), demand: Demand::default(), pinned: 0, recomputes: 0, now: 0.0 }
    }

    /// The widgets on the panel, each with whether its card is compact.
    pub fn set_enabled_widgets(&mut self, widgets: &[(WidgetType, bool)]) {
        self.widgets = widgets.to_vec();
        self.recompute();
    }

    /// The interval of the sources read on every panel update.
    pub fn set_update_interval(&mut self, seconds: f64) {
        if seconds.is_nan() || seconds <= 0.0 {
            return;
        }
        for s in &mut self.sources {
            if !s.per_update || s.interval == seconds {
                continue;
            }
            s.interval = seconds;
            if let Some(last) = s.last_read {
                s.next_due = s.next_due.min(last + s.read_interval());
            }
        }
    }

    pub fn set_demand(&mut self, demand: Demand) {
        if demand != self.demand {
            self.demand = demand;
            self.recompute();
        }
    }

    pub fn demand(&self) -> Demand {
        self.demand
    }

    /// Sources read whatever the demand and the layout (Crash Record's kit).
    pub fn set_pinned(&mut self, sources: &[SourceId]) {
        let mask = sources.iter().fold(0, |m, s| m | 1 << s.index());
        if mask != self.pinned {
            self.pinned = mask;
            self.recompute();
        }
    }

    fn recompute(&mut self) {
        self.recomputes += 1;
        let looking = self.demand.looking();
        for source in SourceId::ALL {
            let i = source.index();
            let s = &self.sources[i];
            let mut refs = 0;
            if looking && s.interval > 0.0 {
                refs = self
                    .widgets
                    .iter()
                    .filter(|(w, compact)| !(*compact && full_card_only(source)) && s.owners & bit(*w) != 0)
                    .count() as u32;
            }
            let pinned = s.interval > 0.0 && self.pinned & (1 << i) != 0;
            let pinned_only = pinned && refs == 0;
            refs += u32::from(pinned);
            let s = &mut self.sources[i];
            if s.refs == 0 && refs > 0 {
                s.next_due = self.now;
                s.pending_resume = true;
            } else if s.pinned_only && !pinned_only && refs > 0 {
                if let Some(last) = s.last_read {
                    s.next_due = s.next_due.min(last + s.interval);
                }
            }
            s.refs = refs;
            s.pinned_only = pinned_only;
        }
    }

    /// The sources due now, marked as read.
    pub fn take_due(&mut self, now: f64) -> Vec<Due> {
        self.now = now;
        let mut due = Vec::new();
        for source in SourceId::ALL {
            let s = &mut self.sources[source.index()];
            if s.refs == 0 {
                continue;
            }
            let interval = s.read_interval();
            // At most a quarter of the interval early, so a fast caller cannot read a source twice as often.
            if now < s.next_due - DUE_SLACK_SEC.min(interval / 4.0) {
                continue;
            }
            let resumed = std::mem::replace(&mut s.pending_resume, false);
            s.reads += 1;
            s.last_read = Some(now);
            if resumed && reads_deltas(source) && interval > RESUME_REFILL_SEC {
                s.next_due = now + RESUME_REFILL_SEC;
                s.after_refill = Some(now + interval);
            } else {
                match s.after_refill.take() {
                    Some(at) if !resumed => s.next_due = if at > now { at } else { now + interval },
                    // From the due time when read a little early, from now when late.
                    _ => s.next_due = now.max(s.next_due) + interval,
                }
            }
            due.push(Due { source, resumed });
        }
        due
    }

    /// When the next active source is due; infinity when none is.
    pub fn next_due(&self, now: f64) -> f64 {
        self.sources.iter().filter(|s| s.refs > 0).map(|s| s.next_due.max(now)).fold(f64::INFINITY, f64::min)
    }

    /// Makes a wanted source due at once (for events saying its value changed).
    pub fn request_read(&mut self, source: SourceId) {
        let s = &mut self.sources[source.index()];
        if s.refs > 0 {
            s.next_due = s.next_due.min(self.now);
        }
    }

    pub fn ref_count(&self, source: SourceId) -> u32 {
        self.sources[source.index()].refs
    }

    pub fn read_count(&self, source: SourceId) -> u64 {
        self.sources[source.index()].reads
    }

    pub fn read_interval(&self, source: SourceId) -> f64 {
        self.sources[source.index()].read_interval()
    }

    pub fn dump(&self, now: f64) -> String {
        let d = self.demand;
        let mut out = format!(
            "demand: hud_shown={} hmd_in_use={} editor_open={} record={} -> looking={} (recomputed {} times)\n",
            u8::from(d.hud_shown),
            u8::from(d.hmd_in_use),
            u8::from(d.editor_open),
            u8::from(d.record),
            u8::from(d.looking()),
            self.recomputes
        );
        let names: Vec<&str> = self.widgets.iter().map(|(w, _)| w.name()).collect();
        out.push_str(&format!("enabled widgets: {}\n", names.join(", ")));
        out.push_str("source          interval  refs    reads  last read\n");
        for source in SourceId::ALL {
            let s = &self.sources[source.index()];
            if s.interval == 0.0 {
                continue;
            }
            let last = s.last_read.map_or("never".into(), |t| format!("{:.1}s ago", now - t));
            out.push_str(&format!(
                "{:<14} {:>8.1}s {:>5} {:>8} {:>10}{}\n",
                source.name(),
                s.read_interval(),
                s.refs,
                s.reads,
                last,
                if s.pinned_only { "  (pinned only)" } else { "" }
            ));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOOKING: Demand = Demand { hud_shown: true, hmd_in_use: true, editor_open: false, record: false };

    fn sources(due: &[Due]) -> Vec<SourceId> {
        due.iter().map(|d| d.source).collect()
    }

    #[test]
    fn nothing_is_read_that_no_widget_needs_or_while_nobody_looks() {
        let mut s = Scheduler::default();
        s.set_enabled_widgets(&[(WidgetType::Cpu, false)]);
        assert!(s.take_due(0.0).is_empty());
        s.set_demand(LOOKING);
        assert_eq!(sources(&s.take_due(0.0)), [SourceId::CpuLoad, SourceId::CpuClock]);
        s.set_demand(Demand { hmd_in_use: false, ..LOOKING });
        assert!(s.take_due(5.0).is_empty());
        assert_eq!(s.next_due(5.0), f64::INFINITY);
    }

    #[test]
    fn a_delta_source_is_read_again_soon_after_it_resumes_and_then_in_step() {
        let mut s = Scheduler::default();
        s.set_enabled_widgets(&[(WidgetType::Cpu, false)]);
        s.set_demand(LOOKING);
        assert!(s.take_due(0.0).iter().all(|d| d.resumed));
        assert_eq!(sources(&s.take_due(0.25)), [SourceId::CpuLoad]);
        assert_eq!(sources(&s.take_due(0.5)), [SourceId::CpuLoad, SourceId::CpuClock]);
        assert!(s.take_due(0.6).is_empty());
    }

    #[test]
    fn a_compact_general_card_leaves_its_full_card_sources_alone() {
        let mut s = Scheduler::default();
        s.set_demand(LOOKING);
        s.set_enabled_widgets(&[(WidgetType::General, true)]);
        assert_eq!(s.ref_count(SourceId::Uptime), 0);
        assert_eq!(s.ref_count(SourceId::Clock), 1);
        s.set_enabled_widgets(&[(WidgetType::General, false)]);
        assert_eq!(s.ref_count(SourceId::Uptime), 1);
    }

    #[test]
    fn a_pinned_source_is_read_once_a_second_without_an_audience() {
        let mut s = Scheduler::default();
        s.set_pinned(&[SourceId::Temps]);
        assert_eq!(s.read_interval(SourceId::Temps), 1.0);
        assert_eq!(sources(&s.take_due(0.0)), [SourceId::Temps]);
        assert!(s.take_due(0.5).is_empty());
        assert_eq!(sources(&s.take_due(1.0)), [SourceId::Temps]);
        assert!(!s.demand().looking());
    }
}
