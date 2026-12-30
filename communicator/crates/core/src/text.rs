//! Looking up the widgets' words.

pub use crate::text_table::{Lang, Text, ENGLISH, JAPANESE};

use crate::printf::{printf, Arg};
use crate::reason::Reason;

pub fn text(lang: Lang) -> &'static Text {
    match lang {
        Lang::En => &ENGLISH,
        Lang::Ja => &JAPANESE,
    }
}

/// Why a reading is missing, in the strings' language.
pub fn reason_label(t: &Text, reason: Reason) -> &'static str {
    if t.lang == Lang::En {
        return reason.text();
    }
    match reason {
        Reason::None => "正常",
        Reason::NotSampledYet => "読み取り待ち",
        Reason::SensorMissing => "センサーなし",
        Reason::ReadFailed => "読み取り失敗",
        Reason::NoSteamVr => "SteamVR 未接続",
        Reason::NoFrames => "フレーム待ち",
        Reason::NotConnected => "未接続",
        Reason::Paused => "一時停止中（だれも見ていない）",
        Reason::InvalidReading => "意味のない値",
    }
}

/// SteamVR holding the app to 1/(throttled + 1) of the refresh rate.
pub fn throttle_badge(t: &Text, hz: f64, throttled: i64) -> String {
    let fraction = format!("1/{}", throttled + 1);
    if t.lang == Lang::En {
        return format!("Throttled to {fraction} of {hz:.0}Hz (reproj)");
    }
    let rate = if throttled == 1 { "半分".to_string() } else { fraction };
    format!("{hz:.0}Hz の{rate}に制限（再投影）")
}

pub fn crash_log_kept(t: &Text, clock: &str) -> String {
    printf(t.crash_log_kept_format, &[Arg::S(clock)])
}

/// The last power-off reason and crash note are stored in English; the known ones are shown in the panel's language.
pub fn log_note(t: &Text, stored: &str) -> String {
    if stored == ENGLISH.power_off_restart {
        return t.power_off_restart.into();
    }
    if stored == ENGLISH.power_off_shutdown {
        return t.power_off_shutdown.into();
    }
    if let Some((before, after)) = ENGLISH.crash_log_kept_format.split_once("%s") {
        if let Some(clock) = stored.strip_prefix(before).and_then(|s| s.strip_suffix(after)) {
            if !clock.is_empty() {
                return crash_log_kept(t, clock);
            }
        }
    }
    stored.into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_notes_are_translated_and_the_rest_left_alone() {
        assert_eq!(log_note(&JAPANESE, "Crash log kept (12:55)"), "クラッシュのログを保存済み（12:55）");
        assert_eq!(log_note(&JAPANESE, "Normal restart"), "通常の再起動");
        assert_eq!(log_note(&JAPANESE, "PON 0x40"), "PON 0x40");
    }
}
