//! A time series for the graphs.

use std::collections::VecDeque;

#[derive(Clone, Copy, Debug)]
pub struct Point {
    /// Seconds on a clock that only goes forward.
    pub t: f64,
    /// NaN breaks the line.
    pub v: f64,
}

#[derive(Clone, Debug, Default)]
pub struct History {
    points: VecDeque<Point>,
}

impl History {
    /// Adds a value and drops those older than `keep_seconds`.
    pub fn push(&mut self, t: f64, v: f64, keep_seconds: f64) {
        self.points.push_back(Point { t, v });
        while self.points.front().is_some_and(|p| p.t < t - keep_seconds) {
            self.points.pop_front();
        }
    }

    pub fn points(&self) -> &VecDeque<Point> {
        &self.points
    }

    /// NaN when there is no value.
    pub fn max_value(&self) -> f64 {
        self.points.iter().map(|p| p.v).fold(f64::NAN, f64::max)
    }

    /// NaN when there is no value.
    pub fn min_value(&self) -> f64 {
        self.points.iter().map(|p| p.v).fold(f64::NAN, f64::min)
    }

    pub fn clear(&mut self) {
        self.points.clear();
    }
}
