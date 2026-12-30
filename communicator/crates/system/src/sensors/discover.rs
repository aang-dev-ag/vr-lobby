//! Finding the files. Devices are told apart by their type or name: the numbers can change between boots.

use super::*;
use crate::sysfs::{list_dir, read_small};
use std::fs::File;

fn thermal(sensors: &mut Sensors, root: &Path) {
    let dir = root.join("sys/class/thermal");
    for zone in list_dir(&dir, "thermal_zone") {
        let base = dir.join(zone);
        let kind = read_small(base.join("type"));
        let temp = || Source::open(base.join("temp"));
        let t = &mut sensors.temps;
        if kind.starts_with("cpu") {
            t.cpu.push(temp());
        } else if kind.starts_with("gpuss") {
            t.gpu.push(temp());
        } else if kind.starts_with("ddr") && !t.ddr.present() {
            t.ddr = temp();
        } else if kind.starts_with("nsph") {
            t.npu.push(temp());
        } else if kind.starts_with("camera") {
            t.camera.push(temp());
        } else if kind.starts_with("video") {
            t.video.push(temp());
        }
    }
    for device in list_dir(&dir, "cooling_device") {
        let base = dir.join(device);
        let kind = read_small(base.join("type"));
        let state = || Source::open(base.join("cur_state"));
        if kind.starts_with("cpufreq-cpu") {
            sensors.cpu_cooling.push(state());
        } else if kind.starts_with("devfreq-") && kind.contains("gpu") {
            sensors.gpu_cooling.push(state());
        }
    }
}

/// The power monitors (`max34417_*`) and the fan.
fn hwmon(sensors: &mut Sensors, root: &Path) {
    let dir = root.join("sys/class/hwmon");
    let mut rails: Vec<(String, RailSource)> = Vec::new();
    for device in list_dir(&dir, "hwmon") {
        let base = dir.join(device);
        let chip = read_small(base.join("name"));
        if !chip.starts_with("max34417") {
            if !sensors.fan.present() {
                sensors.fan = Source::open(base.join("fan1_input"));
            }
            continue;
        }
        // The chip's own voltage sense: in<N>_label carries the label of its power channel, so match by label.
        let volts: Vec<(String, PathBuf)> = (0..=8)
            .map(|n| (read_small(base.join(format!("in{n}_label"))), base.join(format!("in{n}_input"))))
            .filter(|(label, _)| !label.is_empty())
            .collect();
        for n in 1..=8 {
            let input = base.join(format!("power{n}_input"));
            if !input.exists() {
                continue;
            }
            let mut label = read_small(base.join(format!("power{n}_label")));
            if label.is_empty() {
                label = format!("power{n}");
            }
            if label == "unused" {
                continue;
            }
            let volts = volts.iter().find(|(l, _)| *l == label).map(|(_, path)| Source::open(path)).unwrap_or_default();
            rails.push((chip.clone(), RailSource { label, watts: Source::open(input), volts }));
        }
    }
    // By chip, so they are shown in the same order every time.
    rails.sort_by(|a, b| a.0.cmp(&b.0));
    sensors.rails = rails.into_iter().map(|(_, rail)| rail).collect();
}

fn clocks(sensors: &mut Sensors, root: &Path) {
    let dir = root.join("sys/devices/system/cpu/cpufreq");
    for policy in list_dir(&dir, "policy") {
        let base = dir.join(policy);
        sensors.clusters.push(Cluster {
            current: Source::open(base.join("scaling_cur_freq")),
            max: Source::open(base.join("scaling_max_freq")),
            // Never changes, so read once.
            hw_max_mhz: Source::open(base.join("cpuinfo_max_freq")).scaled(1000.0),
        });
    }
    let dir = root.join("sys/class/devfreq");
    if let Some(device) = list_dir(&dir, "").into_iter().find(|name| name.contains("gpu")) {
        let base = dir.join(device);
        sensors.gpu_clock = Source::open(base.join("cur_freq"));
        sensors.gpu_max_mhz = read_small(base.join("max_freq")).parse::<f64>().ok().map(|hz| hz / 1e6);
    }
}

fn power_supplies(sensors: &mut Sensors, root: &Path) {
    let dir = root.join("sys/class/power_supply");
    for name in list_dir(&dir, "") {
        let base = dir.join(&name);
        let open = |file: &str| Source::open(base.join(file));
        let kind = read_small(base.join("type"));
        if kind == "Battery" && sensors.battery.is_none() {
            sensors.battery = Some(Battery {
                capacity: open("capacity"),
                voltage: open("voltage_now"),
                current: open("current_now"),
                temp: open("temp"),
                status: open("status"),
                current_avg: open("current_avg"),
                charge_now: open("charge_now"),
                charge_full: open("charge_full"),
                charge_design: open("charge_full_design"),
                health: open("health"),
                cycles: open("cycle_count"),
            });
        } else if name.contains("charger") && sensors.charger.is_none() {
            sensors.charger = Some(Charger {
                online: open("online"),
                status_detailed: open("status_detailed"),
                enable: open("charging_enable"),
                pause: open("charging_pause"),
                current: open("constant_charge_current"),
                current_max: open("constant_charge_current_max"),
            });
        } else if (name.starts_with("tcpm-source-psy") || kind == "USB") && sensors.usb.is_none() {
            sensors.usb = Some(UsbSource {
                online: open("online"),
                usb_type: open("usb_type"),
                voltage: open("voltage_now"),
                current_max: open("current_max"),
                ..UsbSource::default()
            });
        }
    }
}

fn adc(sensors: &mut Sensors, root: &Path) {
    let dir = root.join("sys/bus/iio/devices");
    let found = list_dir(&dir, "iio:device")
        .into_iter()
        .map(|device| dir.join(device))
        .find(|base| read_small(base.join("name")) == "c400000.spmi:pmic@0:vadc@9000");
    let Some(base) = found else { return };
    let open = |file: &str| Source::open(base.join(file));
    // display_right reads nonsense (−17 °C), so it is left out.
    sensors.board = BoardTemps {
        display: open("in_temp_display_left_therm_input"),
        exhaust: open("in_temp_pcba_at_fan_exhaust_input"),
        heatsink: open("in_temp_pcba_at_heat_sink_fins_input"),
        wifi: open("in_temp_pcba_at_wifi_input"),
        flash: open("in_temp_pcba_at_flash_input"),
        nrf: open("in_temp_pcba_at_nrf_input"),
        connector: open("in_temp_pcba_at_40pin_connector_input"),
    };
    if let Some(usb) = &mut sensors.usb {
        usb.in_volts = open("in_voltage_pm8550b_usb_sns_v_div_16_input");
        usb.in_amps = open("in_current_pm8550b_iin_fb_input");
    }
}

pub(super) fn discover(root: &Path) -> Sensors {
    let mut sensors = Sensors::default();
    thermal(&mut sensors, root);
    hwmon(&mut sensors, root);
    clocks(&mut sensors, root);
    power_supplies(&mut sensors, root);
    adc(&mut sensors, root);
    sensors.proc_stat = Source::open(root.join("proc/stat"));
    sensors.meminfo = Source::open(root.join("proc/meminfo"));
    sensors.uptime = Source::open(root.join("proc/uptime"));
    sensors.self_statm = Source::open(root.join("proc/self/statm"));
    sensors.gem = ["0", "128"]
        .iter()
        .map(|minor| root.join(format!("sys/kernel/debug/dri/{minor}/gem")))
        .find(|path| File::open(path).is_ok());
    sensors
}
