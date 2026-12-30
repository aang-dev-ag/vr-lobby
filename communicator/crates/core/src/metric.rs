//! The types the metric registry is made of, and the stable metric ids.
//!
//! Rules (kept by [`crate::registry::validate`], run by the tests): every id is unique and stable for ever, every
//! metric has exactly one owner widget, a source and a read interval, and a widget that reads a metric it does not
//! own declares it.

/// Widget types. They go into saved layouts. 10, 12, 13, 24 and 25 are reserved by upstream and never reused.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum WidgetType {
    None = 0,
    Frame = 1,
    Cpu = 2,
    GpuRam = 3,
    Power = 4,
    Battery = 5,
    Temp = 6,
    CpuItems = 7,
    RamItems = 8,
    Network = 9,
    General = 11,
    /// The fixed panel of upstream 0.3.x as one widget: owns nothing, reads what that panel read.
    Classic = 14,
    Overview = 20,
    Memory = 21,
    LinkAudio = 22,
    PowerBattery = 23,
    /// The call with the friend (ours, not upstream's).
    Lobby = 30,
}

impl WidgetType {
    pub fn name(self) -> &'static str {
        match self {
            WidgetType::None => "none",
            WidgetType::Frame => "Frame",
            WidgetType::Cpu => "CPU",
            WidgetType::GpuRam => "GPU & RAM",
            WidgetType::Power => "Power",
            WidgetType::Battery => "Battery",
            WidgetType::Temp => "Temp",
            WidgetType::CpuItems => "CPU items",
            WidgetType::RamItems => "RAM items",
            WidgetType::Network => "Network",
            WidgetType::General => "General",
            WidgetType::Classic => "Classic",
            WidgetType::Overview => "Overview",
            WidgetType::Memory => "Memory",
            WidgetType::LinkAudio => "Wi-Fi",
            WidgetType::PowerBattery => "Power & batteries",
            WidgetType::Lobby => "Lobby",
        }
    }
}

/// One thing that gets read: a sysfs file group, a /proc file, a netlink query, an OpenVR call.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SourceId {
    CpuLoad,
    CpuClock,
    GpuClock,
    Ram,
    Temps,
    BoardTemps,
    Throttle,
    Fan,
    Power,
    Battery,
    Network,
    FrameTiming,
    Controllers,
    Clock,
    Processes,
    SceneApp,
    Uptime,
    SelfCost,
    /// Set once at start by the session logger; never scheduled.
    SessionLog,
    SessionStats,
    GpuMem,
    Lobby,
}

impl SourceId {
    pub const COUNT: usize = 22;
    pub const ALL: [SourceId; SourceId::COUNT] = [
        SourceId::CpuLoad,
        SourceId::CpuClock,
        SourceId::GpuClock,
        SourceId::Ram,
        SourceId::Temps,
        SourceId::BoardTemps,
        SourceId::Throttle,
        SourceId::Fan,
        SourceId::Power,
        SourceId::Battery,
        SourceId::Network,
        SourceId::FrameTiming,
        SourceId::Controllers,
        SourceId::Clock,
        SourceId::Processes,
        SourceId::SceneApp,
        SourceId::Uptime,
        SourceId::SelfCost,
        SourceId::SessionLog,
        SourceId::SessionStats,
        SourceId::GpuMem,
        SourceId::Lobby,
    ];

    pub fn index(self) -> usize {
        self as usize
    }

    pub fn name(self) -> &'static str {
        match self {
            SourceId::CpuLoad => "cpu_load",
            SourceId::CpuClock => "cpu_clock",
            SourceId::GpuClock => "gpu_clock",
            SourceId::Ram => "ram",
            SourceId::Temps => "temps",
            SourceId::BoardTemps => "board_temps",
            SourceId::Throttle => "throttle",
            SourceId::Fan => "fan",
            SourceId::Power => "power",
            SourceId::Battery => "battery",
            SourceId::Network => "network",
            SourceId::FrameTiming => "frame_timing",
            SourceId::Controllers => "controllers",
            SourceId::Clock => "clock",
            SourceId::Processes => "processes",
            SourceId::SceneApp => "scene_app",
            SourceId::Uptime => "uptime",
            SourceId::SelfCost => "self_cost",
            SourceId::SessionLog => "session_log",
            SourceId::SessionStats => "session_stats",
            SourceId::GpuMem => "gpu_mem",
            SourceId::Lobby => "lobby",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WireType {
    F32,
    I32,
    /// A small unsigned code.
    Enum,
    /// At most [`SHORT_STRING_MAX`] bytes of UTF-8.
    ShortString,
}

/// The interval of what is read on every panel update; the scheduler moves it to the configured one.
pub const PER_UPDATE_MS: u32 = 500;

pub const SHORT_STRING_MAX: usize = 31;

#[derive(Clone, Copy, Debug)]
pub struct MetricDef {
    pub id: u16,
    pub name: &'static str,
    pub unit: &'static str,
    pub owner: WidgetType,
    pub source: SourceId,
    pub interval_ms: u32,
    pub kind: WireType,
}

/// Values of [`id::BATTERY_STATUS`].
pub mod battery_status {
    pub const UNKNOWN: i64 = 0;
    pub const CHARGING: i64 = 1;
    pub const DISCHARGING: i64 = 2;
    pub const FULL: i64 = 3;
    pub const NOT_CHARGING: i64 = 4;
}

/// Values of a Wi-Fi adapter's band metric.
pub mod wifi_band {
    pub const UNKNOWN: i64 = 0;
    pub const GHZ2_4: i64 = 1;
    pub const GHZ5: i64 = 2;
    pub const GHZ6: i64 = 3;
    pub const GHZ60: i64 = 4;
}

/// Metric ids, in blocks by owner widget.
pub mod id {
    pub const FRAME_APP_FPS: u16 = 100;
    pub const FRAME_DISPLAY_HZ: u16 = 101;
    pub const FRAME_GPU_MS: u16 = 102;
    pub const FRAME_CPU_MS: u16 = 103;
    pub const FRAME_GPU_MAX_MS: u16 = 104;
    pub const FRAME_CPU_MAX_MS: u16 = 105;
    pub const FRAME_REPROJECTED_PCT: u16 = 106;
    pub const FRAME_DROPPED: u16 = 107;
    /// 0 = not throttled, 1 = half rate, 2 = third.
    pub const FRAME_THROTTLED: u16 = 108;
    pub const FRAME_COUNT: u16 = 109;

    pub const CPU_USAGE_PCT: u16 = 200;
    pub const CPU_MAX_CORE_PCT: u16 = 201;
    pub const CPU_FASTEST_CLOCK_MHZ: u16 = 202;
    /// 210-217: load of core 0-7.
    pub const CPU_CORE0_PCT: u16 = 210;
    pub const CPU_CORE_SLOTS: u16 = 8;
    /// 220-223: clock of cluster 0-3.
    pub const CPU_CLUSTER0_MHZ: u16 = 220;
    /// 224-227: its current maximum (lower under a cap).
    pub const CPU_CLUSTER0_MAX_MHZ: u16 = 224;
    /// 228-231: its hardware maximum.
    pub const CPU_CLUSTER0_HW_MAX_MHZ: u16 = 228;
    pub const CPU_CLUSTER_SLOTS: u16 = 4;

    pub const GPU_BUSY_PCT: u16 = 300;
    pub const GPU_CLOCK_MHZ: u16 = 301;
    pub const GPU_MAX_CLOCK_MHZ: u16 = 302;
    pub const RAM_USED_GIB: u16 = 303;
    pub const RAM_TOTAL_GIB: u16 = 304;

    pub const POWER_VPH_W: u16 = 400;
    pub const POWER_RAILS_W: u16 = 402;
    pub const POWER_UNMEASURED_W: u16 = 403;
    pub const POWER_VPH_V: u16 = 420;
    /// Rail watts 410-419; a rail's volts are 20 further on.
    pub const POWER_RAIL_VOLTS_OFFSET: u16 = 20;
    pub const POWER_APC0_W: u16 = 410;
    pub const POWER_APC1_W: u16 = 411;
    pub const POWER_APC2_W: u16 = 412;
    pub const POWER_GFX_W: u16 = 413;
    pub const POWER_NSP1_W: u16 = 414;
    pub const POWER_NSP2_W: u16 = 415;
    pub const POWER_S1C_W: u16 = 416;
    pub const POWER_S3C_W: u16 = 417;
    pub const POWER_S6C_W: u16 = 418;
    pub const POWER_BOB_W: u16 = 419;

    pub const BATTERY_PCT: u16 = 500;
    pub const BATTERY_VOLTAGE_V: u16 = 501;
    pub const BATTERY_CURRENT_MA: u16 = 502;
    pub const BATTERY_STATUS: u16 = 503;
    pub const BATTERY_CHARGER_ONLINE: u16 = 504;
    pub const BATTERY_CHARGE_NOW_MAH: u16 = 505;
    pub const BATTERY_CHARGE_FULL_MAH: u16 = 506;
    pub const BATTERY_CHARGE_DESIGN_MAH: u16 = 507;
    /// + into the battery, − out of it.
    pub const BATTERY_POWER_W: u16 = 508;
    pub const BATTERY_TIME_TO_FULL_S: u16 = 509;
    pub const BATTERY_TIME_TO_EMPTY_S: u16 = 510;
    pub const BATTERY_HEALTH: u16 = 511;
    pub const BATTERY_CYCLES: u16 = 512;
    pub const BATTERY_CHARGER_MODE: u16 = 513;
    pub const BATTERY_SET_CURRENT_A: u16 = 514;
    pub const BATTERY_SET_CURRENT_MAX_A: u16 = 515;
    pub const BATTERY_USB_TYPE: u16 = 516;
    pub const BATTERY_PLUGGED: u16 = 517;
    pub const BATTERY_PD_OFFERED_V: u16 = 518;
    pub const BATTERY_PD_OFFERED_A: u16 = 519;
    pub const BATTERY_PD_OFFERED_W: u16 = 520;
    pub const BATTERY_INPUT_V: u16 = 521;
    pub const BATTERY_INPUT_A: u16 = 522;
    pub const BATTERY_INPUT_W: u16 = 523;
    pub const BATTERY_SAG_V: u16 = 524;

    pub const TEMP_CPU_C: u16 = 600;
    pub const TEMP_GPU_C: u16 = 601;
    pub const TEMP_DDR_C: u16 = 602;
    pub const TEMP_BATTERY_C: u16 = 603;
    pub const TEMP_DISPLAY_C: u16 = 604;
    pub const TEMP_EXHAUST_C: u16 = 605;
    pub const TEMP_HEATSINK_C: u16 = 606;
    pub const THROTTLE_CPU: u16 = 607;
    pub const THROTTLE_GPU: u16 = 608;
    pub const FAN_RPM: u16 = 609;
    pub const TEMP_NPU_C: u16 = 610;
    pub const TEMP_CAMERA_C: u16 = 611;
    pub const TEMP_VIDEO_C: u16 = 612;
    pub const TEMP_WIFI_C: u16 = 613;
    pub const TEMP_FLASH_C: u16 = 614;
    pub const TEMP_NRF_C: u16 = 615;
    pub const TEMP_CONNECTOR_C: u16 = 616;

    pub const PROC_SCANNED: u16 = 700;
    pub const PROC_VANISHED: u16 = 701;
    pub const PROC_SCAN_MS: u16 = 702;
    pub const CPU_ITEMS_ROWS: u16 = 703;
    pub const RAM_ITEMS_ROWS: u16 = 800;

    pub const NET_INTERFACE_UP: u16 = 900;
    pub const NET_CONNECTED: u16 = 901;
    pub const NET_HOME_WIFI: u16 = 902;
    pub const NET_SIGNAL_DBM: u16 = 903;
    pub const NET_TX_LINK_MBPS: u16 = 904;
    pub const NET_RX_LINK_MBPS: u16 = 905;
    pub const NET_RX_MBPS: u16 = 906;
    pub const NET_TX_MBPS: u16 = 907;
    /// The dongle access point: 910-922, offsets below.
    pub const NET_DONGLE_BASE: u16 = 910;
    /// Home Wi-Fi: 930-942.
    pub const NET_HOME_BASE: u16 = 930;
    pub const NET_PRESENT: u16 = 0;
    pub const NET_HAS_PEER: u16 = 1;
    pub const NET_RX: u16 = 2;
    pub const NET_TX: u16 = 3;
    pub const NET_TX_LINK: u16 = 4;
    pub const NET_RX_LINK: u16 = 5;
    pub const NET_SIGNAL: u16 = 6;
    pub const NET_IP: u16 = 7;
    pub const NET_FREQ: u16 = 8;
    pub const NET_CHANNEL: u16 = 9;
    pub const NET_WIDTH: u16 = 10;
    pub const NET_BAND: u16 = 11;
    pub const NET_IFNAME: u16 = 12;
    pub const NET_ADAPTER_COUNT: u16 = 13;

    pub const CTRL_LEFT_PCT: u16 = 1100;
    pub const CTRL_LEFT_CHARGING: u16 = 1101;
    pub const CTRL_RIGHT_PCT: u16 = 1102;
    pub const CTRL_RIGHT_CHARGING: u16 = 1103;
    pub const SCENE_APP_KEY: u16 = 1104;
    pub const SCENE_APP_NAME: u16 = 1105;
    pub const SCENE_PID: u16 = 1106;
    pub const SESSION_ID: u16 = 1107;
    pub const SESSION_START_UNIX: u16 = 1108;
    pub const UPTIME_S: u16 = 1110;
    /// Local "YYYY-MM-DD HH:MM:SS".
    pub const CLOCK: u16 = 1111;
    pub const SELF_CPU_PCT: u16 = 1112;
    pub const SELF_RSS_MIB: u16 = 1113;
    pub const SELF_POWER_W: u16 = 1114;
    pub const LAST_POWER_OFF: u16 = 1115;
    pub const CRASH_LOG_NOTE: u16 = 1116;

    pub const SESSION_REPROJ_PCT: u16 = 2000;
    pub const SESSION_DROPPED: u16 = 2001;
    pub const SESSION_DROP_RECENT: u16 = 2002;
    pub const SESSION_SECONDS: u16 = 2003;
    pub const RENDER_W: u16 = 2004;
    pub const RENDER_H: u16 = 2005;
    pub const RENDER_VR_PCT: u16 = 2006;
    pub const RENDER_GAME_PCT: u16 = 2007;
    pub const GPU_MEM_GIB: u16 = 2100;

    /// [`crate::store::LobbyState`].
    pub const LOBBY_STATE: u16 = 3000;
    pub const LOBBY_FRIEND_NAME: u16 = 3001;
    pub const LOBBY_FRIEND_SPEAKING: u16 = 3002;
    pub const LOBBY_FRIEND_MUTED: u16 = 3003;
    pub const LOBBY_MUTED: u16 = 3004;
    pub const LOBBY_SPEAKING: u16 = 3005;
    /// Seconds the friend has been there.
    pub const LOBBY_CONNECTED_S: u16 = 3006;
}
