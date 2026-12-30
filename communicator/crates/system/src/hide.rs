//! "Hide system": which processes the CPU and RAM lists leave out. The rules are a file the user can edit.

use comm_core::atomic::write_file;
use serde_json::Value;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::time::SystemTime;

/// Every given pattern has to match; `*` and `?` are wildcards.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Rule {
    /// Matched against the thread name or the executable's name.
    pub name: String,
    /// Matched against the cgroup path.
    pub cgroup: String,
    pub note: String,
}

/// The version of the built-in rules. Raising it adds the new ones to a user's file once.
pub const BUILT_IN_VERSION: u32 = 1;

pub fn built_in() -> Vec<Rule> {
    const CGROUPS: [(&str, &str); 19] = [
        ("/", "kernel threads"),
        ("/init.scope", "systemd"),
        ("/system.slice/*", "system services (NetworkManager, bluetooth, avahi, ...)"),
        ("*/user@*.service/init.scope", "the user's systemd"),
        ("*/app.slice/app-dbus*", "D-Bus activated helpers (accessibility, input method)"),
        ("*/app.slice/steamos-manager.service", "SteamOS manager"),
        ("*/app.slice/pidbridge.service", "SteamOS pidbridge"),
        ("*/app.slice/xdg-desktop-portal*", "desktop portals"),
        ("*/session.slice/gamescope-session.service", "gamescope + Xwayland"),
        ("*/session.slice/pipewire*", "audio"),
        ("*/session.slice/wireplumber.service", "audio"),
        ("*/session.slice/ibus-*", "input method"),
        ("*/session.slice/xdg-*", "desktop portals"),
        ("*/session.slice/plasma-*", "desktop portals"),
        ("*/session.slice/at-spi-dbus-bus.service", "accessibility bus"),
        ("*/session.slice/dbus-broker.service", "the session bus"),
        ("*/session.slice/steam-notif-daemon.service", "Steam notifications"),
        ("*/session.slice/steamos-powerbuttond.service", "power button"),
        ("*/session.slice/steamvr-*", "SteamVR helpers (logs, mic mute, cameras)"),
    ];
    const NAMES: [(&str, &str); 23] = [
        ("sshd", "ssh"),
        ("sddm-helper", "login"),
        ("start-gamescope", "login"),
        ("steam", "Steam client"),
        ("steamwebhelper", "Steam client"),
        ("reaper", "Steam game launcher"),
        ("steam-launch-wrapper", "Steam game launcher"),
        ("steam-runtime-*", "Steam runtime"),
        ("pressure-vessel*", "Steam runtime"),
        ("pv-adverb", "Steam runtime"),
        ("srt-bwrap", "Steam runtime"),
        ("fossilize_replay", "Steam shader pre-caching"),
        ("run_vrlink.sh", "Steam Link streaming"),
        ("vrlink", "Steam Link streaming"),
        ("vrserver", "SteamVR server"),
        ("vrcompositor", "SteamVR compositor"),
        ("vrdashboard", "SteamVR dashboard"),
        ("vrwebhelper", "SteamVR dashboard"),
        ("vrmonitor", "SteamVR"),
        ("vrstartup", "SteamVR"),
        ("vrcmd", "SteamVR"),
        ("vrprismhost", "SteamVR"),
        ("XRService", "Steam Frame tracking"),
    ];
    let cgroups = CGROUPS.map(|(cgroup, note)| Rule { cgroup: cgroup.into(), note: note.into(), ..Rule::default() });
    let names = NAMES.into_iter().chain([("eyetracking", "Steam Frame eye tracking")]);
    let names = names.map(|(name, note)| Rule { name: name.into(), note: note.into(), ..Rule::default() });
    cgroups.into_iter().chain(names).collect()
}

/// `*` is any run of characters, `?` any one.
pub fn glob_match(pattern: &str, text: &str) -> bool {
    let (p, t): (Vec<char>, Vec<char>) = (pattern.chars().collect(), text.chars().collect());
    let (mut pi, mut ti, mut star) = (0, 0, None);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            (pi, ti) = (pi + 1, ti + 1);
        } else if pi < p.len() && p[pi] == '*' {
            star = Some((pi, ti));
            pi += 1;
        } else if let Some((at, mark)) = star {
            star = Some((at, mark + 1));
            (pi, ti) = (at + 1, mark + 1);
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|&c| c == '*')
}

impl Rule {
    pub fn matches(&self, comm: &str, exe: &str, cgroup: &str) -> bool {
        if self.name.is_empty() && self.cgroup.is_empty() {
            return false;
        }
        let name =
            self.name.is_empty() || glob_match(&self.name, comm) || (!exe.is_empty() && glob_match(&self.name, exe));
        name && (self.cgroup.is_empty() || (!cgroup.is_empty() && glob_match(&self.cgroup, cgroup)))
    }
}

pub fn to_json(rules: &[Rule], version: u32) -> String {
    let lines: Vec<String> = rules
        .iter()
        .map(|r| {
            let fields: Vec<String> = [("name", &r.name), ("cgroup", &r.cgroup), ("note", &r.note)]
                .into_iter()
                .filter(|(_, value)| !value.is_empty())
                .map(|(key, value)| format!("\"{key}\": {}", Value::from(value.as_str())))
                .collect();
            format!("    {{{}}}", fields.join(", "))
        })
        .collect();
    format!("{{\n  \"version\": {version},\n  \"hide\": [\n{}\n  ]\n}}\n", lines.join(",\n"))
}

/// The rules and the file's version (1 if it says none). Unknown keys are let be.
pub fn parse(text: &str) -> Result<(Vec<Rule>, u32), String> {
    let root: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let hide = root.get("hide").and_then(Value::as_array).ok_or("expected { \"hide\": [ ... ] }")?;
    let mut rules = Vec::new();
    for (i, item) in hide.iter().enumerate() {
        let object = item.as_object().ok_or_else(|| format!("hide[{i}] must be an object"))?;
        let field = |key: &str| match object.get(key) {
            None => Ok(String::new()),
            Some(value) => {
                value.as_str().map(str::to_string).ok_or_else(|| format!("hide[{i}].{key} must be a string"))
            }
        };
        let rule = Rule { name: field("name")?, cgroup: field("cgroup")?, note: field("note")? };
        if rule.name.is_empty() && rule.cgroup.is_empty() {
            return Err(format!("hide[{i}] needs \"name\" or \"cgroup\""));
        }
        rules.push(rule);
    }
    let version = root.get("version").and_then(Value::as_u64).and_then(|v| u32::try_from(v).ok()).filter(|v| *v >= 1);
    Ok((rules, version.unwrap_or(1)))
}

/// The rules in use, read again when the file changes.
pub struct HideRules {
    path: PathBuf,
    rules: Vec<Rule>,
    stamp: Option<(SystemTime, u64)>,
    checked_at: f64,
    check_every_s: f64,
    generation: u64,
    load_failed: bool,
}

impl HideRules {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            rules: built_in(),
            stamp: None,
            checked_at: f64::NEG_INFINITY,
            check_every_s: 5.0,
            generation: 1,
            load_failed: false,
        }
    }

    /// Changes whenever the rules do, so cached verdicts are made again.
    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn load_failed(&self) -> bool {
        self.load_failed
    }

    /// Writes the built-in rules if there is no file; adds newer built-ins to one that is older. A file that cannot be
    /// read is left alone.
    pub fn seed_or_upgrade(&self, built_ins: &[Rule], version: u32, newer: &[Rule]) -> io::Result<()> {
        let Ok(text) = fs::read_to_string(&self.path) else {
            if self.path.exists() {
                return Ok(());
            }
            return write_file(&self.path, to_json(built_ins, version).as_bytes());
        };
        let Ok((mut rules, have)) = parse(&text) else { return Ok(()) };
        if have >= version {
            return Ok(());
        }
        for rule in newer {
            if !rules.iter().any(|r| r.name == rule.name && r.cgroup == rule.cgroup) {
                rules.push(rule.clone());
            }
        }
        write_file(&self.path, to_json(&rules, version).as_bytes())
    }

    pub fn refresh(&mut self, now: f64) {
        if now - self.checked_at < self.check_every_s {
            return;
        }
        self.checked_at = now;
        let stamp = fs::metadata(&self.path).ok().and_then(|m| Some((m.modified().ok()?, m.len())));
        // A file that went away leaves the rules in use.
        if stamp == self.stamp {
            return;
        }
        self.stamp = stamp;
        if stamp.is_none() {
            return;
        }
        match fs::read_to_string(&self.path).map_err(|e| e.to_string()).and_then(|t| parse(&t)) {
            Ok((rules, _)) => {
                self.load_failed = false;
                if rules != self.rules {
                    self.rules = rules;
                    self.generation += 1;
                    log::info!("hide: {} rules from {}", self.rules.len(), self.path.display());
                }
            }
            Err(error) => {
                log::warn!("hide: cannot use {} ({error}): keeping the last good rules", self.path.display());
                self.load_failed = true;
            }
        }
    }

    pub fn hides(&self, comm: &str, exe: &str, cgroup: &str) -> bool {
        self.rules.iter().any(|r| r.matches(comm, exe, cgroup))
    }
}

/// The path of the unified hierarchy in `/proc/<pid>/cgroup`.
pub fn cgroup_v2_path(text: &str) -> &str {
    text.lines().find_map(|l| l.strip_prefix("0::")).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn globs_and_rules() {
        assert!(glob_match("*/session.slice/pipewire*", "/user.slice/session.slice/pipewire-pulse.service"));
        assert!(glob_match("steam-runtime-*", "steam-runtime-x"));
        assert!(!glob_match("steam", "steamvr"));
        assert!(glob_match("a?c", "abc"));
        let rule = Rule { name: "vrlink".into(), cgroup: "/x/*".into(), ..Rule::default() };
        assert!(rule.matches("thread", "vrlink", "/x/y"));
        assert!(!rule.matches("vrlink", "", ""));
        assert!(!Rule::default().matches("a", "b", "c"));
        assert_eq!(cgroup_v2_path("1:name=systemd:/a\n0::/b\n"), "/b");
    }

    #[test]
    fn seeded_upgraded_and_reloaded() {
        let dir = std::env::temp_dir().join(format!("comm-system-hide-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("hide_rules.json");
        let mut rules = HideRules::new(path.clone());
        rules.seed_or_upgrade(&built_in(), 1, &[]).unwrap();
        assert_eq!(parse(&fs::read_to_string(&path).unwrap()).unwrap(), (built_in(), 1));
        fs::write(&path, r#"{"hide": [{"name": "game"}]}"#).unwrap();
        rules.refresh(0.0);
        assert!(rules.hides("game", "", "") && !rules.hides("steam", "", ""));
        assert_eq!(rules.generation(), 2);
        let newer = [Rule { name: "new".into(), ..Rule::default() }];
        rules.seed_or_upgrade(&newer, 2, &newer).unwrap();
        rules.refresh(10.0);
        assert!(rules.hides("game", "", "") && rules.hides("new", "", ""));
        fs::write(&path, "nope").unwrap();
        rules.refresh(20.0);
        assert!(rules.load_failed() && rules.hides("game", "", ""));
        fs::remove_dir_all(&dir).unwrap();
    }
}
