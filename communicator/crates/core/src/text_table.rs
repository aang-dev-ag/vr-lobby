//! The widgets' words. Drawing code holds no text of its own.
//! The panel's strings are frame-perf-overlay's (MIT); the lobby's are ours.
//! Generated from the upstream tables, then kept by hand: formats are printf-like (see `crate::printf`).

pub struct Text {
    /// before a reason: "N/A: "
    pub na_prefix: &'static str,
    pub frame: &'static str,
    pub cpu: &'static str,
    pub gpu_ram: &'static str,
    pub power: &'static str,
    pub battery: &'static str,
    pub temp: &'static str,
    pub network: &'static str,
    pub general: &'static str,
    /// connected to SteamVR, no frames yet
    pub waiting: &'static str,
    /// not connected to SteamVR
    pub no_steam_vr: &'static str,
    /// followed by %
    pub reproj: &'static str,
    /// followed by a count
    pub dropped: &'static str,
    /// before the busiest core's % (" (max core ")
    pub max_core_open: &'static str,
    /// after it (")")
    pub max_core_close: &'static str,
    /// after the big %: frame GPU ms × app fps, not the whole GPU (core/gpu_load.h)
    pub gpu_load: &'static str,
    pub clock: &'static str,
    pub ram: &'static str,
    /// sum of measured rails, followed by W
    pub rails: &'static str,
    /// the gauge % vs Steam's number
    pub battery_note: &'static str,
    /// W into the battery
    pub flow_in: &'static str,
    /// W out of it
    pub flow_out: &'static str,
    pub status_charging: &'static str,
    pub status_discharging: &'static str,
    pub status_full: &'static str,
    pub status_plugged: &'static str,
    pub status_idle: &'static str,
    /// after the big CPU temperature ("°C CPU")
    pub cpu_temp_unit: &'static str,
    pub celsius: &'static str,
    pub fan: &'static str,
    /// badge, followed by CPU / GPU / CPU+GPU
    pub thermal_limit: &'static str,
    /// both throttled
    pub cpu_and_gpu: &'static str,
    pub t_ddr: &'static str,
    pub t_battery: &'static str,
    pub t_display: &'static str,
    pub t_exhaust: &'static str,
    pub t_heatsink: &'static str,
    /// the Steam Link dongle has a peer
    pub link_dongle: &'static str,
    /// home Wi-Fi (also when neither is connected)
    pub link_home: &'static str,
    pub not_connected: &'static str,
    /// PHY rate, followed by tx/rx
    pub link: &'static str,
    pub controllers: &'static str,
    pub left: &'static str,
    pub right: &'static str,
    pub time: &'static str,
    /// title of widget 7
    pub cpu_items: &'static str,
    /// title of widget 8
    pub ram_items: &'static str,
    /// Frame times: between the average and the worst ("ms · max")
    pub ms_max_sep: &'static str,
    /// CPU cluster under a Playtime cap, followed by the hardware max GHz
    pub capped: &'static str,
    /// Power: vph minus the measured rails
    pub unmeasured: &'static str,
    /// Battery rows
    pub charge: &'static str,
    /// after the charge: "(design N)"
    pub design: &'static str,
    pub to_full: &'static str,
    pub to_empty: &'static str,
    pub health: &'static str,
    pub cycles: &'static str,
    pub charger: &'static str,
    pub set_current: &'static str,
    pub usb: &'static str,
    pub unplugged: &'static str,
    pub pd_offered: &'static str,
    pub arriving: &'static str,
    pub sag: &'static str,
    /// after the sag volts when it's 10% or more of the offered volts
    pub sag_high: &'static str,
    /// Temp spots
    pub t_npu: &'static str,
    pub t_camera: &'static str,
    pub t_video: &'static str,
    pub t_wifi: &'static str,
    pub t_flash: &'static str,
    pub t_nrf: &'static str,
    pub t_connector: &'static str,
    /// CPU items' column heading
    pub pct_of_core: &'static str,
    /// RAM items' column heading
    pub rss: &'static str,
    /// Network, followed by the address
    pub ip: &'static str,
    /// General rows
    pub uptime: &'static str,
    pub app: &'static str,
    /// no scene app (SteamVR Home)
    pub no_app: &'static str,
    pub hud_cost: &'static str,
    /// CPU / RAM items with Hide system: hide_rules.json didn't load
    pub hide_rules_error: &'static str,
    /// General (full card): the last power-off reason
    pub power_off: &'static str,
    /// General (full card): a crash log was kept at start
    pub crash_log: &'static str,
    /// "%lld h %02lld min" (hours, minutes)
    pub duration_hours_format: &'static str,
    /// "%lld min %02lld s" (minutes, seconds)
    pub duration_minutes_format: &'static str,
    /// "fps avg %.1f · %.0f dropped"
    pub card_fps_format: &'static str,
    /// "Power avg %.1f W · peak %.1f W"
    pub card_power_format: &'static str,
    /// "Battery %.0f%% to %.0f%% (%+.0f points)"
    pub card_battery_format: &'static str,
    /// "Peak ", then the peak temperatures
    pub card_peak: &'static str,
    /// the peak temperatures' names
    pub card_cpu: &'static str,
    pub card_gpu: &'static str,
    pub card_battery: &'static str,
    /// "Last: ", then the game and its duration
    pub last_session: &'static str,
    /// "Battery %.0f%% to %.0f%%"
    pub short_battery_format: &'static str,
    /// "peak CPU %.0f °C"
    pub short_peak_cpu_format: &'static str,
    /// the session of PC streaming (its files keep "PC stream")
    pub pc_stream: &'static str,
    /// "Crash log kept (%s)", the time as hh:mm
    pub crash_log_kept_format: &'static str,
    /// "Normal restart"
    pub power_off_restart: &'static str,
    /// "Normal shutdown"
    pub power_off_shutdown: &'static str,
    /// title (palette chip, editor)
    pub classic: &'static str,
    /// Frame row: followed by a count ("Drop ")
    pub c_dropped: &'static str,
    /// Temp row: battery temperature
    pub c_batt_temp: &'static str,
    /// Temp row: near the display
    pub c_display: &'static str,
    /// Temp row: exhaust
    pub c_exhaust: &'static str,
    /// Temp row: heatsink
    pub c_heatsink: &'static str,
    /// link line: the Steam Link dongle has a peer
    pub c_direct: &'static str,
    /// link line: PHY rate, followed by tx/rx
    pub c_rate: &'static str,
    /// battery line: before the headset's %
    pub c_battery: &'static str,
    /// battery line: neither controller is there
    pub c_no_controllers: &'static str,
    /// battery line: before the memory, right-aligned
    pub c_memory: &'static str,
    /// the clock line's label
    pub c_clock: &'static str,
    /// titles (the editor; Memory's is also on its card)
    pub overview: &'static str,
    pub memory: &'static str,
    /// widget 22: the fork's Wi-Fi/Audio card, its Wi-Fi half
    pub wifi: &'static str,
    pub power_battery: &'static str,
    /// the headset's name: the pill after the fps and the strips' box
    pub r_frame: &'static str,
    /// the small boxes' labels: reprojected since the game started
    pub r_reprojected: &'static str,
    /// frames dropped since the game started
    pub r_dropped: &'static str,
    /// render resolution · SteamVR's setting
    pub r_resolution: &'static str,
    /// the game's own resolution setting
    pub r_multiplier: &'static str,
    /// SteamVR's resolution on Auto
    pub r_auto: &'static str,
    /// the fps line's pill while SteamVR throttles the app ("1/%d rate")
    pub r_rate_format: &'static str,
    /// the strips' box pill
    pub r_thermal_limit: &'static str,
    /// the strips' box pill: the fastest cluster's max, GHz ("Capped %.1f GHz")
    pub r_capped_format: &'static str,
    /// play time ("%ldh %02ldm")
    pub r_hours_format: &'static str,
    /// play time and battery time ("%ldm")
    pub r_minutes_format: &'static str,
    /// the memory bar's share that isn't the GPU's
    pub r_apps: &'static str,
    /// Wi-Fi card: the third tile's label (PHY rate up / down)
    pub r_link_rate: &'static str,
    /// charger tile, under "USB-C"
    pub r_usb_not_connected: &'static str,
    /// charger tile, after the watts without a PD contract (" in")
    pub r_in: &'static str,
    /// charger tile, after the watts: what the charger offers (" out of %sW offered")
    pub r_offered_format: &'static str,
    /// battery tile ("%s to full")
    pub r_to_full_format: &'static str,
    /// battery tile ("%s left")
    pub r_left_format: &'static str,
    /// Title
    pub lobby: &'static str,
    pub lobby_off: &'static str,
    pub lobby_reaching: &'static str,
    pub lobby_waiting: &'static str,
    pub lobby_connecting: &'static str,
    pub lobby_connected: &'static str,
    /// A friend whose name is not known
    pub lobby_friend: &'static str,
    pub lobby_talking: &'static str,
    pub lobby_friend_muted: &'static str,
    /// Your own microphone
    pub lobby_mic_on: &'static str,
    pub lobby_mic_muted: &'static str,
}

pub static ENGLISH: Text = Text {
    na_prefix: "N/A: ",
    frame: "Frame",
    cpu: "CPU",
    gpu_ram: "GPU & RAM",
    power: "Power",
    battery: "Battery",
    temp: "Temp",
    network: "Network",
    general: "General",
    waiting: "Measuring",
    no_steam_vr: "No SteamVR",
    reproj: "Reproj ",
    dropped: "Dropped ",
    max_core_open: " (max core ",
    max_core_close: ")",
    gpu_load: "load",
    clock: "Clock ",
    ram: "RAM ",
    rails: "Rails ",
    battery_note: "Real gauge %. Steam shows a higher number",
    flow_in: "Into battery",
    flow_out: "From battery",
    status_charging: "Charging",
    status_discharging: "On battery",
    status_full: "Full",
    status_plugged: "Plugged",
    status_idle: "Idle",
    cpu_temp_unit: "°C CPU",
    celsius: "°C",
    fan: "Fan ",
    thermal_limit: "Thermal limit ",
    cpu_and_gpu: "CPU+GPU",
    t_ddr: "DDR",
    t_battery: "Battery",
    t_display: "Display",
    t_exhaust: "Exhaust",
    t_heatsink: "Heatsink",
    link_dongle: "Dongle",
    link_home: "Wi-Fi",
    not_connected: "Not connected",
    link: "Link ",
    controllers: "Controllers",
    left: "L ",
    right: "R ",
    time: "Time",
    cpu_items: "CPU items",
    ram_items: "RAM items",
    ms_max_sep: " ms  ·  max ",
    capped: "capped from ",
    unmeasured: "Unmeasured",
    charge: "Charge",
    design: "design",
    to_full: "To full",
    to_empty: "To empty",
    health: "Health",
    cycles: "cycles",
    charger: "Charger",
    set_current: "Set current",
    usb: "USB",
    unplugged: "Unplugged",
    pd_offered: "PD offered",
    arriving: "Arriving",
    sag: "Sag",
    sag_high: " high",
    t_npu: "NPU",
    t_camera: "Camera",
    t_video: "Video",
    t_wifi: "Wi-Fi",
    t_flash: "Flash",
    t_nrf: "nRF",
    t_connector: "Connector",
    pct_of_core: "CPU % of one core",
    rss: "RSS",
    ip: "IP ",
    uptime: "Uptime",
    app: "App",
    no_app: "none (SteamVR home)",
    hud_cost: "HUD cost",
    hide_rules_error: "hide_rules.json has an error, using the last rules",
    power_off: "Power-off",
    crash_log: "Crash",
    duration_hours_format: "%lld h %02lld min",
    duration_minutes_format: "%lld min %02lld s",
    card_fps_format: "fps avg %.1f · %.0f dropped",
    card_power_format: "Power avg %.1f W · peak %.1f W",
    card_battery_format: "Battery %.0f%% to %.0f%% (%+.0f points)",
    card_peak: "Peak ",
    card_cpu: "CPU",
    card_gpu: "GPU",
    card_battery: "battery",
    last_session: "Last: ",
    short_battery_format: "Battery %.0f%% to %.0f%%",
    short_peak_cpu_format: "peak CPU %.0f °C",
    pc_stream: "PC stream",
    crash_log_kept_format: "Crash log kept (%s)",
    power_off_restart: "Normal restart",
    power_off_shutdown: "Normal shutdown",
    classic: "Classic",
    c_dropped: "Drop ",
    c_batt_temp: "Batt ",
    c_display: "Disp ",
    c_exhaust: "Exh ",
    c_heatsink: "Sink ",
    c_direct: "Link",
    c_rate: "Rate ",
    c_battery: "Batt ",
    c_no_controllers: "No controllers",
    c_memory: "Mem",
    c_clock: "Local time",
    overview: "Overview",
    memory: "Memory",
    wifi: "Wi-Fi",
    power_battery: "Power & batteries",
    r_frame: "Frame",
    r_reprojected: "REPROJECTED",
    r_dropped: "FRAMES DROPPED",
    r_resolution: "RESOLUTION · STEAMVR %",
    r_multiplier: "GAME MULTIPLIER",
    r_auto: "Auto",
    r_rate_format: "1/%d rate",
    r_thermal_limit: "Thermal limit",
    r_capped_format: "Capped %.1f GHz",
    r_hours_format: "%ldh %02ldm",
    r_minutes_format: "%ldm",
    r_apps: "Apps",
    r_link_rate: "Link rate",
    r_usb_not_connected: "not connected",
    r_in: " in",
    r_offered_format: " out of %sW offered",
    r_to_full_format: "%s to full",
    r_left_format: "%s left",
    lobby: "Lobby",
    lobby_off: "No invite link",
    lobby_reaching: "Reaching the lobby",
    lobby_waiting: "Waiting for your friend",
    lobby_connecting: "Connecting",
    lobby_connected: "Connected",
    lobby_friend: "Friend",
    lobby_talking: "talking",
    lobby_friend_muted: "muted",
    lobby_mic_on: "Mic on",
    lobby_mic_muted: "Mic muted",
};
