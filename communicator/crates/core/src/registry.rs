//! The one table saying which widget owns each metric and which source reads it, and the second one for widgets that
//! also show metrics of others.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use crate::metric::{id, MetricDef, SourceId as S, WidgetType as W, WireType, PER_UPDATE_MS};

const BOARD_MS: u32 = 5000;
/// The power monitor updates every 1.5-2 s.
const POWER_MS: u32 = 2000;
const CHARGE_MS: u32 = 5000;
const SECOND_MS: u32 = 1000;
const SELF_MS: u32 = 2000;
/// A safety net: the scene-app event updates it at once.
const SCENE_APP_MS: u32 = 5000;
/// One /proc scan costs 5-8 ms on the Frame.
const PROCESS_MS: u32 = 2000;
const NET_MS: u32 = 2000;
const CONTROLLER_MS: u32 = 10_000;
/// The kernel walks every GPU buffer (about 6 ms of system time).
const GPU_MEM_MS: u32 = 5000;
/// Never scheduled: set once at start.
const SESSION_LOG_MS: u32 = 60_000;
/// The lobby asks for a read whenever something changes; this is the net under that.
const LOBBY_MS: u32 = 1000;

fn defs() -> Vec<MetricDef> {
    use WireType::{Enum as E, ShortString as T, F32 as F, I32 as I};
    let mut out = Vec::new();
    let mut add = |id: u16, name: String, unit: &'static str, owner: W, source: S, interval_ms: u32, kind: WireType| {
        // The table lives as long as the program.
        let name: &'static str = Box::leak(name.into_boxed_str());
        out.push(MetricDef { id, name, unit, owner, source, interval_ms, kind });
    };
    macro_rules! group {
        ($owner:expr; $(($id:expr, $name:expr, $unit:expr, $source:ident, $ms:expr, $kind:expr)),* $(,)?) => {
            $( add($id, String::from($name), $unit, $owner, S::$source, $ms, $kind); )*
        };
    }
    let tick = PER_UPDATE_MS;
    group!(W::Frame;
        (id::FRAME_APP_FPS, "frame.app_fps", "fps", FrameTiming, tick, F),
        (id::FRAME_DISPLAY_HZ, "frame.display_hz", "Hz", FrameTiming, tick, F),
        (id::FRAME_GPU_MS, "frame.gpu_ms", "ms", FrameTiming, tick, F),
        (id::FRAME_CPU_MS, "frame.cpu_ms", "ms", FrameTiming, tick, F),
        (id::FRAME_GPU_MAX_MS, "frame.gpu_max_ms", "ms", FrameTiming, tick, F),
        (id::FRAME_CPU_MAX_MS, "frame.cpu_max_ms", "ms", FrameTiming, tick, F),
        (id::FRAME_REPROJECTED_PCT, "frame.reprojected_pct", "%", FrameTiming, tick, F),
        (id::FRAME_DROPPED, "frame.dropped", "", FrameTiming, tick, I),
        (id::FRAME_THROTTLED, "frame.throttled", "", FrameTiming, tick, E),
        (id::FRAME_COUNT, "frame.frames", "", FrameTiming, tick, I),
    );
    group!(W::Cpu;
        (id::CPU_USAGE_PCT, "cpu.usage_pct", "%", CpuLoad, tick, F),
        (id::CPU_MAX_CORE_PCT, "cpu.max_core_pct", "%", CpuLoad, tick, F),
        (id::CPU_FASTEST_CLOCK_MHZ, "cpu.fastest_clock_mhz", "MHz", CpuClock, tick, F),
    );
    for core in 0..id::CPU_CORE_SLOTS {
        add(id::CPU_CORE0_PCT + core, format!("cpu.core{core}_pct"), "%", W::Cpu, S::CpuLoad, tick, F);
    }
    for (base, what) in [
        (id::CPU_CLUSTER0_MHZ, "mhz"),
        (id::CPU_CLUSTER0_MAX_MHZ, "max_mhz"),
        (id::CPU_CLUSTER0_HW_MAX_MHZ, "hw_max_mhz"),
    ] {
        for cluster in 0..id::CPU_CLUSTER_SLOTS {
            let name = format!("cpu.cluster{cluster}_{what}");
            add(base + cluster, name, "MHz", W::Cpu, S::CpuClock, tick, F);
        }
    }
    group!(W::GpuRam;
        // Frame GPU time × app fps, written by the frame-timing reader: a GPU & RAM widget alone keeps that read.
        (id::GPU_BUSY_PCT, "gpu.busy_pct", "%", FrameTiming, tick, F),
        (id::GPU_CLOCK_MHZ, "gpu.clock_mhz", "MHz", GpuClock, tick, F),
        (id::GPU_MAX_CLOCK_MHZ, "gpu.max_clock_mhz", "MHz", GpuClock, tick, F),
        (id::RAM_USED_GIB, "ram.used_gib", "GiB", Ram, tick, F),
        (id::RAM_TOTAL_GIB, "ram.total_gib", "GiB", Ram, tick, F),
    );
    group!(W::Power;
        (id::POWER_VPH_W, "power.vph_w", "W", Power, POWER_MS, F),
        (id::POWER_RAILS_W, "power.rails_w", "W", Power, POWER_MS, F),
        (id::POWER_UNMEASURED_W, "power.unmeasured_w", "W", Power, POWER_MS, F),
        (id::POWER_VPH_V, "power.vph_v", "V", Power, POWER_MS, F),
    );
    let rails = ["apc0", "apc1", "apc2", "gfx", "nsp1", "nsp2", "s1c", "s3c", "s6c", "bob"];
    for (rail, at) in rails.iter().zip(id::POWER_APC0_W..) {
        add(at, format!("power.{rail}_w"), "W", W::Power, S::Power, POWER_MS, F);
        let volts = at + id::POWER_RAIL_VOLTS_OFFSET;
        add(volts, format!("power.{rail}_v"), "V", W::Power, S::Power, POWER_MS, F);
    }
    group!(W::Battery;
        (id::BATTERY_PCT, "battery.pct", "%", Battery, CHARGE_MS, F),
        (id::BATTERY_VOLTAGE_V, "battery.voltage_v", "V", Battery, CHARGE_MS, F),
        (id::BATTERY_CURRENT_MA, "battery.current_ma", "mA", Battery, CHARGE_MS, F),
        (id::BATTERY_STATUS, "battery.status", "", Battery, CHARGE_MS, E),
        (id::BATTERY_CHARGER_ONLINE, "battery.charger_online", "", Battery, CHARGE_MS, E),
        (id::BATTERY_POWER_W, "battery.power_w", "W", Battery, CHARGE_MS, F),
        (id::BATTERY_CHARGE_NOW_MAH, "battery.charge_now_mah", "mAh", Battery, CHARGE_MS, F),
        (id::BATTERY_CHARGE_FULL_MAH, "battery.charge_full_mah", "mAh", Battery, CHARGE_MS, F),
        (id::BATTERY_CHARGE_DESIGN_MAH, "battery.charge_design_mah", "mAh", Battery, CHARGE_MS, F),
        (id::BATTERY_TIME_TO_FULL_S, "battery.time_to_full_s", "s", Battery, CHARGE_MS, I),
        (id::BATTERY_TIME_TO_EMPTY_S, "battery.time_to_empty_s", "s", Battery, CHARGE_MS, I),
        (id::BATTERY_HEALTH, "battery.health", "", Battery, CHARGE_MS, T),
        (id::BATTERY_CYCLES, "battery.cycles", "", Battery, CHARGE_MS, I),
        (id::BATTERY_CHARGER_MODE, "battery.charger_mode", "", Battery, CHARGE_MS, T),
        (id::BATTERY_SET_CURRENT_A, "battery.set_current_a", "A", Battery, CHARGE_MS, F),
        (id::BATTERY_SET_CURRENT_MAX_A, "battery.set_current_max_a", "A", Battery, CHARGE_MS, F),
        (id::BATTERY_USB_TYPE, "battery.usb_type", "", Battery, CHARGE_MS, T),
        (id::BATTERY_PLUGGED, "battery.plugged", "", Battery, CHARGE_MS, E),
        (id::BATTERY_PD_OFFERED_V, "battery.pd_offered_v", "V", Battery, CHARGE_MS, F),
        (id::BATTERY_PD_OFFERED_A, "battery.pd_offered_a", "A", Battery, CHARGE_MS, F),
        (id::BATTERY_PD_OFFERED_W, "battery.pd_offered_w", "W", Battery, CHARGE_MS, F),
        (id::BATTERY_INPUT_V, "battery.input_v", "V", Battery, CHARGE_MS, F),
        (id::BATTERY_INPUT_A, "battery.input_a", "A", Battery, CHARGE_MS, F),
        (id::BATTERY_INPUT_W, "battery.input_w", "W", Battery, CHARGE_MS, F),
        (id::BATTERY_SAG_V, "battery.sag_v", "V", Battery, CHARGE_MS, F),
    );
    group!(W::Temp;
        (id::TEMP_CPU_C, "temp.cpu_c", "°C", Temps, tick, F),
        (id::TEMP_GPU_C, "temp.gpu_c", "°C", Temps, tick, F),
        (id::TEMP_DDR_C, "temp.ddr_c", "°C", Temps, tick, F),
        (id::TEMP_BATTERY_C, "temp.battery_c", "°C", Battery, CHARGE_MS, F),
        (id::TEMP_DISPLAY_C, "temp.display_c", "°C", BoardTemps, BOARD_MS, F),
        (id::TEMP_EXHAUST_C, "temp.exhaust_c", "°C", BoardTemps, BOARD_MS, F),
        (id::TEMP_HEATSINK_C, "temp.heatsink_c", "°C", BoardTemps, BOARD_MS, F),
        (id::THROTTLE_CPU, "temp.throttle_cpu", "", Throttle, tick, E),
        (id::THROTTLE_GPU, "temp.throttle_gpu", "", Throttle, tick, E),
        (id::FAN_RPM, "temp.fan_rpm", "rpm", Fan, tick, F),
        (id::TEMP_NPU_C, "temp.npu_c", "°C", Temps, tick, F),
        (id::TEMP_CAMERA_C, "temp.camera_c", "°C", Temps, tick, F),
        (id::TEMP_VIDEO_C, "temp.video_c", "°C", Temps, tick, F),
        (id::TEMP_WIFI_C, "temp.wifi_c", "°C", BoardTemps, BOARD_MS, F),
        (id::TEMP_FLASH_C, "temp.flash_c", "°C", BoardTemps, BOARD_MS, F),
        (id::TEMP_NRF_C, "temp.nrf_c", "°C", BoardTemps, BOARD_MS, F),
        (id::TEMP_CONNECTOR_C, "temp.connector_c", "°C", BoardTemps, BOARD_MS, F),
    );
    group!(W::CpuItems;
        (id::PROC_SCANNED, "cpu_items.scanned", "", Processes, PROCESS_MS, I),
        (id::PROC_VANISHED, "cpu_items.vanished", "", Processes, PROCESS_MS, I),
        (id::PROC_SCAN_MS, "cpu_items.scan_ms", "ms", Processes, PROCESS_MS, F),
        (id::CPU_ITEMS_ROWS, "cpu_items.rows", "", Processes, PROCESS_MS, I),
    );
    group!(W::RamItems; (id::RAM_ITEMS_ROWS, "ram_items.rows", "", Processes, PROCESS_MS, I));
    group!(W::Network;
        (id::NET_INTERFACE_UP, "net.interface_up", "", Network, NET_MS, E),
        (id::NET_CONNECTED, "net.connected", "", Network, NET_MS, E),
        (id::NET_HOME_WIFI, "net.home_wifi", "", Network, NET_MS, E),
        (id::NET_SIGNAL_DBM, "net.signal_dbm", "dBm", Network, NET_MS, F),
        (id::NET_TX_LINK_MBPS, "net.tx_link_mbps", "Mbps", Network, NET_MS, F),
        (id::NET_RX_LINK_MBPS, "net.rx_link_mbps", "Mbps", Network, NET_MS, F),
        (id::NET_RX_MBPS, "net.rx_mbps", "Mbps", Network, NET_MS, F),
        (id::NET_TX_MBPS, "net.tx_mbps", "Mbps", Network, NET_MS, F),
    );
    let adapter = [
        ("present", "", E),
        ("connected", "", E),
        ("rx_mbps", "Mbps", F),
        ("tx_mbps", "Mbps", F),
        ("tx_link_mbps", "Mbps", F),
        ("rx_link_mbps", "Mbps", F),
        ("signal_dbm", "dBm", F),
        ("ip", "", T),
        ("freq_mhz", "MHz", I),
        ("channel", "", I),
        ("width_mhz", "MHz", I),
        ("band", "", E),
        ("ifname", "", T),
    ];
    for (base, link) in [(id::NET_DONGLE_BASE, "dongle"), (id::NET_HOME_BASE, "home")] {
        for ((what, unit, kind), at) in adapter.iter().zip(base..) {
            add(at, format!("net.{link}.{what}"), unit, W::Network, S::Network, NET_MS, *kind);
        }
    }
    group!(W::General;
        (id::CTRL_LEFT_PCT, "general.controller_left_pct", "%", Controllers, CONTROLLER_MS, F),
        (id::CTRL_LEFT_CHARGING, "general.controller_left_charging", "", Controllers, CONTROLLER_MS, E),
        (id::CTRL_RIGHT_PCT, "general.controller_right_pct", "%", Controllers, CONTROLLER_MS, F),
        (id::CTRL_RIGHT_CHARGING, "general.controller_right_charging", "", Controllers, CONTROLLER_MS, E),
        (id::CLOCK, "general.clock", "", Clock, SECOND_MS, T),
        (id::SCENE_APP_KEY, "general.app_key", "", SceneApp, SCENE_APP_MS, T),
        (id::SCENE_APP_NAME, "general.app_name", "", SceneApp, SCENE_APP_MS, T),
        (id::SCENE_PID, "general.scene_pid", "", SceneApp, SCENE_APP_MS, I),
        (id::SESSION_ID, "general.session_id", "", SceneApp, SCENE_APP_MS, I),
        (id::SESSION_START_UNIX, "general.session_start_unix", "s", SceneApp, SCENE_APP_MS, I),
        (id::UPTIME_S, "general.uptime_s", "s", Uptime, SECOND_MS, I),
        (id::SELF_CPU_PCT, "general.self_cpu_pct", "%", SelfCost, SELF_MS, F),
        (id::SELF_RSS_MIB, "general.self_rss_mib", "MiB", SelfCost, SELF_MS, F),
        (id::SELF_POWER_W, "general.self_power_est_w", "W", SelfCost, SELF_MS, F),
        (id::LAST_POWER_OFF, "general.last_power_off", "", SessionLog, SESSION_LOG_MS, T),
        (id::CRASH_LOG_NOTE, "general.crash_log_note", "", SessionLog, SESSION_LOG_MS, T),
    );
    group!(W::Overview;
        (id::SESSION_REPROJ_PCT, "session.reprojected_pct", "%", SessionStats, SECOND_MS, F),
        (id::SESSION_DROPPED, "session.dropped", "", SessionStats, SECOND_MS, I),
        (id::SESSION_DROP_RECENT, "session.dropped_recently", "", SessionStats, SECOND_MS, E),
        (id::SESSION_SECONDS, "session.seconds", "s", SessionStats, SECOND_MS, I),
        (id::RENDER_W, "render.width_px", "px", SessionStats, SECOND_MS, F),
        (id::RENDER_H, "render.height_px", "px", SessionStats, SECOND_MS, F),
        (id::RENDER_VR_PCT, "render.steamvr_pct", "%", SessionStats, SECOND_MS, F),
        (id::RENDER_GAME_PCT, "render.game_pct", "%", SessionStats, SECOND_MS, F),
    );
    group!(W::Memory; (id::GPU_MEM_GIB, "memory.gpu_gib", "GiB", GpuMem, GPU_MEM_MS, F));
    group!(W::Lobby;
        (id::LOBBY_STATE, "lobby.state", "", Lobby, LOBBY_MS, E),
        (id::LOBBY_FRIEND_NAME, "lobby.friend_name", "", Lobby, LOBBY_MS, T),
        (id::LOBBY_FRIEND_SPEAKING, "lobby.friend_speaking", "", Lobby, LOBBY_MS, E),
        (id::LOBBY_FRIEND_MUTED, "lobby.friend_muted", "", Lobby, LOBBY_MS, E),
        (id::LOBBY_MUTED, "lobby.muted", "", Lobby, LOBBY_MS, E),
        (id::LOBBY_SPEAKING, "lobby.speaking", "", Lobby, LOBBY_MS, E),
        (id::LOBBY_CONNECTED_S, "lobby.connected_s", "s", Lobby, LOBBY_MS, I),
    );
    out
}

/// The registry of this build.
pub fn registry() -> &'static [MetricDef] {
    static REGISTRY: OnceLock<Vec<MetricDef>> = OnceLock::new();
    REGISTRY.get_or_init(defs)
}

/// The metrics a widget shows without owning them.
pub struct WidgetReads {
    pub reader: W,
    pub ids: Vec<u16>,
}

pub fn widget_reads() -> &'static [WidgetReads] {
    static READS: OnceLock<Vec<WidgetReads>> = OnceLock::new();
    READS.get_or_init(|| {
        use id::*;
        let clusters = |base: u16| (0..CPU_CLUSTER_SLOTS).map(move |i| base + i);
        vec![
            // Exactly what the fixed panel read: never uptime, its own cost, the scene app or processes.
            WidgetReads {
                reader: W::Classic,
                ids: vec![
                    FRAME_APP_FPS,
                    FRAME_DISPLAY_HZ,
                    FRAME_GPU_MS,
                    FRAME_CPU_MS,
                    FRAME_REPROJECTED_PCT,
                    FRAME_DROPPED,
                    FRAME_THROTTLED,
                    GPU_BUSY_PCT,
                    POWER_VPH_W,
                    POWER_RAILS_W,
                    FAN_RPM,
                    TEMP_CPU_C,
                    TEMP_GPU_C,
                    TEMP_BATTERY_C,
                    TEMP_DISPLAY_C,
                    TEMP_EXHAUST_C,
                    TEMP_HEATSINK_C,
                    THROTTLE_CPU,
                    THROTTLE_GPU,
                    CPU_USAGE_PCT,
                    CPU_MAX_CORE_PCT,
                    CPU_FASTEST_CLOCK_MHZ,
                    GPU_CLOCK_MHZ,
                    NET_INTERFACE_UP,
                    NET_CONNECTED,
                    NET_HOME_WIFI,
                    NET_SIGNAL_DBM,
                    NET_RX_MBPS,
                    NET_TX_MBPS,
                    NET_TX_LINK_MBPS,
                    NET_RX_LINK_MBPS,
                    BATTERY_PCT,
                    BATTERY_STATUS,
                    BATTERY_CHARGER_ONLINE,
                    CTRL_LEFT_PCT,
                    CTRL_LEFT_CHARGING,
                    CTRL_RIGHT_PCT,
                    CTRL_RIGHT_CHARGING,
                    RAM_USED_GIB,
                    RAM_TOTAL_GIB,
                    CLOCK,
                ],
            },
            WidgetReads {
                reader: W::Overview,
                ids: [
                    FRAME_APP_FPS,
                    FRAME_DISPLAY_HZ,
                    FRAME_THROTTLED,
                    FRAME_CPU_MAX_MS,
                    FRAME_GPU_MAX_MS,
                    CPU_USAGE_PCT,
                    GPU_BUSY_PCT,
                    TEMP_CPU_C,
                    TEMP_GPU_C,
                    FAN_RPM,
                    THROTTLE_CPU,
                    THROTTLE_GPU,
                ]
                .into_iter()
                .chain(clusters(CPU_CLUSTER0_MAX_MHZ))
                .chain(clusters(CPU_CLUSTER0_HW_MAX_MHZ))
                .chain([CLOCK, SCENE_APP_KEY, SCENE_APP_NAME])
                .collect(),
            },
            WidgetReads { reader: W::Memory, ids: vec![RAM_USED_GIB, RAM_TOTAL_GIB] },
            WidgetReads {
                reader: W::LinkAudio,
                ids: vec![
                    NET_CONNECTED,
                    NET_HOME_WIFI,
                    NET_SIGNAL_DBM,
                    NET_TX_MBPS,
                    NET_RX_MBPS,
                    NET_TX_LINK_MBPS,
                    NET_RX_LINK_MBPS,
                    NET_DONGLE_BASE + NET_BAND,
                    NET_HOME_BASE + NET_BAND,
                ],
            },
            WidgetReads {
                reader: W::PowerBattery,
                ids: vec![
                    POWER_VPH_W,
                    BATTERY_PLUGGED,
                    BATTERY_USB_TYPE,
                    BATTERY_INPUT_W,
                    BATTERY_PD_OFFERED_W,
                    BATTERY_CHARGER_MODE,
                    BATTERY_POWER_W,
                    BATTERY_PCT,
                    BATTERY_STATUS,
                    BATTERY_TIME_TO_FULL_S,
                    BATTERY_TIME_TO_EMPTY_S,
                    CTRL_LEFT_PCT,
                    CTRL_RIGHT_PCT,
                ],
            },
        ]
    })
}

/// The ids a widget shows without owning them.
pub fn shown_by(widget: W) -> &'static [u16] {
    widget_reads().iter().find(|r| r.reader == widget).map_or(&[], |r| &r.ids)
}

pub fn find(id: u16) -> Option<&'static MetricDef> {
    static INDEX: OnceLock<HashMap<u16, usize>> = OnceLock::new();
    let index = INDEX.get_or_init(|| registry().iter().enumerate().map(|(i, d)| (d.id, i)).collect());
    index.get(&id).map(|&i| &registry()[i])
}

/// One line per broken rule; empty when the tables are sound.
pub fn validate(defs: &[MetricDef], reads: &[WidgetReads]) -> Vec<String> {
    let mut problems = Vec::new();
    let mut ids = HashSet::new();
    let mut names: HashMap<&str, W> = HashMap::new();
    for def in defs {
        let label = format!("metric {} ({})", def.id, def.name);
        if !ids.insert(def.id) {
            problems.push(format!("{label}: id is used more than once"));
        }
        if def.name.is_empty() {
            problems.push(format!("{label}: has no name"));
        }
        if def.owner == W::None {
            problems.push(format!("{label}: has no owner widget"));
        }
        if let Some(owner) = names.insert(def.name, def.owner) {
            problems.push(if owner == def.owner {
                format!("{label}: name is registered more than once")
            } else {
                format!("{label}: has two owners ({} and {})", owner.name(), def.owner.name())
            });
        }
        if def.interval_ms == 0 {
            problems.push(format!("{label}: has no read interval"));
        }
    }
    let mut readers = HashSet::new();
    for read in reads {
        let who = format!("reader {}", read.reader.name());
        if read.reader == W::None {
            problems.push(format!("{who}: not a widget type"));
        }
        if !readers.insert(read.reader) {
            problems.push(format!("{who}: listed more than once"));
        }
        let mut listed = HashSet::new();
        for &id in &read.ids {
            if !listed.insert(id) {
                problems.push(format!("{who}, metric {id}: listed more than once"));
            }
            match defs.iter().find(|d| d.id == id) {
                None => problems.push(format!("{who}, metric {id}: no such metric")),
                Some(d) if d.owner == read.reader => {
                    problems.push(format!("{who}, metric {id}: reads a metric it owns"));
                }
                Some(_) => {}
            }
        }
    }
    problems
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_compiled_tables_keep_the_rules() {
        assert_eq!(validate(registry(), widget_reads()), Vec::<String>::new());
        assert_eq!(find(id::NET_HOME_BASE + id::NET_IFNAME).unwrap().name, "net.home.ifname");
        assert_eq!(find(id::POWER_BOB_W + id::POWER_RAIL_VOLTS_OFFSET).unwrap().name, "power.bob_v");
    }

    #[test]
    fn a_broken_table_is_reported() {
        let mut broken = registry().to_vec();
        broken.push(broken[0]);
        let reads = [WidgetReads { reader: W::Frame, ids: vec![id::FRAME_APP_FPS, 9999] }];
        let problems = validate(&broken, &reads).join("\n");
        for needle in ["id is used more than once", "reads a metric it owns", "no such metric"] {
            assert!(problems.contains(needle), "{problems}");
        }
    }
}
