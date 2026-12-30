//! A session as text: the summary JSON, the timeline CSV (and gzip), and the short cards shown in the headset.

use std::io::Write as _;

use super::{files, ColumnStats, LogColumn, LogKind, SessionData, Timeline};
use crate::metric::id;
use crate::printf::{general, printf, trim_zeros, Arg};
use crate::registry;
use crate::session::{SessionInfo, PC_STREAM_APP_KEY};
use crate::text::{Text, ENGLISH};

/// The metric's dotted name, or its id when this build does not know it.
pub(super) fn name_of(id: u16) -> String {
    registry::find(id).map_or_else(|| id.to_string(), |d| d.name.to_string())
}

fn number(v: f64, decimals: usize) -> String {
    if !v.is_finite() {
        return "null".into();
    }
    let text = format!("{v:.decimals$}");
    match trim_zeros(&text) {
        "-0" => "0".into(),
        trimmed => trimmed.into(),
    }
}

fn string(text: &str) -> String {
    serde_json::Value::from(text).to_string()
}

fn metric_json(column: &LogColumn, st: &ColumnStats, s: &SessionData, at: usize) -> String {
    let unit = registry::find(column.id).map_or("", |d| d.unit);
    let mut out = format!("\"unit\": {}, \"samples\": {}", string(unit), st.samples);
    // A percentile is kept inside the values seen: a bin's width can reach past them.
    let percentile = |p| {
        let v = s.hist[at].percentile(p);
        number(if v.is_nan() { v } else { v.clamp(f64::from(st.min), f64::from(st.max)) }, 3)
    };
    match column.kind {
        LogKind::Gauge => out.push_str(&format!(
            ", \"avg\": {}, \"min\": {}, \"max\": {}, \"p5\": {}, \"p95\": {}",
            number(st.avg(), 3),
            number(f64::from(st.min), 3),
            number(f64::from(st.max), 3),
            percentile(0.05),
            percentile(0.95)
        )),
        LogKind::Count => out.push_str(&format!(", \"total\": {}", number(st.counted, 0))),
        LogKind::Cumulative => out.push_str(&format!(", \"count\": {}", number(st.counted, 0))),
        LogKind::Flag => {
            let share = 100.0 * st.active as f64 / st.samples.max(1) as f64;
            out.push_str(&format!(", \"events\": {}, \"share_pct\": {}", number(st.counted, 0), number(share, 1)));
        }
    }
    out
}

pub fn summary_json(s: &SessionData, columns: &[LogColumn]) -> String {
    let end = s.end_unix();
    let card: Vec<String> = end_card(s, columns, &ENGLISH).iter().map(|l| string(l)).collect();
    let mut out = format!(
        "{{\n  \"format\": \"frame-perf-overlay session 1\",\n  \"source\": {},\n  \"app_key\": {},\n  \
         \"app_name\": {},\n  \"session_id\": {},\n  \"start\": {},\n  \"start_unix\": {},\n  \"end_unix\": {end},\n  \
         \"duration_s\": {},\n  \"data_s\": {},\n  \"timeline_step_s\": {},\n  \"note\": {},\n  \"card\": [{}],\n  \
         \"metrics\": {{",
        string(&s.source),
        string(&s.info.app_key),
        string(&s.info.app_name),
        s.info.id,
        string(&files::date_time(s.info.start_unix)),
        s.info.start_unix,
        end - s.info.start_unix,
        s.data_seconds,
        s.timeline.step(),
        string(&s.note),
        card.join(", "),
    );
    let metrics: Vec<String> = columns
        .iter()
        .zip(&s.stats)
        .enumerate()
        .filter(|(_, (_, st))| st.samples > 0)
        .map(|(at, (c, st))| format!("\n    {}: {{{}}}", string(&name_of(c.id)), metric_json(c, st, s, at)))
        .collect();
    out.push_str(&metrics.join(","));
    out.push_str("\n  },\n  \"histograms\": {");
    let histograms: Vec<String> = columns
        .iter()
        .zip(&s.hist)
        .filter(|(c, h)| c.summary_hist && h.total() > 0)
        .map(|(c, h)| {
            // Trailing empty bins are left out; `bin_count` is the full number.
            let used = h.counts.iter().rposition(|&n| n > 0).map_or(0, |i| i + 1);
            let bins: Vec<String> = h.counts[..used].iter().map(u32::to_string).collect();
            format!(
                "\n    {}: {{\"min\": {}, \"max\": {}, \"bins\": [{}], \"bin_count\": {}}}",
                string(&name_of(c.id)),
                number(f64::from(h.min), 3),
                number(f64::from(h.max), 3),
                bins.join(","),
                h.counts.len()
            )
        })
        .collect();
    out.push_str(&histograms.join(","));
    out.push_str("\n  }\n}\n");
    out
}

pub(super) fn csv_values(out: &mut String, values: impl Iterator<Item = f32>) {
    for v in values {
        out.push(',');
        if !v.is_nan() {
            out.push_str(&general(f64::from(v), 6));
        }
    }
}

/// Columns with no value anywhere in the timeline are left out.
pub fn timeline_csv(t: &Timeline, columns: &[LogColumn], start_unix: i64) -> String {
    let n = columns.len().min(t.columns());
    let used: Vec<usize> = (0..n).filter(|&c| (0..t.rows()).any(|i| !t.row(i).values[c].is_nan())).collect();
    let mut out = String::from("unix,t_s,dur_s");
    for &c in &used {
        out.push(',');
        out.push_str(&name_of(columns[c].id));
    }
    out.push('\n');
    for i in 0..t.rows() {
        let row = t.row(i);
        out.push_str(&format!("{},{},{}", start_unix + row.offset, row.offset, row.duration));
        csv_values(&mut out, used.iter().map(|&c| row.values[c]));
        out.push('\n');
    }
    out
}

pub fn gzip(text: &str) -> std::io::Result<Vec<u8>> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
    encoder.write_all(text.as_bytes())?;
    encoder.finish()
}

fn duration_text(seconds: i64, t: &Text) -> String {
    if seconds >= 3600 {
        printf(t.duration_hours_format, &[Arg::I(seconds / 3600), Arg::I(seconds % 3600 / 60)])
    } else {
        printf(t.duration_minutes_format, &[Arg::I(seconds / 60), Arg::I(seconds % 60)])
    }
}

fn shown_app<'a>(info: &'a SessionInfo, t: &'a Text) -> &'a str {
    if info.app_key == PC_STREAM_APP_KEY {
        t.pc_stream
    } else if info.app_name.is_empty() {
        &info.app_key
    } else {
        &info.app_name
    }
}

fn stat<'a>(s: &'a SessionData, columns: &[LogColumn], id: u16) -> Option<&'a ColumnStats> {
    let at = columns.iter().position(|c| c.id == id)?;
    s.stats.get(at).filter(|st| st.samples > 0)
}

fn fps_text(s: &SessionData, columns: &[LogColumn], t: &Text) -> Option<String> {
    let fps = stat(s, columns, id::FRAME_APP_FPS)?;
    let dropped = stat(s, columns, id::FRAME_DROPPED).map_or(0.0, |d| d.counted);
    Some(printf(t.card_fps_format, &[Arg::F(fps.avg()), Arg::F(dropped)]))
}

/// The end-of-session card: duration, fps, power, battery, temperatures.
pub fn end_card(s: &SessionData, columns: &[LogColumn], t: &Text) -> Vec<String> {
    let duration = duration_text(s.end_unix() - s.info.start_unix, t);
    let mut lines = vec![format!("{} · {duration}", shown_app(&s.info, t))];
    lines.extend(fps_text(s, columns, t));
    if let Some(w) = stat(s, columns, id::POWER_VPH_W) {
        lines.push(printf(t.card_power_format, &[Arg::F(w.avg()), Arg::F(f64::from(w.max))]));
    }
    if let Some(b) = stat(s, columns, id::BATTERY_PCT) {
        let (first, last) = (f64::from(b.first), f64::from(b.last));
        lines.push(printf(t.card_battery_format, &[Arg::F(first), Arg::F(last), Arg::F(last - first)]));
    }
    let peaks = [(id::TEMP_CPU_C, t.card_cpu), (id::TEMP_GPU_C, t.card_gpu), (id::TEMP_BATTERY_C, t.card_battery)];
    let temps: Vec<String> = peaks
        .into_iter()
        .filter_map(|(id, name)| stat(s, columns, id).map(|st| format!("{name} {:.0} °C", st.max)))
        .collect();
    if !temps.is_empty() {
        lines.push(format!("{}{}", t.card_peak, temps.join(" · ")));
    }
    lines
}

/// The last session on the Logs page, at most three lines.
pub fn short_card(s: &SessionData, columns: &[LogColumn], t: &Text) -> Vec<String> {
    let duration = duration_text(s.end_unix() - s.info.start_unix, t);
    let mut lines = vec![format!("{}{} · {duration}", t.last_session, shown_app(&s.info, t))];
    let power = stat(s, columns, id::POWER_VPH_W).map(|w| format!("{:.1} W", w.avg()));
    let battery = stat(s, columns, id::BATTERY_PCT)
        .map(|b| printf(t.short_battery_format, &[Arg::F(f64::from(b.first)), Arg::F(f64::from(b.last))]));
    let peak = stat(s, columns, id::TEMP_CPU_C).map(|c| printf(t.short_peak_cpu_format, &[Arg::F(f64::from(c.max))]));
    for parts in [[fps_text(s, columns, t), power], [battery, peak]] {
        let line: Vec<String> = parts.into_iter().flatten().collect();
        if !line.is_empty() {
            lines.push(line.join(" · "));
        }
    }
    lines
}
