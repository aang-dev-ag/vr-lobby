//! The two wireless links of the Frame: the dongle's access point (PC streaming) and home Wi-Fi, over nl80211.

mod netlink;
#[cfg(target_os = "linux")]
mod socket;
#[cfg(test)]
mod tests;

use crate::sysfs::Source;
pub use netlink::Station;

const DISCOVER_INTERVAL_S: f64 = 10.0;

#[derive(Clone, Debug)]
pub struct AdapterInfo {
    pub present: bool,
    /// It has a peer: a station on the access point, or the access point we are on.
    pub connected: bool,
    pub name: String,
    /// The first IPv4 address, empty if none.
    pub ip: String,
    pub rx_mbps: f64,
    pub tx_mbps: f64,
    pub tx_link_mbps: f64,
    pub rx_link_mbps: f64,
    pub signal_dbm: f64,
    /// The control channel's frequency, 0 if unknown.
    pub freq_mhz: u32,
    pub width_mhz: u32,
}

impl Default for AdapterInfo {
    fn default() -> Self {
        let nan = f64::NAN;
        Self {
            present: false,
            connected: false,
            name: String::new(),
            ip: String::new(),
            rx_mbps: nan,
            tx_mbps: nan,
            tx_link_mbps: nan,
            rx_link_mbps: nan,
            signal_dbm: nan,
            freq_mhz: 0,
            width_mhz: 0,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Adapters {
    /// The access point (nl80211 type AP).
    pub dongle: AdapterInfo,
    /// The station on home Wi-Fi.
    pub home: AdapterInfo,
}

/// The link in use: the dongle's if it has a peer, else home Wi-Fi.
#[derive(Clone, Debug)]
pub struct Link {
    pub interface_up: bool,
    pub connected: bool,
    pub home_wifi: bool,
    pub signal_dbm: f64,
    pub tx_link_mbps: f64,
    pub rx_link_mbps: f64,
    pub rx_mbps: f64,
    pub tx_mbps: f64,
}

pub fn combine(adapters: &Adapters) -> Link {
    let (dongle, home) = (&adapters.dongle, &adapters.home);
    let used = [dongle, home].into_iter().find(|a| a.connected);
    let empty = AdapterInfo::default();
    let a = used.unwrap_or(&empty);
    Link {
        interface_up: dongle.present || home.present,
        connected: used.is_some(),
        home_wifi: !dongle.connected && home.connected,
        signal_dbm: a.signal_dbm,
        tx_link_mbps: a.tx_link_mbps,
        rx_link_mbps: a.rx_link_mbps,
        rx_mbps: a.rx_mbps,
        tx_mbps: a.tx_mbps,
    }
}

pub fn channel_from_freq(mhz: u32) -> u32 {
    match mhz {
        2484 => 14,
        2412..=2483 => (mhz - 2407) / 5,
        5935 => 2, // the one 6 GHz channel below 5950 MHz
        5955..=7115 => (mhz - 5950) / 5,
        4910..=5895 => (mhz - 5000) / 5,
        58320..=70200 => (mhz - 56160) / 2160,
        _ => 0,
    }
}

/// The values of [`comm_core::metric::wifi_band`].
pub fn band_from_freq(mhz: u32) -> u32 {
    match mhz {
        2400..=2499 => 1,
        4900..=5924 => 2,
        5925..=7125 => 3,
        57000..=71000 => 4,
        _ => 0,
    }
}

/// Byte counters of an interface and the rate between two reads.
struct Counters {
    name: String,
    rx: Source,
    tx: Source,
    last: Option<(f64, i64, i64)>,
    rx_mbps: f64,
    tx_mbps: f64,
}

impl Default for Counters {
    fn default() -> Self {
        Self {
            name: String::new(),
            rx: Source::default(),
            tx: Source::default(),
            last: None,
            rx_mbps: f64::NAN,
            tx_mbps: f64::NAN,
        }
    }
}

impl Counters {
    fn update(&mut self, name: &str, now: f64) {
        if name != self.name {
            *self = Self { name: name.into(), ..Self::default() };
        }
        if name.is_empty() {
            return;
        }
        if !self.rx.present() {
            let base = format!("/sys/class/net/{name}/statistics");
            self.rx = Source::open(format!("{base}/rx_bytes"));
            self.tx = Source::open(format!("{base}/tx_bytes"));
        }
        let (Some(rx), Some(tx)) = (self.rx.int(), self.tx.int()) else {
            // The interface was made again: open the files again next time.
            *self = Self { name: name.into(), ..Self::default() };
            return;
        };
        (self.rx_mbps, self.tx_mbps) = match self.last {
            Some((then, last_rx, last_tx)) if now > then && rx >= last_rx && tx >= last_tx => {
                let mbps = |bytes: i64| bytes as f64 * 8.0 / 1e6 / (now - then);
                (mbps(rx - last_rx), mbps(tx - last_tx))
            }
            _ => (f64::NAN, f64::NAN),
        };
        self.last = Some((now, rx, tx));
    }
}

/// An interface as last discovered.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Interface {
    pub index: u32,
    pub name: String,
    pub freq_mhz: u32,
    pub width_mhz: u32,
    pub ip: String,
}

/// The access point and the station, `None` where there is none.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Interfaces {
    pub access_point: Option<Interface>,
    pub station: Option<Interface>,
}

#[derive(Default)]
pub struct WifiLink {
    #[cfg(target_os = "linux")]
    socket: Option<socket::Socket>,
    discovered_at: Option<f64>,
    interfaces: Interfaces,
    access_point: Counters,
    station: Counters,
}

impl WifiLink {
    pub fn reset_counters(&mut self) {
        self.access_point.last = None;
        self.station.last = None;
    }

    pub fn read(&mut self, now: f64) -> Adapters {
        let gone = [&self.interfaces.access_point, &self.interfaces.station]
            .into_iter()
            .flatten()
            .any(|i| !std::path::Path::new("/sys/class/net").join(&i.name).exists());
        if gone || self.discovered_at.is_none_or(|at| now - at >= DISCOVER_INTERVAL_S) {
            self.discovered_at = Some(now);
            // On failure the last result stays.
            if let Some(found) = self.discover() {
                self.interfaces = found;
            }
        }
        let interfaces = self.interfaces.clone();
        Adapters {
            dongle: self.adapter(interfaces.access_point, true, now),
            home: self.adapter(interfaces.station, false, now),
        }
    }

    fn adapter(&mut self, interface: Option<Interface>, access_point: bool, now: f64) -> AdapterInfo {
        let counters = if access_point { &mut self.access_point } else { &mut self.station };
        counters.update(interface.as_ref().map_or("", |i| i.name.as_str()), now);
        let (rx_mbps, tx_mbps) = (counters.rx_mbps, counters.tx_mbps);
        let Some(i) = interface else { return AdapterInfo::default() };
        let station = self.station_of(i.index, !access_point);
        let mut info = AdapterInfo {
            present: true,
            name: i.name,
            ip: i.ip,
            freq_mhz: i.freq_mhz,
            width_mhz: i.width_mhz,
            rx_mbps,
            tx_mbps,
            ..AdapterInfo::default()
        };
        if let Some(s) = station {
            info.connected = true;
            (info.signal_dbm, info.tx_link_mbps, info.rx_link_mbps) = (s.signal_dbm, s.tx_mbps, s.rx_mbps);
        }
        info
    }
}

#[cfg(not(target_os = "linux"))]
impl WifiLink {
    fn discover(&mut self) -> Option<Interfaces> {
        None
    }

    fn station_of(&mut self, _index: u32, _managed: bool) -> Option<Station> {
        None
    }
}
