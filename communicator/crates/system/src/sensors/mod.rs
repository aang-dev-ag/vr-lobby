//! The hardware sources: found once, then read into the metric store when the scheduler says so. Read only.

mod basic;
mod battery;
mod discover;
mod network;
mod power;
#[cfg(test)]
mod tests;

use crate::math::CpuTicks;
use crate::sysfs::Source;
use crate::wifi::WifiLink;
use comm_core::metric::SourceId;
use comm_core::store::MetricStore;
use std::path::{Path, PathBuf};

#[derive(Default)]
struct Temps {
    cpu: Vec<Source>,
    gpu: Vec<Source>,
    ddr: Source,
    npu: Vec<Source>,
    camera: Vec<Source>,
    video: Vec<Source>,
}

/// Temperatures of spots on the board, from the charger PMIC's ADC.
#[derive(Default)]
struct BoardTemps {
    display: Source,
    exhaust: Source,
    heatsink: Source,
    wifi: Source,
    flash: Source,
    nrf: Source,
    connector: Source,
}

struct Cluster {
    current: Source,
    /// Lower than the hardware's under a cap.
    max: Source,
    hw_max_mhz: f64,
}

struct RailSource {
    label: String,
    watts: Source,
    volts: Source,
}

#[derive(Default)]
struct Battery {
    capacity: Source,
    voltage: Source,
    current: Source,
    temp: Source,
    status: Source,
    current_avg: Source,
    charge_now: Source,
    charge_full: Source,
    charge_design: Source,
    health: Source,
    cycles: Source,
}

#[derive(Default)]
struct Charger {
    online: Source,
    status_detailed: Source,
    enable: Source,
    pause: Source,
    current: Source,
    current_max: Source,
}

/// The USB-C supply.
#[derive(Default)]
struct UsbSource {
    online: Source,
    usb_type: Source,
    voltage: Source,
    current_max: Source,
    /// What arrives, measured by the ADC.
    in_volts: Source,
    in_amps: Source,
}

struct SelfPrevious {
    cpu_s: f64,
    at: f64,
    system_busy: Option<u64>,
}

#[derive(Default)]
pub struct Sensors {
    temps: Temps,
    board: BoardTemps,
    clusters: Vec<Cluster>,
    gpu_clock: Source,
    gpu_max_mhz: Option<f64>,
    rails: Vec<RailSource>,
    fan: Source,
    battery: Option<Battery>,
    charger: Option<Charger>,
    usb: Option<UsbSource>,
    cpu_cooling: Vec<Source>,
    gpu_cooling: Vec<Source>,
    proc_stat: Source,
    meminfo: Source,
    uptime: Source,
    self_statm: Source,
    gem: Option<PathBuf>,
    previous_ticks: Option<CpuTicks>,
    previous_self: Option<SelfPrevious>,
    wifi: WifiLink,
}

impl Sensors {
    /// Finds everything under `root` (`/` on the Frame).
    pub fn discover(root: &Path) -> Self {
        discover::discover(root)
    }

    /// Reads one source into the store. `resumed` means it was not read for a while, so rates start again. False if
    /// the source is not one of the hardware's.
    pub fn read(&mut self, source: SourceId, store: &mut MetricStore, now: f64, resumed: bool) -> bool {
        match source {
            SourceId::CpuLoad => self.cpu_load(store, now, resumed),
            SourceId::CpuClock => self.cpu_clocks(store, now),
            SourceId::GpuClock => self.gpu_clock(store, now),
            SourceId::Ram => self.memory(store, now),
            SourceId::Temps => self.thermal(store, now),
            SourceId::BoardTemps => self.board_temps(store, now),
            SourceId::Throttle => self.throttle(store, now),
            SourceId::Fan => self.fan(store, now),
            SourceId::Power => self.power(store, now),
            SourceId::Battery => self.battery(store, now),
            SourceId::Network => self.network(store, now, resumed),
            SourceId::Uptime => self.uptime(store, now),
            SourceId::SelfCost => self.self_cost(store, now, resumed),
            SourceId::GpuMem => self.gpu_memory(store, now),
            SourceId::Clock => basic::clock(store, now),
            _ => return false,
        }
        true
    }

    /// What was found, for the debug dump.
    pub fn describe(&self) -> String {
        let t = &self.temps;
        let found = |s: &Source| if s.present() { "found" } else { "missing" };
        let rails: Vec<&str> = self.rails.iter().map(|r| r.label.as_str()).collect();
        format!(
            "temperatures: cpu {} gpu {} ddr {} npu {} camera {} video {}\nclocks: {} clusters, gpu {}\npower rails: {}\nfan {}, battery {}, charger {}, usb source {}\ncooling: cpu {} gpu {}\ngpu memory {}\n",
            t.cpu.len(),
            t.gpu.len(),
            found(&t.ddr),
            t.npu.len(),
            t.camera.len(),
            t.video.len(),
            self.clusters.len(),
            found(&self.gpu_clock),
            rails.join(" "),
            found(&self.fan),
            self.battery.is_some(),
            self.charger.is_some(),
            self.usb.is_some(),
            self.cpu_cooling.len(),
            self.gpu_cooling.len(),
            if self.gem.is_some() { "readable" } else { "not readable" },
        )
    }
}
