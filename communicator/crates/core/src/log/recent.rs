//! The last ten minutes at 1 s, for Save.

use super::{LogKind, Timeline, RECENT_SEC};

pub struct RecentRing {
    columns: usize,
    seconds: i64,
    values: Vec<f32>,
    times: Vec<i64>,
    next: usize,
    count: usize,
}

impl RecentRing {
    pub fn new(columns: usize) -> Self {
        Self::with_seconds(columns, RECENT_SEC)
    }

    pub fn with_seconds(columns: usize, seconds: usize) -> Self {
        let values = vec![f32::NAN; columns * seconds];
        Self { columns, seconds: seconds as i64, values, times: vec![0; seconds], next: 0, count: 0 }
    }

    pub fn len(&self) -> usize {
        self.count
    }

    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    /// The slot `back` samples before the next one.
    fn slot(&self, back: usize) -> usize {
        (self.next + self.times.len() - back) % self.times.len()
    }

    pub fn add(&mut self, unix_time: i64, values: &[f32]) {
        if values.len() != self.columns || (self.count > 0 && unix_time <= self.times[self.slot(1)]) {
            return;
        }
        let at = self.next * self.columns;
        self.values[at..at + self.columns].copy_from_slice(values);
        self.times[self.next] = unix_time;
        self.next = (self.next + 1) % self.times.len();
        self.count = (self.count + 1).min(self.times.len());
    }

    /// Samples no older than the ring's seconds: a pause leaves no rows, so the oldest can be far older.
    pub fn len_within(&self, now_unix: i64) -> usize {
        (1..=self.count).filter(|&k| self.times[self.slot(k)] > now_unix - self.seconds).count()
    }

    /// The window's samples, oldest first, with offsets from the oldest, and that one's time (`now` when empty).
    pub fn timeline(&self, kinds: &[LogKind], now_unix: i64) -> (Timeline, i64) {
        let mut timeline = Timeline::with_cap(kinds.to_vec(), usize::MAX / 2);
        let inside = self.len_within(now_unix);
        let start = if inside > 0 { self.times[self.slot(inside)] } else { now_unix };
        for back in (1..=inside).rev() {
            let i = self.slot(back);
            timeline.add(self.times[i] - start, &self.values[i * self.columns..(i + 1) * self.columns]);
        }
        (timeline, start)
    }
}
