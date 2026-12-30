//! Why the headset was last powered off, from the `qcom-pon` lines at the start of this boot's kernel log.

use comm_core::atomic::write_file;
use comm_core::text::ENGLISH;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Command, Stdio};

/// The kernel lines read at most; the ones wanted come in the first second.
const MAX_LINES: usize = 20_000;

#[derive(Debug, Default, PartialEq)]
pub struct Report {
    /// `PON_POFF_REASON1` → 0x02, …
    pub regs: BTreeMap<String, u64>,
    pub trigger: String,
    pub kind: String,
}

fn hex(text: &str) -> Option<u64> {
    let digits = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")).unwrap_or(text);
    u64::from_str_radix(digits, 16).ok()
}

impl Report {
    pub fn any(&self) -> bool {
        !self.regs.is_empty() || !self.trigger.is_empty()
    }

    fn complete(&self) -> bool {
        let has = |name| self.regs.contains_key(name);
        !self.trigger.is_empty() && has("PON_POFF_REASON1") && has("PON_OFF_REASON1")
    }

    /// `PON: poff_reason [0x02]: …`
    fn bracketed(&mut self, message: &str) -> Option<()> {
        let (_, after) = message.split_once("PON: ")?;
        let (name, after) = after.split_once(" [0x")?;
        let (value, text) = after.split_once("]: ")?;
        if name.is_empty() || name.contains(' ') {
            return None;
        }
        let value = hex(value)?;
        match name {
            "trigger" => self.trigger = text.trim().into(),
            "type" => self.kind = text.trim().into(),
            "poff_reason" => drop(self.regs.insert("PON_POFF_REASON1".into(), value)),
            "off_reason" => drop(self.regs.insert("PON_OFF_REASON1".into(), value)),
            _ => drop(self.regs.insert(format!("PON_{}", name.to_ascii_uppercase()), value)),
        }
        Some(())
    }

    /// Takes what a kernel message says, if it is one of these.
    pub fn add_line(&mut self, message: &str) {
        if self.bracketed(message).is_some() || !message.contains("qcom-pon") {
            return;
        }
        if let Some((_, trigger)) = message.split_once("PON: trigger:") {
            self.trigger = trigger.trim().into();
        } else if let Some((_, kind)) = message.split_once("PON: type:") {
            self.kind = kind.trim().into();
        } else {
            // "… PON_POFF_REASON1 0x02"
            let mut words = message.split_ascii_whitespace().rev();
            let (Some(value), Some(name)) = (words.next(), words.next()) else { return };
            if let Some(v) = value.to_ascii_lowercase().strip_prefix("0x").and_then(hex) {
                if name.starts_with("PON_") {
                    self.regs.insert(name.into(), v);
                }
            }
        }
    }

    fn raw(&self) -> String {
        let poff = self.regs.get("PON_POFF_REASON1").map(|v| format!("POFF 0x{v:02X}"));
        let off = self.regs.get("PON_OFF_REASON1").map(|v| format!("OFF 0x{v:X}"));
        let trigger = (!self.trigger.is_empty()).then(|| self.trigger.clone());
        [poff, off, trigger].into_iter().flatten().collect::<Vec<_>>().join(" ")
    }

    /// The known reasons by name (stored in English), else the registers, at most 31 bytes.
    pub fn decode(&self) -> String {
        let usual = self.regs.get("PON_POFF_REASON1") == Some(&0x02) && self.regs.get("PON_OFF_REASON1") == Some(&0x80);
        match self.trigger.as_str() {
            "Hard reset" if usual => ENGLISH.power_off_restart.into(),
            "KPDPWR_N" if usual => ENGLISH.power_off_shutdown.into(),
            _ => {
                let mut raw = self.raw();
                let mut cut = raw.len().min(31);
                while !raw.is_char_boundary(cut) {
                    cut -= 1;
                }
                raw.truncate(cut);
                raw
            }
        }
    }
}

fn boot_id() -> String {
    let id = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap_or_default();
    let id: String = id.chars().filter(char::is_ascii_hexdigit).collect();
    if id.len() == 32 {
        id
    } else {
        String::new()
    }
}

fn read_journal(boot: &str) -> Result<Report, String> {
    let mut child = Command::new("journalctl")
        .args(["-k", "-b", boot, "-o", "cat", "--no-pager", "-q"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("journalctl: {e}"))?;
    let mut report = Report::default();
    if let Some(out) = child.stdout.take() {
        for line in BufReader::new(out).split(b'\n').take(MAX_LINES).map_while(Result::ok) {
            report.add_line(&String::from_utf8_lossy(&line));
            if report.complete() {
                break;
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    if report.any() {
        Ok(report)
    } else {
        Err("no qcom-pon lines in this boot's kernel journal".into())
    }
}

/// The cached reason of this boot.
fn cached(path: &Path, boot: &str) -> Option<String> {
    let root: Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    (root.get("boot_id")?.as_str()? == boot).then(|| root.get("text")?.as_str().map(str::to_string))?
}

/// The reason, empty if unknown. Read from the journal once per boot and remembered in `power_off.json`.
pub fn last(state_dir: &Path) -> String {
    let path = state_dir.join("power_off.json");
    let boot = boot_id();
    if boot.is_empty() {
        log::warn!("power: cannot read the boot id");
        return String::new();
    }
    if let Some(text) = cached(&path, &boot) {
        return text;
    }
    match read_journal(&boot) {
        Ok(report) => {
            let text = report.decode();
            log::info!("power: last power-off: {text} ({})", report.raw());
            let json = json!({
                "boot_id": boot, "text": text, "regs": report.regs,
                "trigger": report.trigger, "type": report.kind,
            });
            if let Err(e) = write_file(&path, json.to_string().as_bytes()) {
                log::warn!("power: cannot remember it: {e}");
            }
            text
        }
        // Not cached: the next start tries again.
        Err(error) => {
            log::info!("power: last power-off reason unknown: {error}");
            String::new()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_shapes_of_lines() {
        let mut report = Report::default();
        for line in [
            "qcom-pon 0-pon: PON_POFF_REASON1 0x02",
            "qcom-pon 0-pon: PON_OFF_REASON1 0X80",
            "qcom-pon 0-pon: PON: trigger: KPDPWR_N",
            "other: PON_X 0x1",
        ] {
            report.add_line(line);
        }
        assert!(report.complete());
        assert_eq!(report.decode(), ENGLISH.power_off_shutdown);
        let mut report = Report::default();
        report.add_line("PON: poff_reason [0x40]: something");
        report.add_line("PON: trigger [0x1]: Hard reset");
        report.add_line("PON: warm_reset [0x3]: x");
        assert_eq!(report.decode(), "POFF 0x40 Hard reset");
        assert_eq!(report.regs["PON_WARM_RESET"], 3);
    }
}
