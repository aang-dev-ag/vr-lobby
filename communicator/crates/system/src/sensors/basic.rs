//! CPU, GPU, memory, temperatures, fan and the app's own cost.

use super::{SelfPrevious, Sensors};
use crate::math::{self, CpuTicks};
use crate::sysfs::Source;
use comm_core::metric::id;
use comm_core::reason::Reason;
use comm_core::store::MetricStore;

fn hottest(sources: &[Source]) -> f64 {
    // f64::max ignores a NaN on either side.
    sources.iter().map(|s| s.scaled(1000.0)).fold(f64::NAN, f64::max)
}

fn cooling(sources: &[Source]) -> u32 {
    u32::from(sources.iter().any(|s| s.int().is_some_and(|state| state > 0)))
}

/// Our own CPU time over all threads, seconds. `/proc/self/stat` counts 10 ms ticks, far too coarse for about 1 %.
fn own_cpu_s() -> f64 {
    // SAFETY: the call only writes the timespec passed to it.
    unsafe {
        let mut ts: libc::timespec = std::mem::zeroed();
        if libc::clock_gettime(libc::CLOCK_PROCESS_CPUTIME_ID, &mut ts) != 0 {
            return f64::NAN;
        }
        ts.tv_sec as f64 + ts.tv_nsec as f64 / 1e9
    }
}

fn sysconf(name: libc::c_int) -> i64 {
    // SAFETY: sysconf takes no pointers.
    unsafe { libc::sysconf(name) }
}

pub(super) fn clock(store: &mut MetricStore, now: f64) {
    // SAFETY: time may be passed null.
    let unix = unsafe { libc::time(std::ptr::null_mut()) };
    store.set_text(id::CLOCK, &comm_core::log::files::date_time(unix as i64), now);
}

impl Sensors {
    pub(super) fn cpu_load(&mut self, store: &mut MetricStore, now: f64, resumed: bool) {
        if resumed {
            self.previous_ticks = None;
        }
        // The cpu lines come first, so 4 KiB is enough.
        let current = self.proc_stat.read(4096).and_then(|text| CpuTicks::parse(&text));
        let percents = match (&current, &self.previous_ticks) {
            (Some(current), Some(previous)) => current.percents_since(previous),
            _ => Vec::new(),
        };
        if current.is_some() {
            self.previous_ticks = current;
        }
        let why = if resumed { Reason::NotSampledYet } else { Reason::ReadFailed };
        let cores = percents.get(1..).unwrap_or_default();
        store.set_f32_or(id::CPU_USAGE_PCT, percents.first().copied().unwrap_or(f64::NAN), now, why);
        let busiest = cores.iter().copied().fold(f64::NAN, f64::max);
        store.set_f32_or(id::CPU_MAX_CORE_PCT, busiest, now, why);
        for i in 0..id::CPU_CORE_SLOTS {
            let metric = id::CPU_CORE0_PCT + i;
            match cores.get(usize::from(i)) {
                Some(pct) => store.set_f32_or(metric, *pct, now, why),
                None => store.set_na(metric, if cores.is_empty() { why } else { Reason::SensorMissing }, now),
            };
        }
    }

    pub(super) fn cpu_clocks(&mut self, store: &mut MetricStore, now: f64) {
        let mut fastest = f64::NAN;
        for i in 0..id::CPU_CLUSTER_SLOTS {
            let Some(cluster) = self.clusters.get(usize::from(i)) else {
                for base in [id::CPU_CLUSTER0_MHZ, id::CPU_CLUSTER0_MAX_MHZ, id::CPU_CLUSTER0_HW_MAX_MHZ] {
                    store.set_na(base + i, Reason::SensorMissing, now);
                }
                continue;
            };
            let current = cluster.current.scaled(1000.0);
            fastest = fastest.max(current);
            store.set_f32(id::CPU_CLUSTER0_MHZ + i, current, now);
            store.set_f32(id::CPU_CLUSTER0_MAX_MHZ + i, cluster.max.scaled(1000.0), now);
            store.set_f32_or(id::CPU_CLUSTER0_HW_MAX_MHZ + i, cluster.hw_max_mhz, now, Reason::SensorMissing);
        }
        store.set_f32(id::CPU_FASTEST_CLOCK_MHZ, fastest, now);
    }

    pub(super) fn gpu_clock(&mut self, store: &mut MetricStore, now: f64) {
        store.set_f32(id::GPU_CLOCK_MHZ, self.gpu_clock.scaled(1e6), now);
        store.set_f32(id::GPU_MAX_CLOCK_MHZ, self.gpu_max_mhz.unwrap_or(f64::NAN), now);
    }

    pub(super) fn memory(&mut self, store: &mut MetricStore, now: f64) {
        let text = self.meminfo.read(2048).unwrap_or_default();
        let kib = |key: &str| {
            let line = text.lines().find_map(|l| l.strip_prefix(key));
            line.and_then(crate::sysfs::leading_int).map(|v| v as f64)
        };
        let gib = |kib: f64| kib / (1024.0 * 1024.0);
        let (used, total) = match (kib("MemTotal:"), kib("MemAvailable:")) {
            (Some(total), Some(available)) if total > 0.0 => (gib(total - available), gib(total)),
            _ => (f64::NAN, f64::NAN),
        };
        store.set_f32(id::RAM_USED_GIB, used, now);
        store.set_f32(id::RAM_TOTAL_GIB, total, now);
    }

    pub(super) fn thermal(&mut self, store: &mut MetricStore, now: f64) {
        let t = &self.temps;
        store.set_f32(id::TEMP_CPU_C, hottest(&t.cpu), now);
        store.set_f32(id::TEMP_GPU_C, hottest(&t.gpu), now);
        store.set_f32(id::TEMP_DDR_C, t.ddr.scaled(1000.0), now);
        store.set_f32(id::TEMP_NPU_C, hottest(&t.npu), now);
        store.set_f32(id::TEMP_CAMERA_C, hottest(&t.camera), now);
        store.set_f32(id::TEMP_VIDEO_C, hottest(&t.video), now);
    }

    pub(super) fn board_temps(&mut self, store: &mut MetricStore, now: f64) {
        let b = &self.board;
        for (metric, source) in [
            (id::TEMP_DISPLAY_C, &b.display),
            (id::TEMP_EXHAUST_C, &b.exhaust),
            (id::TEMP_HEATSINK_C, &b.heatsink),
            (id::TEMP_WIFI_C, &b.wifi),
            (id::TEMP_FLASH_C, &b.flash),
            (id::TEMP_NRF_C, &b.nrf),
            (id::TEMP_CONNECTOR_C, &b.connector),
        ] {
            store.set_f32(metric, source.scaled(1000.0), now);
        }
    }

    pub(super) fn throttle(&mut self, store: &mut MetricStore, now: f64) {
        store.set_enum(id::THROTTLE_CPU, cooling(&self.cpu_cooling), now);
        store.set_enum(id::THROTTLE_GPU, cooling(&self.gpu_cooling), now);
    }

    pub(super) fn fan(&mut self, store: &mut MetricStore, now: f64) {
        // fan1_input counts tacho pulses, two per turn (as SteamOS's own fan control reads it).
        store.set_f32(id::FAN_RPM, self.fan.scaled(2.0), now);
    }

    pub(super) fn uptime(&mut self, store: &mut MetricStore, now: f64) {
        let text = self.uptime.read(128).unwrap_or_default();
        match text.split_whitespace().next().and_then(|s| s.parse::<f64>().ok()).filter(|s| *s >= 0.0) {
            Some(seconds) => store.set_i32(id::UPTIME_S, seconds as i32, now),
            None => store.set_na(id::UPTIME_S, Reason::ReadFailed, now),
        };
    }

    pub(super) fn gpu_memory(&mut self, store: &mut MetricStore, now: f64) {
        // Without a gem file this user can read it is not there, never a made-up 0.
        let Some(path) = &self.gem else {
            store.set_na(id::GPU_MEM_GIB, Reason::SensorMissing, now);
            return;
        };
        let text = std::fs::read(path).unwrap_or_default();
        let bytes = math::gem_resident_bytes(&String::from_utf8_lossy(&text));
        store.set_f32(id::GPU_MEM_GIB, bytes / (1024.0 * 1024.0 * 1024.0), now);
    }

    /// The CPU rails' watts right now (apc0-2), NaN unless all three read.
    fn cpu_rails_w(&self) -> f64 {
        let rails: Vec<f64> = self
            .rails
            .iter()
            .filter(|r| ["apc0", "apc1", "apc2"].contains(&r.label.as_str()))
            .map(|r| r.watts.scaled(1e6))
            .collect();
        if rails.len() == 3 {
            rails.iter().sum()
        } else {
            f64::NAN
        }
    }

    pub(super) fn self_cost(&mut self, store: &mut MetricStore, now: f64, resumed: bool) {
        if resumed {
            self.previous_self = None;
        }
        let why = if resumed { Reason::NotSampledYet } else { Reason::ReadFailed };
        let pages = self.self_statm.read(256).and_then(|t| t.split_whitespace().nth(1)?.parse::<u64>().ok());
        let rss = pages.map_or(f64::NAN, |p| p as f64 * sysconf(libc::_SC_PAGESIZE) as f64 / (1024.0 * 1024.0));
        store.set_f32(id::SELF_RSS_MIB, rss, now);

        let cpu_s = own_cpu_s();
        let system_busy =
            self.proc_stat.read(256).and_then(|text| CpuTicks::parse(&text)).and_then(|t| t.cores[0]).map(|t| t.busy);
        let (mut pct, mut watts) = (f64::NAN, f64::NAN);
        if let Some(previous) = self.previous_self.as_ref().filter(|p| now > p.at) {
            let own = cpu_s - previous.cpu_s;
            pct = 100.0 * own / (now - previous.at);
            let ticks = sysconf(libc::_SC_CLK_TCK) as f64;
            if let (Some(busy), Some(before)) = (system_busy, previous.system_busy) {
                if busy >= before && ticks > 0.0 {
                    watts = math::self_watts(own, (busy - before) as f64 / ticks, self.cpu_rails_w());
                }
            }
        }
        store.set_f32_or(id::SELF_CPU_PCT, pct, now, why);
        store.set_f32_or(id::SELF_POWER_W, watts, now, why);
        self.previous_self = Some(SelfPrevious { cpu_s, at: now, system_busy });
    }
}
