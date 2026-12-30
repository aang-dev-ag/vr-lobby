//! The two wireless links into the store: the one combined link and each adapter.

use super::Sensors;
use crate::wifi::{band_from_freq, channel_from_freq, combine, AdapterInfo};
use comm_core::metric::id;
use comm_core::reason::Reason;
use comm_core::store::MetricStore;

fn adapter(store: &mut MetricStore, base: u16, a: &AdapterInfo, resumed: bool, now: f64) {
    store.set_enum(base + id::NET_PRESENT, u32::from(a.present), now);
    if !a.present {
        for offset in id::NET_HAS_PEER..id::NET_ADAPTER_COUNT {
            store.set_na(base + offset, Reason::SensorMissing, now);
        }
        return;
    }
    store.set_text(base + id::NET_IFNAME, &a.name, now);
    store.set_enum(base + id::NET_HAS_PEER, u32::from(a.connected), now);
    let first = if resumed { Reason::NotSampledYet } else { Reason::ReadFailed };
    store.set_f32_or(base + id::NET_RX, a.rx_mbps, now, first);
    store.set_f32_or(base + id::NET_TX, a.tx_mbps, now, first);
    let no_peer = if a.connected { Reason::ReadFailed } else { Reason::NotConnected };
    store.set_f32_or(base + id::NET_TX_LINK, a.tx_link_mbps, now, no_peer);
    store.set_f32_or(base + id::NET_RX_LINK, a.rx_link_mbps, now, no_peer);
    store.set_f32_or(base + id::NET_SIGNAL, a.signal_dbm, now, no_peer);
    if a.ip.is_empty() {
        store.set_na(base + id::NET_IP, Reason::NotConnected, now);
    } else {
        store.set_text(base + id::NET_IP, &a.ip, now);
    }
    if a.freq_mhz > 0 {
        store.set_i32(base + id::NET_FREQ, a.freq_mhz as i32, now);
        match channel_from_freq(a.freq_mhz) {
            0 => store.set_na(base + id::NET_CHANNEL, Reason::InvalidReading, now),
            channel => store.set_i32(base + id::NET_CHANNEL, channel as i32, now),
        };
        store.set_enum(base + id::NET_BAND, band_from_freq(a.freq_mhz), now);
    } else {
        for offset in [id::NET_FREQ, id::NET_CHANNEL, id::NET_BAND] {
            store.set_na(base + offset, Reason::NotConnected, now);
        }
    }
    if a.width_mhz > 0 {
        store.set_i32(base + id::NET_WIDTH, a.width_mhz as i32, now);
    } else {
        let why = if a.freq_mhz > 0 { Reason::ReadFailed } else { Reason::NotConnected };
        store.set_na(base + id::NET_WIDTH, why, now);
    }
}

impl Sensors {
    pub(super) fn network(&mut self, store: &mut MetricStore, now: f64, resumed: bool) {
        if resumed {
            self.wifi.reset_counters();
        }
        let adapters = self.wifi.read(now);
        let link = combine(&adapters);
        store.set_enum(id::NET_INTERFACE_UP, u32::from(link.interface_up), now);
        store.set_enum(id::NET_CONNECTED, u32::from(link.connected), now);
        store.set_enum(id::NET_HOME_WIFI, u32::from(link.home_wifi), now);
        let missing = if link.connected { Reason::ReadFailed } else { Reason::NotConnected };
        store.set_f32_or(id::NET_SIGNAL_DBM, link.signal_dbm, now, missing);
        store.set_f32_or(id::NET_TX_LINK_MBPS, link.tx_link_mbps, now, missing);
        store.set_f32_or(id::NET_RX_LINK_MBPS, link.rx_link_mbps, now, missing);
        let no_rate = match (link.connected, resumed) {
            (false, _) => Reason::NotConnected,
            (true, true) => Reason::NotSampledYet,
            (true, false) => Reason::ReadFailed,
        };
        store.set_f32_or(id::NET_RX_MBPS, link.rx_mbps, now, no_rate);
        store.set_f32_or(id::NET_TX_MBPS, link.tx_mbps, now, no_rate);
        adapter(store, id::NET_DONGLE_BASE, &adapters.dongle, resumed, now);
        adapter(store, id::NET_HOME_BASE, &adapters.home, resumed, now);
    }
}
