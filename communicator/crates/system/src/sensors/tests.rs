//! Against a fixture tree shaped like the Frame's.

use super::*;
use comm_core::metric::id;
use std::fs;

struct Tree(PathBuf);

impl Tree {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("comm-system-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        Self(dir)
    }

    fn file(&self, path: &str, content: &str) {
        let path = self.0.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn read(sensors: &mut Sensors, store: &mut MetricStore, sources: &[SourceId]) {
    for source in sources {
        assert!(sensors.read(*source, store, 1.0, false));
    }
}

#[test]
fn a_frame_like_tree() {
    let tree = Tree::new("sensors");
    for (zone, kind, temp) in [(0, "cpu0-thermal", "41000"), (10, "cpu1-thermal", "55000"), (2, "gpuss-0", "48000")] {
        tree.file(&format!("sys/class/thermal/thermal_zone{zone}/type"), kind);
        tree.file(&format!("sys/class/thermal/thermal_zone{zone}/temp"), temp);
    }
    tree.file("sys/class/thermal/cooling_device0/type", "cpufreq-cpu0");
    tree.file("sys/class/thermal/cooling_device0/cur_state", "2");
    let hw = "sys/class/hwmon/hwmon3";
    tree.file(&format!("{hw}/name"), "max34417_10\n");
    tree.file(&format!("{hw}/power1_label"), "vph");
    tree.file(&format!("{hw}/power1_input"), "9500000");
    tree.file(&format!("{hw}/power2_label"), "gfx");
    tree.file(&format!("{hw}/power2_input"), "2500000");
    tree.file(&format!("{hw}/in0_label"), "vph");
    tree.file(&format!("{hw}/in0_input"), "8100");
    tree.file("sys/class/hwmon/hwmon1/name", "fan");
    tree.file("sys/class/hwmon/hwmon1/fan1_input", "7000");
    let battery = "sys/class/power_supply/qcom-battery";
    for (file, value) in [
        ("type", "Battery"),
        ("capacity", "73"),
        ("status", "Discharging"),
        ("current_now", "-1000000"),
        ("voltage_now", "8000000"),
        ("charge_now", "2000000"),
    ] {
        tree.file(&format!("{battery}/{file}"), value);
    }
    tree.file("sys/devices/system/cpu/cpufreq/policy0/scaling_cur_freq", "1500000");
    tree.file("sys/devices/system/cpu/cpufreq/policy0/cpuinfo_max_freq", "3000000");
    tree.file("proc/meminfo", "MemTotal:       16777216 kB\nMemAvailable:    8388608 kB\n");
    tree.file("proc/uptime", "3600.52 100.0\n");
    tree.file("proc/stat", "cpu  100 0 0 900 0\ncpu0 100 0 0 900 0\n");

    let mut sensors = Sensors::discover(&tree.0);
    let mut store = MetricStore::new();
    use SourceId::*;
    let sources = [CpuLoad, CpuClock, GpuClock, Ram, Temps, BoardTemps, Throttle, Fan, Power, Battery, Uptime, GpuMem];
    read(&mut sensors, &mut store, &sources);
    assert_eq!(store.f32(id::TEMP_CPU_C), 55.0);
    assert_eq!(store.f32(id::TEMP_GPU_C), 48.0);
    assert!(store.f32(id::TEMP_DDR_C).is_nan());
    assert_eq!(store.int(id::THROTTLE_CPU), Some(1));
    assert_eq!(store.int(id::THROTTLE_GPU), Some(0));
    assert_eq!(store.f32(id::FAN_RPM), 3500.0);
    assert_eq!(store.f32(id::POWER_VPH_W), 9.5);
    assert!((store.f32(id::POWER_VPH_V) - 8.1).abs() < 1e-6);
    assert_eq!(store.f32(id::POWER_UNMEASURED_W), 7.0);
    assert_eq!(store.f32(id::BATTERY_PCT), 73.0);
    assert_eq!(store.f32(id::BATTERY_POWER_W), -8.0);
    assert_eq!(store.int(id::BATTERY_TIME_TO_EMPTY_S), Some(7200));
    assert_eq!(store.text(id::BATTERY_CHARGER_MODE), Some("Unplugged"));
    assert_eq!(store.f32(id::CPU_FASTEST_CLOCK_MHZ), 1500.0);
    assert_eq!(store.f32(id::CPU_CLUSTER0_HW_MAX_MHZ), 3000.0);
    assert_eq!(store.f32(id::RAM_USED_GIB), 8.0);
    assert_eq!(store.int(id::UPTIME_S), Some(3600));
    assert_eq!(store.get(id::GPU_MEM_GIB).unwrap().reason(), comm_core::reason::Reason::SensorMissing);

    // The second read of the load has something to compare with.
    assert!(store.f32(id::CPU_USAGE_PCT).is_nan());
    tree.file("proc/stat", "cpu  200 0 0 1000 0\ncpu0 200 0 0 1000 0\n");
    read(&mut sensors, &mut store, &[CpuLoad]);
    assert_eq!(store.f32(id::CPU_USAGE_PCT), 50.0);
    assert!(!sensors.read(FrameTiming, &mut store, 1.0, false));
    assert!(sensors.describe().contains("vph gfx"));
}
