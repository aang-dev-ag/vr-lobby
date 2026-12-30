//! The battery, its charger and the USB-C source.

use super::Sensors;
use crate::math::{self, ChargeInputs};
use comm_core::metric::{battery_status, id};
use comm_core::reason::Reason;
use comm_core::store::MetricStore;

fn status_code(status: &str) -> i64 {
    match status {
        "Charging" => battery_status::CHARGING,
        "Discharging" => battery_status::DISCHARGING,
        "Full" => battery_status::FULL,
        "Not charging" => battery_status::NOT_CHARGING,
        _ => battery_status::UNKNOWN,
    }
}

fn text_or(store: &mut MetricStore, metric: u16, text: &str, now: f64, why: Reason) {
    if text.is_empty() {
        store.set_na(metric, why, now);
    } else {
        store.set_text(metric, text, now);
    }
}

fn seconds_or(store: &mut MetricStore, metric: u16, seconds: f64, now: f64, why: Reason) {
    if seconds.is_nan() {
        store.set_na(metric, why, now);
    } else {
        store.set_i32(metric, seconds.round() as i32, now);
    }
}

/// What the battery files said that the charger and source also need.
struct Cell {
    have: bool,
    status: String,
    current_ma: f64,
    average_ma: f64,
    charge_now: f64,
    charge_full: f64,
}

struct Plug {
    charger: bool,
    source: bool,
}

impl Sensors {
    fn cell(&self, store: &mut MetricStore, now: f64) -> Cell {
        let empty = super::Battery::default();
        let have = self.battery.is_some();
        let b = self.battery.as_ref().unwrap_or(&empty);
        let why = if have { Reason::ReadFailed } else { Reason::SensorMissing };
        let pct = b.capacity.scaled(1.0);
        let volts = b.voltage.scaled(1e6); // µV
        let current_ma = b.current.scaled(1000.0); // µA
        let status = b.status.text();
        let charge = |s: &crate::sysfs::Source| s.scaled(1000.0); // µAh
        let (charge_now, charge_full) = (charge(&b.charge_now), charge(&b.charge_full));
        store.set_f32_or(id::BATTERY_PCT, pct, now, why);
        store.set_f32_or(id::BATTERY_VOLTAGE_V, volts, now, why);
        store.set_f32_or(id::BATTERY_CURRENT_MA, current_ma, now, why);
        store.set_f32_or(id::TEMP_BATTERY_C, b.temp.scaled(10.0), now, why);
        store.set_f32_or(id::BATTERY_POWER_W, volts * current_ma / 1000.0, now, why);
        store.set_f32_or(id::BATTERY_CHARGE_NOW_MAH, charge_now, now, why);
        store.set_f32_or(id::BATTERY_CHARGE_FULL_MAH, charge_full, now, why);
        store.set_f32_or(id::BATTERY_CHARGE_DESIGN_MAH, charge(&b.charge_design), now, why);
        text_or(store, id::BATTERY_HEALTH, &b.health.text(), now, why);
        match b.cycles.int().filter(|c| *c >= 0) {
            Some(cycles) => store.set_i32(id::BATTERY_CYCLES, cycles as i32, now),
            None => store.set_na(id::BATTERY_CYCLES, why, now),
        };
        if have {
            store.set_enum(id::BATTERY_STATUS, status_code(&status) as u32, now);
        } else {
            store.set_na(id::BATTERY_STATUS, Reason::SensorMissing, now);
        }
        Cell { have, status, current_ma, average_ma: b.current_avg.scaled(1000.0), charge_now, charge_full }
    }

    fn charger(&self, store: &mut MetricStore, cell: &Cell, now: f64) -> Plug {
        let charger = self.charger.as_ref();
        let online = |s: &crate::sysfs::Source| s.int().is_some_and(|v| v != 0);
        let plug = Plug {
            charger: charger.is_some_and(|c| online(&c.online)),
            source: self.usb.as_ref().is_some_and(|u| online(&u.online)),
        };
        let why = if charger.is_some() { Reason::ReadFailed } else { Reason::SensorMissing };
        match charger {
            Some(_) => store.set_enum(id::BATTERY_CHARGER_ONLINE, u32::from(plug.charger), now),
            None => store.set_na(id::BATTERY_CHARGER_ONLINE, Reason::SensorMissing, now),
        };
        if charger.is_some() || self.usb.is_some() {
            store.set_enum(id::BATTERY_PLUGGED, u32::from(plug.charger || plug.source), now);
        } else {
            store.set_na(id::BATTERY_PLUGGED, Reason::SensorMissing, now);
        }
        let input = ChargeInputs {
            have_battery: cell.have,
            have_charger: charger.is_some(),
            plugged: plug.charger || plug.source,
            battery_status: &cell.status,
            charging_enable: charger.and_then(|c| c.enable.int()),
            charging_pause: charger.and_then(|c| c.pause.int()),
            // About 25 lines, more than a short value.
            flags: math::parse_status_detailed(&charger.and_then(|c| c.status_detailed.read(1024)).unwrap_or_default()),
        };
        text_or(store, id::BATTERY_CHARGER_MODE, &math::charge_mode(&input), now, Reason::SensorMissing);
        let amps = |s: Option<f64>| s.unwrap_or(f64::NAN);
        store.set_f32_or(id::BATTERY_SET_CURRENT_A, amps(charger.map(|c| c.current.scaled(1e6))), now, why);
        store.set_f32_or(id::BATTERY_SET_CURRENT_MAX_A, amps(charger.map(|c| c.current_max.scaled(1e6))), now, why);
        plug
    }

    fn source(&self, store: &mut MetricStore, plug: &Plug, now: f64) {
        let usb = self.usb.as_ref();
        let (mut offered_v, mut arriving_v) = (f64::NAN, f64::NAN);
        if let Some(usb) = usb.filter(|_| plug.source) {
            offered_v = usb.voltage.scaled(1e6);
            let offered_a = usb.current_max.scaled(1e6);
            let kind = usb.usb_type.text();
            text_or(store, id::BATTERY_USB_TYPE, math::active_usb_type(&kind), now, Reason::ReadFailed);
            store.set_f32(id::BATTERY_PD_OFFERED_V, offered_v, now);
            store.set_f32(id::BATTERY_PD_OFFERED_A, offered_a, now);
            store.set_f32(id::BATTERY_PD_OFFERED_W, offered_v * offered_a, now);
        } else {
            let why = if usb.is_some() { Reason::NotConnected } else { Reason::SensorMissing };
            for metric in
                [id::BATTERY_USB_TYPE, id::BATTERY_PD_OFFERED_V, id::BATTERY_PD_OFFERED_A, id::BATTERY_PD_OFFERED_W]
            {
                store.set_na(metric, why, now);
            }
        }
        // Unplugged these channels read noise and each costs about 1.2 ms of conversion.
        if plug.charger || plug.source {
            let scaled = |s: Option<f64>| s.unwrap_or(f64::NAN);
            arriving_v = scaled(usb.map(|u| u.in_volts.scaled(1e6)));
            let amps = scaled(usb.map(|u| u.in_amps.scaled(1e6)));
            store.set_f32(id::BATTERY_INPUT_V, arriving_v, now);
            store.set_f32(id::BATTERY_INPUT_A, amps, now);
            store.set_f32(id::BATTERY_INPUT_W, arriving_v * amps, now);
        } else {
            for metric in [id::BATTERY_INPUT_V, id::BATTERY_INPUT_A, id::BATTERY_INPUT_W] {
                store.set_na(metric, Reason::NotConnected, now);
            }
        }
        if plug.source {
            store.set_f32(id::BATTERY_SAG_V, math::sag_volts(offered_v, arriving_v), now);
        } else {
            let why = if usb.is_some() { Reason::NotConnected } else { Reason::SensorMissing };
            store.set_na(id::BATTERY_SAG_V, why, now);
        }
    }

    pub(super) fn battery(&mut self, store: &mut MetricStore, now: f64) {
        let cell = self.cell(store, now);
        let plug = self.charger(store, &cell, now);
        let average = if cell.average_ma.is_nan() { cell.current_ma } else { cell.average_ma };
        let left =
            |to_full| math::time_left_s(to_full, &cell.status, average / 1000.0, cell.charge_now, cell.charge_full);
        let plugged = plug.charger || plug.source;
        let why_not_full = if !cell.have {
            Reason::SensorMissing
        } else if plugged {
            Reason::InvalidReading
        } else {
            Reason::NotConnected
        };
        seconds_or(store, id::BATTERY_TIME_TO_FULL_S, left(true), now, why_not_full);
        let why_not_empty = if cell.have { Reason::InvalidReading } else { Reason::SensorMissing };
        seconds_or(store, id::BATTERY_TIME_TO_EMPTY_S, left(false), now, why_not_empty);
        self.source(store, &plug, now);
    }
}
