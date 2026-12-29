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

fn names(loaded: &Loaded) -> Vec<String> {
    let tools = loaded.tools.tools(false, None);
    tools.iter().map(|t| t.name.to_string()).collect()
}

#[test]
fn without_files_everything_is_as_built() {
    let (_dir, paths) = config_dir(&[]);
    let loaded = load(&paths);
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
    let loaded = load(&paths);
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert_eq!(loaded.used, ["extensions/weather: 1 tools"]);
    assert!(loaded.tools.exists("world_fog"));
    assert!(!loaded.tools.unasked().contains(&"world_fog".to_owned()));

    write(
        dir.path(),
        "overrides/tools.toml",
        "unasked = [\"world_fog\"]",
    );
    let loaded = load(&paths);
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
            "api = 2\nprovides = [\"holograms\"]",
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
    let loaded = load(&paths);
    assert!(loaded.tools.exists("world_fog"));
    let wrong = loaded.wrong.join("\n");
    for expected in [
        "extensions/newer: skipped: it is made for api 2",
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
    let loaded = load(&paths);
    assert!(loaded.tools.unasked().is_empty());
    assert!(loaded.wrong[0].starts_with("overrides/tools.toml:"));
    let (_dir, paths) = config_dir(&[(
        "overrides/tools.toml",
        "ask = [\"world_get\"]\nunasked = [\"puppet_grab\"]",
    )]);
    let unasked = load(&paths).tools.unasked();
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
fn loading_twenty_extensions_takes_well_under_a_quarter_of_a_second() {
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
    drop(load(&paths));
    let start = Instant::now();
    let loaded = load(&paths);
    let took = start.elapsed();
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert_eq!(loaded.tools.from_files().len(), 100);
    eprintln!("loading 20 extensions with 100 tools took {took:?}");
    assert!(took < Duration::from_millis(250), "{took:?}");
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
