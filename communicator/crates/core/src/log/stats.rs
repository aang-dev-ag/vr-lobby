//! Running stats and a fixed-bin histogram of one column.

use super::LogKind;

#[derive(Clone, Debug, Default)]
pub struct Histogram {
    pub min: f32,
    pub max: f32,
    pub counts: Vec<u32>,
    total: u64,
}

impl Histogram {
    pub fn new(min: f32, max: f32, bins: usize) -> Self {
        Self { min, max, counts: vec![0; bins], total: 0 }
    }

    pub fn total(&self) -> u64 {
        self.total
    }

    pub fn add(&mut self, v: f32) {
        if self.counts.is_empty() || v.is_nan() || self.max <= self.min {
            return;
        }
        let range = f64::from(self.max) - f64::from(self.min);
        let at = ((f64::from(v) - f64::from(self.min)) / range * self.counts.len() as f64).floor();
        let i = at.clamp(0.0, (self.counts.len() - 1) as f64) as usize;
        self.counts[i] += 1;
        self.total += 1;
    }

    pub fn merge(&mut self, other: &Histogram) {
        if other.counts.len() != self.counts.len() {
            return;
        }
        for (a, b) in self.counts.iter_mut().zip(&other.counts) {
            *a += b;
        }
        self.total += other.total;
    }

    /// The `p` fraction (0.95 = p95), linear inside the bin; NaN when empty.
    pub fn percentile(&self, p: f64) -> f64 {
        if self.total == 0 {
            return f64::NAN;
        }
        let target = p.clamp(0.0, 1.0) * self.total as f64;
        let width = (f64::from(self.max) - f64::from(self.min)) / self.counts.len() as f64;
        let mut below = 0.0;
        for (i, &count) in self.counts.iter().enumerate() {
            let count = f64::from(count);
            if count > 0.0 && below + count >= target {
                let inside = ((target - below) / count).clamp(0.0, 1.0);
                return f64::from(self.min) + (i as f64 + inside) * width;
            }
            below += count;
        }
        f64::from(self.max)
    }
}

#[derive(Clone, Debug, Default)]
pub struct ColumnStats {
    pub samples: u64,
    pub sum: f64,
    pub min: f32,
    pub max: f32,
    pub first: f32,
    pub last: f32,
    /// Count: the sum. Cumulative: the increase. Flag: the rises.
    pub counted: f64,
    /// Flag: samples that were not 0.
    pub active: u64,
    high: bool,
    /// Cumulative, back after no app: the next value is a new baseline, not a rise.
    pub rebase: bool,
}

/// What a running total rose by; one that went down was restarted and counted `now` since.
fn rise(before: f32, now: f32) -> f64 {
    f64::from(if now >= before { now - before } else { now })
}

impl ColumnStats {
    pub fn avg(&self) -> f64 {
        if self.samples == 0 {
            0.0
        } else {
            self.sum / self.samples as f64
        }
    }

    pub fn add(&mut self, kind: LogKind, v: f32) {
        self.samples += 1;
        self.sum += f64::from(v);
        if self.samples == 1 {
            (self.min, self.max, self.first) = (v, v, v);
        } else {
            (self.min, self.max) = (self.min.min(v), self.max.max(v));
        }
        match kind {
            LogKind::Gauge => {}
            LogKind::Count => self.counted += f64::from(v),
            LogKind::Cumulative => {
                if self.samples > 1 && !self.rebase {
                    self.counted += rise(self.last, v);
                }
                self.rebase = false;
            }
            LogKind::Flag => {
                if v != 0.0 && !self.high {
                    self.counted += 1.0;
                }
                self.active += u64::from(v != 0.0);
                self.high = v != 0.0;
            }
        }
        self.last = v;
    }

    /// `bridge`: count a running total's rise between this one's last value and the later one's first.
    pub fn merge(&mut self, kind: LogKind, later: &ColumnStats, bridge: bool) {
        if later.samples == 0 {
            if kind == LogKind::Cumulative && (!bridge || later.rebase) {
                self.rebase = true;
            }
            return;
        }
        if self.samples == 0 {
            *self = later.clone();
            return;
        }
        if kind == LogKind::Cumulative && bridge && !self.rebase {
            self.counted += rise(self.last, later.first);
        }
        self.rebase = later.rebase;
        self.samples += later.samples;
        self.sum += later.sum;
        self.min = self.min.min(later.min);
        self.max = self.max.max(later.max);
        self.counted += later.counted;
        self.active += later.active;
        self.last = later.last;
        self.high = later.high;
    }
}
