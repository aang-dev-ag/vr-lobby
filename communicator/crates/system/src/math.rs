//! Parsing and derivation for the sensors, free of file I/O. The charger-mode, time-left and sag rules follow
//! FramePerf, a Windows battery tool for the Frame; GPU memory is from flamingonads' frame-perf-redux (with
//! permission).

use std::collections::HashMap;

/// `/proc/stat`'s counters: index 0 is all cores, index n + 1 is `cpu<n>`. `None` for an offline core.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CpuTicks {
    pub cores: Vec<Option<Ticks>>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Ticks {
    pub busy: u64,
    pub total: u64,
}

impl CpuTicks {
    /// `None` without the total line.
    pub fn parse(text: &str) -> Option<Self> {
        let mut cores: Vec<Option<Ticks>> = Vec::new();
        for line in text.lines().take_while(|l| l.starts_with("cpu")) {
            let mut fields = line[3..].split(' ');
            let name = fields.next().unwrap_or_default();
            let index = if name.is_empty() { 0 } else { name.parse::<usize>().map_or(usize::MAX, |n| n + 1) };
            // guest is already inside user, so stop at steal.
            let values: Vec<u64> = fields.filter(|f| !f.is_empty()).map_while(|f| f.parse().ok()).take(8).collect();
            if values.len() < 5 || index >= 1024 {
                continue;
            }
            let total = values.iter().sum::<u64>();
            if cores.len() <= index {
                cores.resize(index + 1, None);
            }
            cores[index] = Some(Ticks { busy: total - values[3] - values[4], total });
        }
        cores.first().copied().flatten().map(|_| Self { cores })
    }

    fn same_cores(&self, other: &Self) -> bool {
        self.cores.len() == other.cores.len()
            && self.cores.iter().zip(&other.cores).all(|(a, b)| a.is_some() == b.is_some())
    }

    /// Load in percent since `previous`, by index. NaN where a core has no two readings. With the same set of cores,
    /// a line without a tick in between is 0 %.
    pub fn percents_since(&self, previous: &Self) -> Vec<f64> {
        let same = self.same_cores(previous);
        self.cores
            .iter()
            .enumerate()
            .map(|(i, now)| match (now, previous.cores.get(i).copied().flatten()) {
                (Some(now), Some(before)) if now.total > before.total && now.busy >= before.busy => {
                    100.0 * (now.busy - before.busy) as f64 / (now.total - before.total) as f64
                }
                (Some(now), Some(before)) if same && now.total == before.total => 0.0,
                _ => f64::NAN,
            })
            .collect()
    }
}

/// One channel of the power monitor.
#[derive(Clone, Debug)]
pub struct Rail {
    pub label: String,
    pub watts: f64,
    /// NaN if the chip has no voltage with the same label.
    pub volts: f64,
}

/// The main rail (vph), the sum of the rails that branch off it and what is left unmeasured. One rail that could not
/// be read makes the last two NaN: a partial sum would inflate "unmeasured". It is not clamped, the chips sample at
/// slightly different times.
#[derive(Debug)]
pub struct PowerTree {
    pub vph_w: f64,
    pub vph_v: f64,
    pub rails_w: f64,
    pub unmeasured_w: f64,
}

pub fn power_tree(rails: &[Rail]) -> PowerTree {
    let vph = rails.iter().find(|r| r.label == "vph");
    let (vph_w, vph_v) = vph.map_or((f64::NAN, f64::NAN), |r| (r.watts, r.volts));
    let others: Vec<f64> = rails.iter().filter(|r| r.label != "vph").map(|r| r.watts).collect();
    let rails_w = if others.is_empty() { f64::NAN } else { others.iter().sum() };
    PowerTree { vph_w, vph_v, rails_w, unmeasured_w: vph_w - rails_w }
}

/// The GPU rail's voltage sense does not mean anything.
pub fn rail_volts_meaningful(label: &str) -> bool {
    label != "gfx"
}

/// The `name: number` lines of the charger's `status_detailed`.
pub fn parse_status_detailed(text: &str) -> HashMap<String, i64> {
    text.lines()
        .filter_map(|line| {
            let (key, value) = line.split_once(':')?;
            let value = value.trim_matches([' ', '\t', '\r']).parse().ok()?;
            (!key.trim().is_empty()).then(|| (key.trim().to_string(), value))
        })
        .collect()
}

/// The selected entry of `usb_type`: `PD` of `C [PD] PD_PPS`.
pub fn active_usb_type(usb_type: &str) -> &str {
    let inside = usb_type.split_once('[').and_then(|(_, rest)| rest.split_once(']'));
    inside.map_or(usb_type.trim_end(), |(selected, _)| selected)
}

#[derive(Default)]
pub struct ChargeInputs<'a> {
    pub have_battery: bool,
    pub have_charger: bool,
    /// The charger or the USB source is online.
    pub plugged: bool,
    pub battery_status: &'a str,
    pub charging_enable: Option<i64>,
    pub charging_pause: Option<i64>,
    pub flags: HashMap<String, i64>,
}

/// The charger's state in a word or a few, empty if there is nothing to tell from.
pub fn charge_mode(input: &ChargeInputs) -> String {
    let flag = |key: &str| input.flags.get(key).copied().unwrap_or(0);
    let word = if !input.have_battery && !input.have_charger {
        ""
    } else if !input.plugged {
        "Unplugged"
    } else if flag("Boost") == 1 {
        "Boost"
    } else if input.battery_status == "Full" {
        "Full"
    } else if input.charging_pause == Some(1) {
        "Paused"
    } else if input.charging_enable == Some(0) {
        "Off"
    } else {
        let pills: Vec<&str> = [
            ("CC", flag("CC") == 1),
            ("CV", flag("CV") == 1),
            ("ICL", flag("ICL") == 1),
            ("JEITA", flag("JEITA") != 0),
        ]
        .into_iter()
        .filter_map(|(name, on)| on.then_some(name))
        .collect();
        if !pills.is_empty() {
            return pills.join("+");
        } else if input.battery_status == "Charging" {
            "Charging"
        } else {
            "Plugged"
        }
    };
    word.into()
}

/// Seconds until full or empty at this current (+ into the battery), NaN when it does not say.
pub fn time_left_s(to_full: bool, status: &str, amps: f64, now_mah: f64, full_mah: f64) -> f64 {
    if amps.is_nan() || amps.abs() < 0.05 || now_mah.is_nan() {
        return f64::NAN;
    }
    if to_full {
        if status != "Charging" || amps <= 0.0 || full_mah.is_nan() {
            return f64::NAN;
        }
        return (full_mah - now_mah).max(0.0) / 1000.0 / amps * 3600.0;
    }
    if status != "Discharging" || amps >= 0.0 {
        return f64::NAN;
    }
    now_mah.max(0.0) / 1000.0 / -amps * 3600.0
}

/// How much of the offered voltage does not arrive.
pub fn sag_volts(offered: f64, arriving: f64) -> f64 {
    if offered.is_nan() || arriving.is_nan() {
        return f64::NAN;
    }
    (offered - arriving).max(0.0)
}

/// The share of the busy CPU time that was ours, of the CPU rails' watts.
pub fn self_watts(own_cpu_s: f64, system_busy_s: f64, cpu_rails_w: f64) -> f64 {
    if own_cpu_s.is_nan() || cpu_rails_w.is_nan() || system_busy_s.is_nan() || system_busy_s <= 0.0 || own_cpu_s < 0.0 {
        return f64::NAN;
    }
    // The system counts in 10 ms ticks and we in ns, so the share can poke over 1.
    (own_cpu_s / system_busy_s).min(1.0) * cpu_rails_w
}

/// The resident bytes of debugfs `dri/N/gem`: the summary line near the end.
pub fn gem_resident_bytes(text: &str) -> f64 {
    let line = text.lines().rev().find(|l| l.starts_with("Resident:"));
    let bytes = line
        .and_then(|l| l.split_once(','))
        .and_then(|(_, rest)| rest.trim().split_once(' '))
        .filter(|(_, unit)| unit.starts_with("bytes"))
        .and_then(|(n, _)| n.parse::<f64>().ok());
    bytes.filter(|b| *b >= 0.0).unwrap_or(f64::NAN)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_load_between_two_reads() {
        let a = CpuTicks::parse("cpu  100 0 0 900 0 0 0 0\ncpu0 50 0 0 450 0\ncpu1 50 0 0 450 0\nintr 5\n").unwrap();
        let b = CpuTicks::parse("cpu  150 0 0 950 0 0 0 0\ncpu0 100 0 0 450 0\ncpu1 50 0 0 450 0\n").unwrap();
        assert_eq!(b.percents_since(&a), vec![50.0, 100.0, 0.0]);
        // A core that went offline does not shift the others.
        let c = CpuTicks::parse("cpu  200 0 0 1000 0\ncpu1 100 0 0 500 0\n").unwrap();
        let pct = c.percents_since(&b);
        assert!(pct[1].is_nan() && pct[2] == 50.0, "{pct:?}");
        assert!(CpuTicks::parse("cpu0 1 2 3 4 5\n").is_none());
    }

    #[test]
    fn power_tree_needs_every_rail() {
        let rail = |label: &str, watts| Rail { label: label.into(), watts, volts: f64::NAN };
        let tree = power_tree(&[rail("vph", 10.0), rail("apc0", 3.0), rail("gfx", 2.0)]);
        assert_eq!((tree.rails_w, tree.unmeasured_w), (5.0, 5.0));
        assert!(power_tree(&[rail("vph", 10.0), rail("apc0", f64::NAN)]).unmeasured_w.is_nan());
        assert!(power_tree(&[rail("apc0", 1.0)]).unmeasured_w.is_nan());
    }

    #[test]
    fn charger_words() {
        let flags = parse_status_detailed("CC: 1\nCV: 0\nICL: 1\nname: x\n: 3\n");
        let input = ChargeInputs { have_battery: true, plugged: true, flags, ..ChargeInputs::default() };
        assert_eq!(charge_mode(&input), "CC+ICL");
        assert_eq!(charge_mode(&ChargeInputs { have_battery: true, ..ChargeInputs::default() }), "Unplugged");
        assert_eq!(charge_mode(&ChargeInputs::default()), "");
        assert_eq!(active_usb_type("C [PD] PD_PPS"), "PD");
        assert_eq!(active_usb_type("SDP\n"), "SDP");
    }

    #[test]
    fn estimates() {
        assert_eq!(time_left_s(false, "Discharging", -1.0, 2000.0, 4000.0), 7200.0);
        assert_eq!(time_left_s(true, "Charging", 2.0, 2000.0, 4000.0), 3600.0);
        assert!(time_left_s(true, "Full", 2.0, 2000.0, 4000.0).is_nan());
        assert_eq!(sag_volts(9.0, 8.5), 0.5);
        assert_eq!(self_watts(2.0, 1.0, 3.0), 3.0);
        let gem = "  buffer\nTotal: 3 objects, 100 bytes\nResident: 2 objects, 4096 bytes\n";
        assert_eq!(gem_resident_bytes(gem), 4096.0);
        assert!(gem_resident_bytes("Total: 1").is_nan());
    }
}
