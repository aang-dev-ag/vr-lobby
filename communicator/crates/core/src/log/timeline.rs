//! The whole session at 1 s, 5 s past 4 h, coarser past the byte cap.

use super::{LogKind, DOWNSAMPLED_STEP_SEC, FULL_RATE_SEC, TIMELINE_CAP_BYTES};

/// One second (or more) of every column.
pub struct Row<'a> {
    /// Seconds since the session started.
    pub offset: i64,
    /// Seconds this row covers.
    pub duration: i64,
    pub values: &'a [f32],
}

#[derive(Clone, Debug)]
pub struct Timeline {
    kinds: Vec<LogKind>,
    cap: usize,
    /// Rows of (offset, duration, values...).
    data: Vec<f32>,
    step: i64,
    last_offset: i64,
    /// The row being built while `step > 1`: (first, last) offsets, sums and sample counts.
    open: Option<(i64, i64)>,
    sums: Vec<f64>,
    counts: Vec<u32>,
}

impl Default for Timeline {
    fn default() -> Self {
        Self::new(Vec::new())
    }
}

impl Timeline {
    pub fn new(kinds: Vec<LogKind>) -> Self {
        Self::with_cap(kinds, TIMELINE_CAP_BYTES)
    }

    pub fn with_cap(kinds: Vec<LogKind>, cap: usize) -> Self {
        let n = kinds.len();
        Self {
            kinds,
            cap,
            data: Vec::new(),
            step: 1,
            last_offset: -1,
            open: None,
            sums: vec![0.0; n],
            counts: vec![0; n],
        }
    }

    fn stride(&self) -> usize {
        self.kinds.len() + 2
    }

    pub fn rows(&self) -> usize {
        if self.kinds.is_empty() {
            0
        } else {
            self.data.len() / self.stride()
        }
    }

    pub fn row(&self, i: usize) -> Row<'_> {
        let r = &self.data[i * self.stride()..(i + 1) * self.stride()];
        Row { offset: r[0] as i64, duration: r[1] as i64, values: &r[2..] }
    }

    pub fn step(&self) -> i64 {
        self.step
    }

    pub fn columns(&self) -> usize {
        self.kinds.len()
    }

    pub fn bytes(&self) -> usize {
        self.data.capacity() * size_of::<f32>()
    }

    fn push(&mut self, offset: i64, duration: i64, values: &[f32]) {
        let stride = self.stride();
        if self.data.len() + stride > self.data.capacity() {
            // Grows by doubling, but not past the cap (and one row), so RAM stays near the cap.
            let want = (self.data.capacity() * 2).max(stride * 256);
            let want = want.min(self.cap / size_of::<f32>() + stride).max(self.data.len() + stride);
            self.data.reserve_exact(want - self.data.len());
        }
        self.data.extend([offset as f32, duration as f32]);
        self.data.extend_from_slice(values);
        if self.data.len() * size_of::<f32>() > self.cap {
            self.halve();
        }
    }

    fn halve(&mut self) {
        let stride = self.stride();
        let rows = self.rows();
        let mut out = 0;
        for i in (0..rows).step_by(2) {
            let a = i * stride;
            if i + 1 >= rows {
                self.data.copy_within(a..a + stride, out * stride);
            } else {
                let b = a + stride;
                let (da, db) = (self.data[a + 1], self.data[b + 1]);
                let mut merged = vec![self.data[a], self.data[b] + db - self.data[a]];
                for (c, kind) in self.kinds.iter().enumerate() {
                    let (x, y) = (self.data[a + 2 + c], self.data[b + 2 + c]);
                    merged.push(match kind {
                        _ if x.is_nan() => y,
                        _ if y.is_nan() => x,
                        LogKind::Gauge => (x * da + y * db) / (da + db),
                        LogKind::Count => x + y,
                        LogKind::Cumulative => y,
                        LogKind::Flag => x.max(y),
                    });
                }
                self.data[out * stride..(out + 1) * stride].copy_from_slice(&merged);
            }
            out += 1;
        }
        self.data.truncate(out * stride);
        self.step *= 2;
    }

    /// Adds one 1 s sample. Offsets must grow; a repeat of the last is ignored.
    pub fn add(&mut self, offset: i64, values: &[f32]) {
        if offset <= self.last_offset || values.len() != self.kinds.len() {
            return;
        }
        self.last_offset = offset;
        let want = if offset >= FULL_RATE_SEC { self.step.max(DOWNSAMPLED_STEP_SEC) } else { self.step };
        if want != self.step {
            self.flush();
            self.step = want;
        }
        if self.step == 1 && self.open.is_none() {
            self.push(offset, 1, values);
            return;
        }
        if self.open.is_some_and(|(start, _)| offset - start >= self.step) {
            self.flush();
        }
        let start = self.open.map_or(offset, |(start, _)| start);
        self.open = Some((start, offset));
        for (c, &v) in values.iter().enumerate() {
            if v.is_nan() {
                continue;
            }
            let v = f64::from(v);
            match self.kinds[c] {
                LogKind::Gauge | LogKind::Count => self.sums[c] += v,
                LogKind::Cumulative => self.sums[c] = v,
                LogKind::Flag => self.sums[c] = if self.counts[c] > 0 { self.sums[c].max(v) } else { v },
            }
            self.counts[c] += 1;
        }
        if offset - start + 1 >= self.step {
            self.flush();
        }
    }

    /// Ends a partial downsampled row so that it is one of [`Timeline::rows`].
    pub fn flush(&mut self) {
        let Some((start, end)) = self.open.take() else {
            return;
        };
        let row: Vec<f32> = self
            .kinds
            .iter()
            .enumerate()
            .map(|(c, kind)| match self.counts[c] {
                0 => f32::NAN,
                n if *kind == LogKind::Gauge => (self.sums[c] / f64::from(n)) as f32,
                _ => self.sums[c] as f32,
            })
            .collect();
        self.sums.fill(0.0);
        self.counts.fill(0);
        self.push(start, end - start + 1, &row);
    }

    /// Appends another session's rows (resumed after a detour), shifted by `delta` seconds.
    pub fn append(&mut self, other: &Timeline, delta: i64) {
        if other.kinds.len() != self.kinds.len() {
            return;
        }
        self.flush();
        let mut source = other.clone();
        source.flush();
        for i in 0..source.rows() {
            let r = source.row(i);
            if r.offset + delta <= self.last_offset {
                continue;
            }
            self.push(r.offset + delta, r.duration, r.values);
            self.last_offset = r.offset + delta + r.duration - 1;
        }
        self.step = self.step.max(source.step);
    }
}
