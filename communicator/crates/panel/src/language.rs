//! The panel's language: Steam's setting, else the locale.

use comm_core::text::Lang;
use std::sync::OnceLock;

pub fn code(lang: Lang) -> &'static str {
    match lang {
        Lang::En => "en",
        Lang::Ja => "ja",
    }
}

pub fn parse(code: &str) -> Option<Lang> {
    match code {
        "en" => Some(Lang::En),
        "ja" => Some(Lang::Ja),
        _ => None,
    }
}

/// The first `"language"` of `~/.steam/registry.vdf` (`"japanese"` and so on).
fn steam_language(registry: &str) -> Option<&str> {
    let line = registry.lines().find(|l| l.contains("\"language\""))?;
    let after = &line[line.find("\"language\"")? + "\"language\"".len()..];
    after.split('"').nth(1)
}

fn detect() -> Lang {
    let registry = std::env::var_os("HOME").map(|home| std::path::PathBuf::from(home).join(".steam/registry.vdf"));
    let text = registry.and_then(|path| std::fs::read(path).ok()).unwrap_or_default();
    if let Some(steam) = steam_language(&String::from_utf8_lossy(&text)) {
        return if steam == "japanese" { Lang::Ja } else { Lang::En };
    }
    let locale = ["LC_ALL", "LC_MESSAGES", "LANG"]
        .iter()
        .find_map(|name| std::env::var(name).ok().filter(|v| !v.is_empty()))
        .unwrap_or_default();
    if locale.starts_with("ja") {
        Lang::Ja
    } else {
        Lang::En
    }
}

/// The system's language, looked up once.
pub fn system() -> Lang {
    static CACHED: OnceLock<Lang> = OnceLock::new();
    *CACHED.get_or_init(detect)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steam_registry_line() {
        let registry = "\"Registry\"\n{\n\t\t\"language\"\t\t\"japanese\"\n}\n";
        assert_eq!(steam_language(registry), Some("japanese"));
        assert_eq!(steam_language("nothing here"), None);
    }
}
