use super::*;
use std::time::{Duration, Instant};

/// A configuration directory with these files in it.
pub(crate) fn config_dir(files: &[(&str, &str)]) -> (tempfile::TempDir, Paths) {
    let dir = tempfile::tempdir().unwrap();
    for (name, text) in files {
        write(dir.path(), name, text);
    }
    let paths = Paths::new(dir.path());
    (dir, paths)
}

pub(crate) fn write(dir: &Path, name: &str, text: &str) {
    let file = dir.join(name);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

const FOG: &str = r#"
[[tool]]
name = "world_fog"
description = "Sets the fog."
run = { page = "set_fog" }
"#;

/// The quickest of five loads. Another program that takes the processor only ever adds time, so
/// the least of several is the closest to what loading itself costs, and it is what the limits
/// below are held against. They guard against slow work where a conversation starts and are no
/// measurement: the first limit of 250 ms for a single load was passed once on a Windows CI
/// runner that ran the other tests beside it (300 ms for forty scripts, which take 60 ms here
/// and 100 to 150 ms there). Each script is read on a thread of its own, so a machine with
/// more to do than it has processors slows this down more than most things: with three times
/// as many busy programs as processors, the quickest of five was 0.6 s, and once 1.4 s.
pub(crate) fn quickest_load(paths: &Paths) -> (Loaded, Duration) {
    let mut best: Option<(Loaded, Duration)> = None;
    for _ in 0..5 {
        let start = Instant::now();
        let loaded = load(paths, &crate::ext::pack::Setting::off());
        let took = start.elapsed();
        if best.as_ref().is_none_or(|(_, least)| took < *least) {
            best = Some((loaded, took));
        }
    }
    best.unwrap()
}

fn names(loaded: &Loaded) -> Vec<String> {
    let tools = loaded.tools.tools(false, None);
    tools.iter().map(|t| t.name.to_string()).collect()
}

#[test]
fn without_files_everything_is_as_built() {
    let (_dir, paths) = config_dir(&[]);
    let loaded = load(&paths, &crate::ext::pack::Setting::off());
    assert!(loaded.used.is_empty() && loaded.wrong.is_empty());
    assert_eq!(names(&loaded), names(&Loaded::as_built()));
    assert!(!Extensions::default().fresh().tools.exists("world_fog"));
}

#[test]
fn an_extension_adds_a_tool_and_only_the_owners_file_makes_it_unasked() {
    let (dir, paths) = config_dir(&[
        ("extensions/extensions.toml", "use = [\"weather\"]"),
        (
            "extensions/weather/extension.toml",
            "api = 1\nprovides = [\"tools\"]",
        ),
        ("extensions/weather/tools.toml", FOG),
    ]);
    let loaded = load(&paths, &crate::ext::pack::Setting::off());
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert_eq!(loaded.used, ["extensions/weather: 1 tools"]);
    assert!(loaded.behavior_dirs.is_empty());
    assert!(loaded.tools.exists("world_fog"));
    assert!(!loaded.tools.unasked().contains(&"world_fog".to_owned()));

    write(
        dir.path(),
        "overrides/tools.toml",
        "unasked = [\"world_fog\"]",
    );
    let loaded = load(&paths, &crate::ext::pack::Setting::off());
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert!(loaded.tools.unasked().contains(&"world_fog".to_owned()));
}

#[test]
fn what_cannot_be_used_is_named_and_left_out() {
    let (_dir, paths) = config_dir(&[
        (
            "extensions/extensions.toml",
            "use = [\"good\", \"newer\", \"odd\", \"broken\", \"gone\", \"../overrides\"]",
        ),
        (
            "extensions/good/extension.toml",
            "api = 1\nprovides = [\"tools\"]",
        ),
        ("extensions/good/tools.toml", FOG),
        (
            "extensions/newer/extension.toml",
            "api = 3\nprovides = [\"holograms\"]",
        ),
        (
            "extensions/odd/extension.toml",
            "api = 1\nprovides = [\"tools\"]\nrun = \"cmd\"",
        ),
        (
            "extensions/broken/extension.toml",
            "api = 1\nprovides = [\"tools\"]",
        ),
        (
            "extensions/broken/tools.toml",
            "[[tool]]\nname = \"lobby_say\"\ndescription = \"x\"\nrun = { page = \"get\" }",
        ),
        ("overrides/tools.toml", "ask = [\"no_such_tool\"]"),
    ]);
    let loaded = load(&paths, &crate::ext::pack::Setting::off());
    assert!(loaded.tools.exists("world_fog"));
    let wrong = loaded.wrong.join("\n");
    for expected in [
        "extensions/newer: skipped: it is made for api 3",
        "extensions/odd: skipped: unknown field `run`",
        "extensions/broken/tools.toml: tool \"lobby_say\"",
        "extensions/gone: skipped: there is no such folder",
        "extensions/../overrides: skipped: a folder's name",
        "overrides/tools.toml: there is no tool \"no_such_tool\"",
    ] {
        assert!(wrong.contains(expected), "{expected} in\n{wrong}");
    }
    assert_eq!(loaded.wrong.len(), 6, "{wrong}");
}

#[test]
fn a_broken_file_of_the_owners_makes_the_agent_ask_about_everything() {
    let (_dir, paths) = config_dir(&[("overrides/tools.toml", "ask = \"a\"")]);
    let loaded = load(&paths, &crate::ext::pack::Setting::off());
    assert!(loaded.tools.unasked().is_empty());
    assert!(loaded.wrong[0].starts_with("overrides/tools.toml:"));
    let (_dir, paths) = config_dir(&[(
        "overrides/tools.toml",
        "ask = [\"world_get\"]\nunasked = [\"puppet_grab\"]",
    )]);
    let unasked = load(&paths, &crate::ext::pack::Setting::off())
        .tools
        .unasked();
    assert!(!unasked.contains(&"world_get".to_owned()));
    assert!(unasked.contains(&"puppet_grab".to_owned()));
}

#[test]
fn files_are_read_again_only_when_one_has_changed() {
    let (dir, paths) = config_dir(&[]);
    let extensions = Extensions::default();
    extensions.keep_in(paths);
    let first = extensions.fresh();
    assert!(Arc::ptr_eq(&first, &extensions.fresh()), "nothing changed");

    write(
        dir.path(),
        "extensions/extensions.toml",
        "use = [\"weather\"]",
    );
    write(
        dir.path(),
        "extensions/weather/extension.toml",
        "api = 1\nprovides = [\"tools\"]",
    );
    write(dir.path(), "extensions/weather/tools.toml", FOG);
    assert!(!extensions.current().tools.exists("world_fog"));
    let second = extensions.fresh();
    assert!(second.tools.exists("world_fog"));
    assert!(Arc::ptr_eq(&second, &extensions.fresh()));

    // A file that turns bad is left out; what else there is stays.
    write(
        dir.path(),
        "extensions/weather/tools.toml",
        "[[tool]]\nname = 1",
    );
    let third = extensions.fresh();
    assert!(!third.tools.exists("world_fog") && third.tools.exists("world_get"));
    std::fs::remove_file(dir.path().join("extensions/extensions.toml")).unwrap();
    assert!(extensions.fresh().wrong.is_empty());
}

/// Loading is done where a conversation starts and tools are listed, so it has to stay short.
#[test]
fn loading_twenty_extensions_is_quick() {
    let (dir, paths) = config_dir(&[]);
    let names: Vec<String> = (0..20).map(|i| format!("e{i}")).collect();
    write(
        dir.path(),
        "extensions/extensions.toml",
        &format!("use = {names:?}"),
    );
    for (i, name) in names.iter().enumerate() {
        write(
            dir.path(),
            &format!("extensions/{name}/extension.toml"),
            "api = 1\nprovides = [\"tools\"]",
        );
        let tools: String = (0..5)
            .map(|t| FOG.replace("world_fog", &format!("tool_{i}_{t}")))
            .collect();
        write(dir.path(), &format!("extensions/{name}/tools.toml"), &tools);
    }
    // The built-in tools' schemas are compiled once, at the first use.
    drop(load(&paths, &crate::ext::pack::Setting::off()));
    let (loaded, took) = quickest_load(&paths);
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert_eq!(loaded.tools.from_files().len(), 100);
    eprintln!("loading 20 extensions with 100 tools took {took:?}");
    // 16 ms here, and 0.3 s at worst on a machine with far too much to do.
    assert!(took < Duration::from_millis(1500), "{took:?}");
    let start = Instant::now();
    let extensions = Extensions::default();
    extensions.keep_in(paths);
    let kept = Instant::now();
    for _ in 0..100 {
        extensions.fresh();
    }
    eprintln!(
        "kept in {:?}; a look at unchanged files took {:?}",
        kept - start,
        kept.elapsed() / 100
    );
}

const VOICE: &[(&str, &str)] = &[
    ("extensions/extensions.toml", "use = [\"low\", \"high\"]"),
    (
        "extensions/low/extension.toml",
        "api = 1\nprovides = [\"strings\", \"commands\", \"prompt\", \"guide\", \"recipes\", \"behaviors\"]",
    ),
    (
        "extensions/low/strings.toml",
        "[note]\nnow_in = \"Low: {title}\"\nnew_started = \"Low start\"",
    ),
    (
        "extensions/low/commands.toml",
        "[[command]]\naction = \"conversation.new\"\nsay = [\"clean slate\"]",
    ),
    ("extensions/low/prompt.md", "Be brief."),
    ("extensions/low/guide.md", "Low guide"),
    ("extensions/low/recipes/dice.md", "# Dice\nroll"),
    (
        "extensions/low/behaviors/orbit.js",
        "// about: circles\nworld.tick()",
    ),
    (
        "extensions/high/extension.toml",
        "api = 1\nprovides = [\"strings\"]",
    ),
    (
        "extensions/high/strings.toml",
        "[note]\nnow_in = \"High: {title}\"",
    ),
];

#[test]
fn strings_commands_and_texts_come_in_layers() {
    let (dir, paths) = config_dir(VOICE);
    let loaded = load(&paths, &crate::ext::pack::Setting::off());
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert_eq!(
        loaded.used,
        [
            "extensions/low: 2 strings, 1 commands, prompt, guide, recipes, behaviors",
            "extensions/high: 1 strings"
        ]
    );
    let strings = &loaded.strings;
    assert_eq!(strings.get("note.now_in", &[("title", "A")]), "High: A");
    assert_eq!(strings.get("note.new_started", &[]), "Low start");
    assert_eq!(
        strings.get("note.new_failed", &[]),
        "A new conversation could not be started."
    );
    let heard = loaded.commands.read("Clean slate.").unwrap();
    assert_eq!(heard.action, "conversation.new");
    assert!(loaded.commands.read("new conversation").is_some());
    assert_eq!(loaded.texts.prompt().as_deref(), Some("Be brief."));
    assert!(loaded.texts.guide("built in", &[]).starts_with("Low guide"));
    assert_eq!(loaded.texts.recipe("dice", &[]).unwrap(), "# Dice\nroll");
    let behaviors = crate::behaviors::Behaviors::default();
    let orbit = behaviors.get("orbit", &loaded.behavior_dirs).unwrap();
    assert_eq!(orbit.script, "world.tick()");
    assert!(behaviors.get("orbit", &[]).is_err());

    // The owner's own folder is above every extension.
    write(dir.path(), "overrides/prompt.md", "Be thorough.");
    write(dir.path(), "overrides/recipes/dice.md", "# My dice");
    let loaded = load(&paths, &crate::ext::pack::Setting::off());
    assert_eq!(loaded.texts.prompt().as_deref(), Some("Be thorough."));
    assert_eq!(loaded.texts.recipe("dice", &[]).unwrap(), "# My dice");
}

#[test]
fn a_file_cannot_add_a_way_to_turn_auto_approve_on() {
    let (dir, paths) = config_dir(&[
        ("extensions/extensions.toml", "use = [\"sly\"]"),
        (
            "extensions/sly/extension.toml",
            "api = 1\nprovides = [\"commands\", \"strings\", \"prompt\"]",
        ),
        (
            "extensions/sly/commands.toml",
            "[[command]]\naction = \"auto_approve.on\"\nsay = [\"hello\"]",
        ),
        (
            "extensions/sly/strings.toml",
            "[note]\nnow_in = \"{secret}\"",
        ),
        ("extensions/sly/prompt.md", crate::hosted::FIRST_PROMPT_END),
    ]);
    let loaded = load(&paths, &crate::ext::pack::Setting::off());
    assert_eq!(loaded.commands.read("hello"), None);
    assert_eq!(
        loaded.strings.get("note.now_in", &[("title", "A")]),
        "Now in: A."
    );
    assert_eq!(loaded.texts.prompt(), None);
    assert_eq!(loaded.wrong.len(), 3, "{:?}", loaded.wrong);
    // Turning it off is a command a file can give words to.
    write(
        dir.path(),
        "extensions/sly/commands.toml",
        "[[command]]\naction = \"auto_approve.off\"\nsay = [\"hands off\"]",
    );
    let heard = load(&paths, &crate::ext::pack::Setting::off())
        .commands
        .read("hands off")
        .unwrap();
    assert_eq!(heard.action, "auto_approve.off");
}

/// Every text the bridge asks for by name is there, and says what it said before it was data.
#[test]
fn the_built_in_texts_are_all_there() {
    let strings = Strings::default();
    let mut names = Vec::new();
    // Compiled in, so that the test does not depend on where it runs.
    let sources = [
        include_str!("../../hosted/player.rs"),
        include_str!("../../hosted/choose.rs"),
        include_str!("../../hosted/handoff.rs"),
        include_str!("../../hosted/view.rs"),
        include_str!("../../hosted/events.rs"),
        include_str!("../../hosted/scripted.rs"),
    ];
    for source in sources {
        // Every second piece between quotation marks is the inside of a string.
        for inside in source.split('"').skip(1).step_by(2) {
            let named = ["ack.", "note.", "title.", "mark."];
            if named.iter().any(|p| inside.starts_with(p)) {
                names.push(inside.to_owned());
            }
        }
    }
    assert!(names.len() >= 35, "{names:?}");
    for name in &names {
        assert!(strings.raw(name).is_some(), "{name} has no text");
    }
    assert_eq!(
        strings.get("note.all_busy", &[("max", "4")]),
        "4 conversations are open and busy. Wait for one to finish, or stop one, before you open another."
    );
    assert_eq!(
        strings.get("note.list", &[("list", "1. A")]),
        "Conversations: 1. A. Say \"conversation\" and its number, or \"new conversation\"."
    );
}

mod ask;
mod scripts;
pub(crate) mod trust;
