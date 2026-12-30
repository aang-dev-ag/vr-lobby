//! What the lobby page is shown of `config.toml`, and the few things it may change there. No
//! command, address, secret, folder or origin can be changed from a page, and none is shown.
//! Lending a configured agent or voice to personas only offers it: the owner still approves each
//! persona in the room.

use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::Notify;
use vr_lobby_bridge_proto::settings::{BridgeFact, BridgeSetting, SettingOption};
use vr_lobby_bridge_proto::v2_page::BridgeMessage;

use crate::config::{Config, ProviderSection, SttProtocol, VideoSourceSection};
use crate::config_store::{self, write_atomic};
use crate::page_link::PageLink;
use crate::paths::Paths;
use crate::text::clean_line;

const LANGUAGES: [(&str, &str); 11] = [
    ("", "Detect it"),
    ("en", "English"),
    ("cs", "Czech"),
    ("sk", "Slovak"),
    ("de", "German"),
    ("fr", "French"),
    ("es", "Spanish"),
    ("it", "Italian"),
    ("pl", "Polish"),
    ("pt", "Portuguese"),
    ("ja", "Japanese"),
];
const SIZES: [&str; 3] = ["1280x720", "1920x1080", "2560x1440"];
const RATES: [u32; 3] = [30, 60, 90];
const BITRATES: [u32; 4] = [5_000, 10_000, 20_000, 40_000];

/// Where the configuration is, once a node has said so.
#[derive(Default)]
pub struct Keeper {
    place: Mutex<Option<(Paths, Arc<Notify>)>>,
    /// An update that waits to be installed, and what for.
    update: Mutex<Option<String>>,
}

impl Keeper {
    fn place(&self) -> MutexGuard<'_, Option<(Paths, Arc<Notify>)>> {
        self.place.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// `reload` is told when the configuration is to be read again.
    pub fn keep_in(&self, paths: Paths, reload: Arc<Notify>) {
        *self.place() = Some((paths, reload));
    }

    /// Whether this is news, which a page is then to be shown.
    pub fn set_update(&self, note: Option<String>) -> bool {
        let mut update = self.update.lock().unwrap_or_else(|e| e.into_inner());
        let news = *update != note;
        *update = note;
        news
    }

    pub fn reload(&self) {
        if let Some((_, reload)) = &*self.place() {
            reload.notify_one();
        }
    }

    /// Sends `sys.settings`. `problem`: why the last change or reload was not taken.
    pub fn show(&self, page: &PageLink, problem: Option<String>) {
        let Some((paths, _)) = self.place().clone() else {
            return;
        };
        let (facts, settings, broken) = match Config::load(&paths) {
            Ok(config) => {
                let mut facts = facts(&config);
                let pack = crate::ext::pack::Setting::of(&config.pack);
                facts.push(fact("Shared pack", crate::ext::pack::fact(&paths, &pack)));
                (facts, settings(&config), None)
            }
            Err(error) => (version(), Vec::new(), Some(error.to_string())),
        };
        let mut facts = facts;
        if let Some(note) = &*self.update.lock().unwrap_or_else(|e| e.into_inner()) {
            facts.push(fact("Update", clean_line(note, 200)));
        }
        page.notify(&BridgeMessage::Settings {
            facts,
            settings,
            problem: problem.or(broken).map(|p| clean_line(&p, 200)),
        });
    }

    pub fn set(&self, page: &PageLink, key: &str, value: &str) {
        let Some((paths, reload)) = self.place().clone() else {
            return;
        };
        match change(&paths, key, value) {
            // The reload shows the page what came of it.
            Ok(()) => reload.notify_one(),
            Err(why) => self.show(page, Some(why)),
        }
    }
}

/// Writes `value` for `key`, if that was offered and the configuration stays one.
fn change(paths: &Paths, key: &str, value: &str) -> Result<(), String> {
    let config = Config::load(paths).map_err(|e| e.to_string())?;
    let offered = settings(&config)
        .iter()
        .any(|s| s.key == key && s.options.iter().any(|o| o.value == value));
    if !offered {
        return Err("that cannot be changed from here".into());
    }
    let file = paths.config();
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => "schema_version = 1\n".into(),
        Err(e) => return Err(e.to_string()),
    };
    let changed = edited(&config, &text, key, value)?;
    Config::parse(&changed).map_err(|e| e.to_string())?;
    write_atomic(&file, changed.as_bytes()).map_err(|e| e.to_string())
}

fn edited(config: &Config, text: &str, key: &str, value: &str) -> Result<String, String> {
    if let Some(provider) = key.strip_prefix("offer_agent.") {
        return lend_agent(config, text, provider, value == "true");
    }
    if key == "offer_voice" {
        return lend_voice(text, value == "true");
    }
    let word = || (!value.is_empty()).then(|| value.into());
    let switch = || value.parse::<bool>().ok().map(Into::into);
    let number = |v: &str| v.parse::<i64>().map_err(|e| e.to_string());
    match key {
        "voice" => config_store::set_in_section(text, "tts", "voice", word()),
        "stt_language" => config_store::set_in_section(text, "stt", "language", word()),
        "stt_partials" => config_store::set_in_section(text, "stt", "partials", switch()),
        "check_updates" => {
            config_store::set_in_section(text, "tray", "check_updates_on_start", switch())
        }
        "auto_reload" => config_store::set_in_section(text, "tray", "auto_reload_config", switch()),
        "shared_pack" => {
            let source = if value == "true" { "site" } else { "builtin" };
            config_store::set_in_section(text, "pack", "source", Some(source.into()))
        }
        _ => {
            let (id, what) = key
                .strip_prefix("video.")
                .and_then(|rest| rest.split_once('.'))
                .ok_or("there is no such setting")?;
            let numbers = match what {
                "size" => {
                    let (w, h) = value.split_once('x').ok_or("not a size")?;
                    vec![("width", number(w)?), ("height", number(h)?)]
                }
                "fps" => vec![("fps", number(value)?)],
                "bitrate_kbps" => vec![("bitrate_kbps", number(value)?)],
                _ => return Err("there is no such setting".into()),
            };
            config_store::set_video_source(text, id, &numbers)
        }
    }
}

fn provider_name(provider: &ProviderSection) -> String {
    clean_line(provider.name.as_deref().unwrap_or(&provider.id), 40)
}

/// A new offer's id: the provider's, in the letters an offer may have, and not one that is used.
fn offer_id(config: &Config, provider: &str) -> String {
    let base: String = provider.replace('_', "-").chars().take(20).collect();
    (1..)
        .map(|n| match n {
            1 => base.clone(),
            n => format!("{base}-{n}"),
        })
        .find(|id| config.offers.agents.iter().all(|a| &a.id != id))
        .unwrap_or(base)
}

fn lend_agent(config: &Config, text: &str, provider: &str, on: bool) -> Result<String, String> {
    if !on {
        return config_store::remove_offers(text, "agents", |table| {
            table.get("provider").and_then(|p| p.as_str()) == Some(provider)
        });
    }
    let found = config.providers.iter().find(|p| p.id == provider);
    let name = provider_name(found.ok_or("there is no such agent")?);
    let id = offer_id(config, provider);
    let fields = [("id", &*id), ("name", &*name), ("provider", provider)];
    config_store::add_offer(text, "agents", &fields)
}

/// The offer of `[tts]` itself; one with a `tts` of its own is left as it is.
fn lend_voice(text: &str, on: bool) -> Result<String, String> {
    if on {
        let fields = [("id", "usual-voice"), ("name", "Usual voice")];
        config_store::add_offer(text, "voices", &fields)
    } else {
        config_store::remove_offers(text, "voices", |table| !table.contains_key("tts"))
    }
}

/// The switches of what is lent to personas. An offer with a list of its own written by hand is
/// not switched from here, as switching it off would lose the list.
fn lend_settings(config: &Config) -> Vec<BridgeSetting> {
    let mut out = Vec::new();
    for provider in &config.providers {
        let offered = || {
            config
                .offers
                .agents
                .iter()
                .filter(|a| a.provider == provider.id)
        };
        if offered().all(|a| a.models.is_none()) {
            out.push(switch(
                &format!("offer_agent.{}", provider.id),
                &format!("Lend {} to personas", provider_name(provider)),
                offered().next().is_some(),
            ));
        }
    }
    let usual = || config.offers.voices.iter().filter(|v| v.tts.is_none());
    if config.tts.is_some() && usual().all(|v| v.voices.is_none()) {
        out.push(switch(
            "offer_voice",
            "Lend your voice to personas",
            usual().next().is_some(),
        ));
    }
    out
}

/// The names of what is lent, for reading.
fn lent<'a>(names: impl Iterator<Item = &'a str>) -> String {
    let names: Vec<String> = names.map(|n| clean_line(n, 40)).collect();
    if names.is_empty() {
        "none".into()
    } else {
        names.join(", ")
    }
}

fn option(value: impl Into<String>, name: impl Into<String>) -> SettingOption {
    SettingOption {
        value: value.into(),
        name: name.into(),
    }
}

/// A setting; the value in effect is among the options even where it is not a usual one.
fn setting(
    key: impl Into<String>,
    label: impl Into<String>,
    value: String,
    mut options: Vec<SettingOption>,
) -> BridgeSetting {
    if !options.iter().any(|o| o.value == value) {
        let name = if value.is_empty() { "Not set" } else { &value };
        options.insert(0, option(value.clone(), name));
    }
    BridgeSetting {
        key: key.into(),
        label: label.into(),
        value,
        options,
    }
}

fn switch(key: &str, label: &str, on: bool) -> BridgeSetting {
    let options = vec![option("true", "On"), option("false", "Off")];
    setting(key, label, on.to_string(), options)
}

fn settings(config: &Config) -> Vec<BridgeSetting> {
    let mut out = lend_settings(config);
    if let Some(tts) = &config.tts
        && let Some(voices) = tts.voices.as_ref().filter(|v| !v.is_empty())
    {
        let options = voices.iter().map(|v| option(v, v)).collect();
        let value = tts.voice.clone().unwrap_or_default();
        out.push(setting("voice", "Agents’ usual voice", value, options));
    }
    if let Some(stt) = &config.stt {
        let options = LANGUAGES.iter().map(|(v, n)| option(*v, *n)).collect();
        let value = stt.language.clone().unwrap_or_default();
        out.push(setting(
            "stt_language",
            "Language you speak",
            value,
            options,
        ));
        if stt.protocol == SttProtocol::OpenaiBatch {
            let options = vec![
                option("", "Automatic"),
                option("true", "On"),
                option("false", "Off"),
            ];
            let value = stt.partials.map(|p| p.to_string()).unwrap_or_default();
            out.push(setting(
                "stt_partials",
                "Words while you speak",
                value,
                options,
            ));
        }
    }
    for source in &config.video.sources {
        out.extend(screen_settings(source));
    }
    out.push(switch(
        "check_updates",
        "Look for and install updates",
        config.tray.check_updates_on_start,
    ));
    out.push(switch(
        "auto_reload",
        "Take edits of config.toml at once",
        config.tray.auto_reload_config,
    ));
    out.push(switch(
        "shared_pack",
        "Use the shared pack (tools and commands for both players)",
        config.pack.source == crate::config::PackSource::Site,
    ));
    out
}

fn screen_settings(source: &VideoSourceSection) -> [BridgeSetting; 3] {
    let name = clean_line(source.label.as_deref().unwrap_or(&source.id), 40);
    let key = |what: &str| format!("video.{}.{what}", source.id);
    let mbit = |kbps: u32| format!("{} Mbit/s", f64::from(kbps) / 1000.0);
    [
        setting(
            key("size"),
            format!("{name}: resolution"),
            format!("{}x{}", source.width, source.height),
            SIZES.iter().map(|s| option(*s, *s)).collect(),
        ),
        setting(
            key("fps"),
            format!("{name}: frame rate"),
            source.fps.to_string(),
            RATES
                .iter()
                .map(|r| option(r.to_string(), format!("{r} fps")))
                .collect(),
        ),
        setting(
            key("bitrate_kbps"),
            format!("{name}: picture quality"),
            source.bitrate_kbps.to_string(),
            BITRATES
                .iter()
                .map(|r| option(r.to_string(), mbit(*r)))
                .collect(),
        ),
    ]
}

fn fact(label: &str, value: impl Into<String>) -> BridgeFact {
    BridgeFact {
        label: label.into(),
        value: value.into(),
    }
}

fn version() -> Vec<BridgeFact> {
    vec![fact("Bridge version", crate::VERSION)]
}

/// What the configuration says, without names of computers or folders: a panel showing it can be
/// shared with the friend.
fn facts(config: &Config) -> Vec<BridgeFact> {
    let port = config.node.bind.rsplit_once(':').map_or("", |(_, p)| p);
    let reach = if config.node.allow_native_client {
        "apps too, not only web pages"
    } else {
        "web pages on this computer"
    };
    let providers: Vec<String> = config.providers.iter().map(provider_name).collect();
    let speech = config.stt.as_ref().map(|s| s.protocol.name());
    let voice = config.tts.as_ref().map(|t| t.protocol.name());
    let mut out = version();
    out.extend([
        fact("Port", port),
        fact("Who may connect", reach),
        fact("Extra lobby pages", config.node.origins.len().to_string()),
        fact(
            "Agents",
            if providers.is_empty() {
                "none configured".into()
            } else {
                providers.join(", ")
            },
        ),
        fact(
            "Auto-approve",
            if config.node.auto_approve {
                "on"
            } else {
                "off"
            },
        ),
        fact("Project folders", config.node.projects.len().to_string()),
        fact(
            "Idle conversations stop",
            match config.node.slot_idle_timeout_min {
                0 => "never".into(),
                minutes => format!("after {minutes} min"),
            },
        ),
        fact("Speech to text", speech.unwrap_or("not set up")),
        fact("Voices", voice.unwrap_or("not set up")),
        fact("Screens", config.video.sources.len().to_string()),
        fact(
            "Agents lent to personas",
            lent(config.offers.agents.iter().map(|a| a.name.as_str())),
        ),
        fact(
            "Voices lent",
            lent(config.offers.voices.iter().map(|v| v.name.as_str())),
        ),
        fact(
            "Tools lent",
            lent(config.offers.mcp.iter().map(|m| m.name.as_str())),
        ),
    ]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEXT: &str = "# mine\nschema_version = 1\n\n[stt]\nprotocol = \"openai-batch\"\nurl = \"http://speech.example/v1/audio/transcriptions\" # there\n\n[[video.sources]]\nid = \"desk\"\nhost = \"desk.example\"\n";

    fn at(text: &str) -> (tempfile::TempDir, Paths) {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::new(dir.path().to_path_buf());
        std::fs::write(paths.config(), text).unwrap();
        (dir, paths)
    }

    #[test]
    fn a_change_is_written_and_keeps_the_comments() {
        let (_dir, paths) = at(TEXT);
        change(&paths, "stt_language", "cs").unwrap();
        change(&paths, "video.desk.size", "1280x720").unwrap();
        change(&paths, "check_updates", "false").unwrap();
        let config = Config::load(&paths).unwrap();
        assert_eq!(config.stt.unwrap().language.as_deref(), Some("cs"));
        assert_eq!(config.video.sources[0].height, 720);
        assert!(!config.tray.check_updates_on_start);
        let text = std::fs::read_to_string(paths.config()).unwrap();
        assert!(
            text.contains("# mine") && text.contains("# there"),
            "{text}"
        );
        change(&paths, "stt_language", "").unwrap();
        assert_eq!(Config::load(&paths).unwrap().stt.unwrap().language, None);
    }

    #[test]
    fn the_shared_pack_is_turned_off_and_on_from_the_lobby() {
        use crate::config::PackSource;
        let (_dir, paths) = at(TEXT);
        assert_eq!(Config::load(&paths).unwrap().pack.source, PackSource::Site);
        change(&paths, "shared_pack", "false").unwrap();
        assert_eq!(
            Config::load(&paths).unwrap().pack.source,
            PackSource::Builtin
        );
        let text = std::fs::read_to_string(paths.config()).unwrap();
        assert!(text.contains("[pack]\nsource = \"builtin\""), "{text}");
        change(&paths, "shared_pack", "true").unwrap();
        assert_eq!(Config::load(&paths).unwrap().pack.source, PackSource::Site);
        // Where it is fetched from and which one is used are not the page's to say.
        for key in ["pack.url", "pack_url", "pack.pin", "pack_pin"] {
            assert!(change(&paths, key, "https://example.invalid/").is_err());
        }
    }

    #[test]
    fn only_what_is_offered_can_be_changed() {
        let (_dir, paths) = at(TEXT);
        for (key, value) in [
            ("url", "http://other.example"),
            ("video.desk.host", "other.example"),
            ("video.desk.fps", "1000"),
            ("voice", "x"),
            ("auto_approve", "true"),
        ] {
            assert!(change(&paths, key, value).is_err(), "{key}");
        }
        assert_eq!(std::fs::read_to_string(paths.config()).unwrap(), TEXT);
    }

    #[test]
    fn an_agent_and_the_voice_are_lent_and_taken_back() {
        let lending = format!(
            "{TEXT}\n[tts]\nprotocol = \"wyoming\"\nurl = \"tcp://voice.example:10200\"\n\n[[providers]]\nid = \"my_agent\"\ncommand = \"claude\"\n"
        );
        let (_dir, paths) = at(&lending);
        change(&paths, "offer_agent.my_agent", "true").unwrap();
        change(&paths, "offer_voice", "true").unwrap();
        let offers = Config::load(&paths).unwrap().offers;
        assert_eq!(offers.agents[0].id, "my-agent");
        assert_eq!(offers.agents[0].provider, "my_agent");
        assert_eq!(offers.voices.len(), 1);
        change(&paths, "offer_agent.my_agent", "false").unwrap();
        change(&paths, "offer_voice", "false").unwrap();
        assert!(Config::load(&paths).unwrap().offers.is_empty());
        assert!(change(&paths, "offer_agent.other", "true").is_err());
    }

    #[test]
    fn no_address_is_shown() {
        let config = Config::parse(TEXT).unwrap();
        let shown = format!("{:?}{:?}", facts(&config), settings(&config));
        assert!(!shown.contains("example"), "{shown}");
    }
}
