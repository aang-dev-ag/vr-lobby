//! The clock on the panel: local time in the device's time zone.

/// `format` is 12 (`3:05 PM`) or 24 (`15:05`); anything else is empty.
pub fn format_clock(hour: u32, minute: u32, format: u32) -> String {
    match format {
        // Midnight and noon are written 12.
        12 => {
            let shown = if hour.is_multiple_of(12) { 12 } else { hour % 12 };
            format!("{shown}:{minute:02} {}", if hour < 12 { "AM" } else { "PM" })
        }
        24 => format!("{hour:02}:{minute:02}"),
        _ => String::new(),
    }
}

/// The time now, `--:--` if it cannot be read.
pub fn local_clock(format: u32) -> String {
    // SAFETY: both calls only write the values passed to them.
    let local = unsafe {
        let now = libc::time(std::ptr::null_mut());
        let mut out: libc::tm = std::mem::zeroed();
        (!libc::localtime_r(&now, &mut out).is_null()).then_some(out)
    };
    match local {
        Some(tm) => format_clock(tm.tm_hour as u32, tm.tm_min as u32, format),
        None => "--:--".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn twelve_and_twenty_four_hours() {
        assert_eq!(format_clock(0, 5, 12), "12:05 AM");
        assert_eq!(format_clock(12, 0, 12), "12:00 PM");
        assert_eq!(format_clock(15, 5, 12), "3:05 PM");
        assert_eq!(format_clock(9, 5, 24), "09:05");
        assert_eq!(format_clock(9, 5, 0), "");
        assert_eq!(local_clock(24).len(), 5);
    }
}
