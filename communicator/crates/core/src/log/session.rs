//! Following sessions. The one left is held until the new one has run [`DETOUR_SEC`], so a short detour that comes
//! back (game, Home, game) is merged, not split. While the session's app is gone nothing is added.

use super::{any_value, ColumnStats, Histogram, LogColumn, LogKind, Timeline};
use crate::session::{SessionInfo, DETOUR_SEC};

#[derive(Clone, Debug, Default)]
pub struct SessionData {
    pub info: SessionInfo,
    /// "headset"
    pub source: String,
    pub note: String,
    /// The last sample.
    pub last_unix: i64,
    /// Seconds with at least one value.
    pub data_seconds: i64,
    pub stats: Vec<ColumnStats>,
    pub hist: Vec<Histogram>,
    pub timeline: Timeline,
}

impl SessionData {
    /// Nothing sampled yet. Direct Record and Direct Save summarise their own window with it.
    pub fn empty(info: &SessionInfo, columns: &[LogColumn], source: &str) -> Self {
        Self {
            info: info.clone(),
            source: source.into(),
            stats: vec![ColumnStats::default(); columns.len()],
            hist: columns.iter().map(|c| Histogram::new(c.hist_min, c.hist_max, c.bins)).collect(),
            ..Self::default()
        }
    }

    /// Adds one 1 s sample to everything but the timeline. NaN values are skipped.
    pub fn add_to_summary(&mut self, columns: &[LogColumn], unix_time: i64, values: &[f32]) {
        let stats = self.stats.iter_mut().zip(&mut self.hist);
        for ((column, &v), (stat, hist)) in columns.iter().zip(values).zip(stats) {
            if !v.is_nan() {
                stat.add(column.kind, v);
                hist.add(v);
            }
        }
        self.data_seconds += 1;
        self.last_unix = unix_time;
    }
}

pub struct SessionLog {
    columns: Vec<LogColumn>,
    kinds: Vec<LogKind>,
    source: String,
    current: Option<SessionData>,
    /// The session before a possible detour.
    parked: Option<SessionData>,
    ended: Vec<SessionData>,
    /// The first observe since the start or a stop; 0 while not following.
    follow_since: i64,
}

impl SessionLog {
    pub fn new(columns: Vec<LogColumn>, source: &str) -> Self {
        let kinds = columns.iter().map(|c| c.kind).collect();
        Self { columns, kinds, source: source.into(), current: None, parked: None, ended: Vec::new(), follow_since: 0 }
    }

    pub fn current(&self) -> Option<&SessionData> {
        self.current.as_ref()
    }

    pub fn current_mut(&mut self) -> Option<&mut SessionData> {
        self.current.as_mut()
    }

    pub fn columns(&self) -> &[LogColumn] {
        &self.columns
    }

    /// RAM held by the open and parked timelines.
    pub fn bytes(&self) -> usize {
        [&self.current, &self.parked].into_iter().flatten().map(|s| s.timeline.bytes()).sum()
    }

    fn start(&self, info: &SessionInfo) -> SessionData {
        let mut s = SessionData::empty(info, &self.columns, &self.source);
        // A game already running when following began: its log starts now.
        s.info.start_unix = info.start_unix.max(self.follow_since);
        s.timeline = Timeline::new(self.kinds.clone());
        s
    }

    fn end(&mut self, session: Option<SessionData>) {
        if let Some(mut s) = session {
            s.timeline.flush();
            self.ended.push(s);
        }
    }

    /// Call on every change and every tick.
    pub fn observe(&mut self, session: &SessionInfo, now_unix: i64) {
        if self.follow_since == 0 {
            self.follow_since = now_unix;
        }
        if session.id == 0 {
            self.end_all();
            return;
        }
        match &mut self.current {
            None => self.current = Some(self.start(session)),
            Some(current) if current.info.id == session.id => {
                if !session.app_key.is_empty() {
                    current.info.app_key = session.app_key.clone();
                }
                if !session.app_name.is_empty() {
                    current.info.app_name = session.app_name.clone();
                }
                if current.info.left_unix != 0 && session.left_unix == 0 {
                    // Back after no app: what a running total rose by meanwhile is not the session's.
                    current.stats.iter_mut().for_each(|s| s.rebase = true);
                }
                current.info.left_unix = session.left_unix;
            }
            Some(_) if self.parked.as_ref().is_some_and(|p| p.info.id == session.id) => self.resume(session),
            Some(_) => {
                let parked = self.parked.take();
                self.end(parked);
                self.parked = self.current.take();
                self.current = Some(self.start(session));
            }
        }
        // The new session outlived a detour: the one before it cannot come back.
        if self.current.as_ref().is_some_and(|c| now_unix - c.info.start_unix >= DETOUR_SEC) {
            let parked = self.parked.take();
            self.end(parked);
        }
    }

    /// Back after a short detour (the tracker resumed the old id): the detour's data joins the game's.
    fn resume(&mut self, session: &SessionInfo) {
        let (Some(mut game), Some(detour)) = (self.parked.take(), self.current.take()) else {
            return;
        };
        game.timeline.append(&detour.timeline, detour.info.start_unix - game.info.start_unix);
        // A stretch without an app on either side of the detour is not counted.
        let bridge = game.info.left_unix == 0;
        for (c, kind) in self.kinds.iter().enumerate() {
            game.stats[c].merge(*kind, &detour.stats[c], bridge);
            game.stats[c].rebase |= detour.info.left_unix != 0;
            game.hist[c].merge(&detour.hist[c]);
        }
        game.data_seconds += detour.data_seconds;
        game.last_unix = game.last_unix.max(detour.last_unix);
        if game.note.is_empty() {
            game.note = detour.note;
        }
        if !session.app_name.is_empty() {
            game.info.app_name = session.app_name.clone();
        }
        game.info.left_unix = session.left_unix;
        self.current = Some(game);
    }

    /// One 1 s sample for the current session. Ignored with no session or no app.
    pub fn add(&mut self, now_unix: i64, values: &[f32]) {
        let Some(s) = &mut self.current else {
            return;
        };
        if values.len() != self.columns.len() || !any_value(values) || s.info.left_unix != 0 {
            return;
        }
        if s.data_seconds > 0 && now_unix <= s.last_unix {
            return;
        }
        s.add_to_summary(&self.columns, now_unix, values);
        s.timeline.add((now_unix - s.info.start_unix).max(0), values);
    }

    pub fn end_all(&mut self) {
        let (parked, current) = (self.parked.take(), self.current.take());
        self.end(parked);
        self.end(current);
    }

    /// Drops every session unsaved (Session Record turned off). Returns how many.
    pub fn stop(&mut self) -> usize {
        self.end_all();
        self.follow_since = 0;
        std::mem::take(&mut self.ended).len()
    }

    /// Sessions that ended since the last call, oldest first (short ones too: check `data_seconds`).
    pub fn take_ended(&mut self) -> Vec<SessionData> {
        std::mem::take(&mut self.ended)
    }
}

impl SessionData {
    /// When the session ended: when its app left, else its last sample (never before its start).
    pub fn end_unix(&self) -> i64 {
        let end = if self.info.left_unix != 0 { self.info.left_unix } else { self.last_unix };
        end.max(self.info.start_unix)
    }
}
