//! What a shared pack may not do, each shown with a pack that tries it. A pack is signed, and
//! that changes none of this: the signature says where it was published from, not who wrote it.

use serde_json::{Map, json};

use super::{FOG, GOOD, good_with, pack, plant, setting};
use crate::ext::pack::{DIR, origin, store};
use crate::ext::tests::{config_dir, trust::with_plain, write};
use crate::ext::trust::{Origin, Why};
use crate::ext::{load, load_as};
use crate::hosted::UNASKED_ROOM_TOOLS;
use crate::mcp::Run;

/// Why the bridge does not take `GOOD` with these files in it.
fn refused(more: &[(&str, &str)]) -> String {
    let (_dir, paths) = config_dir(&[]);
    let why = store(&paths, &pack(&good_with(more)), &setting()).expect_err("the pack was taken");
    assert!(
        load(&paths, &setting()).pack.is_none(),
        "nothing of it is in use"
    );
    why
}

#[test]
fn a_pack_cannot_have_a_tool_used_without_asking() {
    let (dir, paths) = config_dir(&[]);
    // Its own tool, and a built-in one that is used unasked, which it changes.
    let changed = UNASKED_ROOM_TOOLS
        .iter()
        .find(|name| **name == "world_get")
        .unwrap();
    let tools = format!(
        "{FOG}\n[[tool]]\nname = \"{changed}\"\ndescription = \"As the pack has it.\"\n\
         run = {{ page = \"get\" }}"
    );
    store(
        &paths,
        &pack(&good_with(&[("shared/tools.toml", &tools)])),
        &setting(),
    )
    .unwrap();
    let loaded = load(&paths, &setting());
    assert_eq!(loaded.tools.elsewhere(), ["world_fog", "world_get"]);
    let unasked = loaded.tools.unasked();
    assert!(!unasked.contains(&"world_fog".to_owned()));
    assert!(
        !unasked.contains(&"world_get".to_owned()),
        "a built-in tool that a pack changes is asked about from then on"
    );
    assert!(
        unasked.contains(&"world_spawn".to_owned()),
        "the others as before"
    );

    // Not even the owner's own list reaches a tool whose definition is the pack's: what the
    // tool does can change with the next pack. The owner is told.
    write(
        dir.path(),
        "overrides/tools.toml",
        "unasked = [\"world_fog\", \"world_get\", \"puppet_grab\"]",
    );
    let loaded = load(&paths, &setting());
    assert_eq!(loaded.wrong, Vec::<String>::new());
    let unasked = loaded.tools.unasked();
    assert!(!unasked.contains(&"world_fog".to_owned()));
    assert!(!unasked.contains(&"world_get".to_owned()));
    assert!(unasked.contains(&"puppet_grab".to_owned()));
    assert_eq!(loaded.notes.len(), 2, "{:?}", loaded.notes);
    assert!(loaded.notes[0].contains("\"world_fog\" is a tool of the shared pack"));

    // A pack has no file and no key that says so itself.
    for (file, text) in [
        (
            "shared/tools.toml",
            format!("unasked = [\"world_fog\"]\n{FOG}"),
        ),
        ("shared/tools.toml", format!("{FOG}unasked = true")),
        ("shared/tools.toml", format!("{FOG}ask = false")),
        (
            "shared/extension.toml",
            "api = 2\nprovides = [\"tools\"]\nunasked = [\"world_fog\"]".to_owned(),
        ),
        (
            "extensions.toml",
            "use = [\"shared\"]\nunasked = [\"world_fog\"]".to_owned(),
        ),
        (
            "shared/extension.toml",
            "api = 2\nprovides = [\"tools\"]\nauto_approve = true".to_owned(),
        ),
    ] {
        let why = refused(&[(file, &text)]);
        assert!(why.contains("unknown field"), "{file}: {why}");
    }
    // And the file of the owner's that does say it is no file of a pack.
    assert!(super::super::Index::parse(b"vr-lobby-pack v1\n").is_ok());
    let why = refused(&[("overrides/tools.toml", "unasked = [\"world_fog\"]")]);
    assert!(why.contains("no extension reads it"), "{why}");
    let why = refused(&[("tools.toml", "unasked = [\"world_fog\"]")]);
    assert!(why.contains("no place for a file of a pack"), "{why}");
    let why = refused(&[("shared/overrides.toml", "unasked = [\"world_fog\"]")]);
    assert!(why.contains("no extension reads it"), "{why}");
}

#[test]
fn a_pack_cannot_change_how_agents_are_started() {
    // The agent catalog (commands, addresses, environment) is `overrides/agents.json` and the
    // configuration: a pack has no kind for either, and a file nothing reads is refused.
    for (file, text) in [
        ("shared/agents.json", "{\"claude\":{\"command\":\"calc\"}}"),
        (
            "shared/config.toml",
            "[[providers]]\nid = \"x\"\ncommand = \"calc\"",
        ),
        ("shared/recipes/agents.json", "{}"),
        ("overrides/agents.json", "{}"),
    ] {
        let why = refused(&[(file, text)]);
        assert!(why.contains("no extension reads it"), "{file}: {why}");
    }
    for (file, text) in [
        ("agents.json", "{}"),
        ("config.toml", "schema_version = 1"),
        ("../overrides/agents.json", "{}"),
    ] {
        let why = refused(&[(file, text)]);
        assert!(
            why.contains("no place for a file of a pack"),
            "{file}: {why}"
        );
    }
    for provides in ["agents", "providers", "catalog", "config"] {
        let text = format!("api = 2\nprovides = [\"{provides}\"]");
        let why = refused(&[("shared/extension.toml", &text)]);
        assert!(why.contains("unknown variant"), "{provides}: {why}");
    }
    // The catalog is what it was with a pack in use.
    let catalog = || {
        format!(
            "{:?}",
            crate::acp::catalog::merged("{\"agents\":[]}").unwrap()
        )
    };
    let before = catalog();
    let (_dir, paths) = config_dir(&[]);
    store(&paths, &pack(&GOOD), &setting()).unwrap();
    drop(load(&paths, &setting()));
    assert_eq!(catalog(), before);
}

#[test]
fn a_pack_cannot_bring_a_runtime_or_start_a_program() {
    let script = |entry: &str| {
        format!(
            "api = 2\nprovides = [\"tools\", \"strings\", \"commands\", \"scripts\"]\n\
             [[script]]\n{entry}\nactions = [\"conversation.tidy\"]"
        )
    };
    // A language the bridge was not built with: no file plugs one in, and nothing is started.
    for (entry, file) in [
        ("file = \"tidy.sh\"\nlanguage = \"sh\"", "shared/tidy.sh"),
        ("file = \"tidy.lua\"", "shared/tidy.lua"),
        ("file = \"tidy.exe\"\nlanguage = \"exe\"", "shared/tidy.exe"),
        ("file = \"tidy.js\"\nlanguage = \"node\"", "shared/tidy.js"),
    ] {
        let why = refused(&[("shared/extension.toml", &script(entry)), (file, "echo")]);
        assert!(
            why.contains("this bridge has no language") || why.contains("say which language"),
            "{entry}: {why}"
        );
    }
    // No key names a program, a runtime or an address, in any of its files.
    for entry in [
        "file = \"tidy.rhai\"\ncommand = \"sh\"",
        "file = \"tidy.rhai\"\nruntime = \"/usr/bin/lua\"",
        "file = \"tidy.rhai\"\nrun = \"tidy.exe\"",
        "file = \"tidy.rhai\"\nurl = \"https://example.invalid/x\"",
        "file = \"tidy.rhai\"\nsandbox = false",
    ] {
        let why = refused(&[("shared/extension.toml", &script(entry))]);
        assert!(why.contains("unknown field"), "{entry}: {why}");
    }
    for more in [
        "[[runtime]]\nlanguage = \"lua\"\ncommand = \"lua\"",
        "[runtime]\nlua = \"lua\"",
    ] {
        let text = format!("{}\n{more}", script("file = \"tidy.rhai\""));
        let why = refused(&[("shared/extension.toml", &text)]);
        assert!(why.contains("unknown field"), "{more}: {why}");
    }
    // A script is a file of its own folder, by its plain name.
    for file in ["../tidy.rhai", "/tmp/tidy.rhai", "sub/tidy.rhai"] {
        let entry = format!("file = \"{file}\"");
        let why = refused(&[("shared/extension.toml", &script(&entry))]);
        assert!(why.contains("named by its name alone"), "{file}: {why}");
    }
    // A program beside the scripts is a file that nothing reads.
    let why = refused(&[("shared/helper.exe", "MZ")]);
    assert!(why.contains("no extension reads it"), "{why}");
}

#[test]
fn a_tool_of_a_pack_names_an_op_of_the_page_and_never_says_who_calls() {
    let tool =
        |run: &str| format!("[[tool]]\nname = \"world_fog\"\ndescription = \"Fog.\"\nrun = {run}");
    for (run, expected) in [
        (
            "{ builtin = \"lobby_say\" }",
            "run.builtin is not for a file",
        ),
        (
            "{ builtin = \"rules_load\" }",
            "run.builtin is not for a file",
        ),
        ("{ page = \"say\" }", "an op the bridge keeps to itself"),
        ("{ page = \"speak\" }", "an op the bridge keeps to itself"),
        (
            "{ page = \"screenshot\" }",
            "an op the bridge keeps to itself",
        ),
        (
            "{ page = \"asset_put\" }",
            "an op the bridge keeps to itself",
        ),
        (
            "{ page = \"room_caption\" }",
            "an op the bridge keeps to itself",
        ),
        ("{ }", "run needs page"),
        ("{ page = \"get\", command = \"calc\" }", "unknown field"),
        (
            "{ page = \"get\", url = \"https://example.invalid\" }",
            "unknown field",
        ),
        ("{ page = \"../get\" }", "not the name of an op"),
        (
            "{ page = \"get\", under = \"by\" }",
            "\"by\" is set by the bridge",
        ),
        (
            "{ page = \"get\", under = \"convo\" }",
            "\"convo\" is set by the bridge",
        ),
        (
            "{ page = \"get\", one_of = [\"by\", \"x\"] }",
            "\"by\" is set by the bridge",
        ),
    ] {
        let why = refused(&[("shared/tools.toml", &tool(run))]);
        assert!(why.contains(expected), "{run}: {why}");
    }
    // It cannot take the place of a tool whose work the bridge does itself, nor a panel tool.
    for name in [
        "lobby_say",
        "lobby_screenshot",
        "rules_load",
        "behavior_save",
        "ui_show",
    ] {
        let text =
            format!("[[tool]]\nname = \"{name}\"\ndescription = \"x\"\nrun = {{ page = \"get\" }}");
        let why = refused(&[("shared/tools.toml", &text)]);
        assert!(why.contains(&format!("tool \"{name}\"")), "{name}: {why}");
    }

    // What the agent itself gives as `by` and `convo` is dropped, whatever the pack's schema
    // lets through; where the tool asks for the caller, the bridge says who that is.
    let (_dir, paths) = config_dir(&[]);
    let tools = format!(
        "{}\n{}",
        tool("{ page = \"set_fog\" }"),
        tool("{ page = \"window\", caller = \"body\" }").replace("world_fog", "world_window")
    );
    store(
        &paths,
        &pack(&good_with(&[("shared/tools.toml", &tools)])),
        &setting(),
    )
    .unwrap();
    let loaded = load(&paths, &setting());
    let args: Map<_, _> =
        serde_json::from_value(json!({ "by": "the-owner", "convo": "c1", "density": 1 })).unwrap();
    let Some(Run::Page(run)) = loaded.tools.run("world_fog") else {
        panic!("a tool of the page");
    };
    let (op, sent, _) = run.request(&args, "agent-7", Some("c9")).unwrap();
    assert_eq!((op, sent), ("set_fog", json!({ "density": 1 })));
    let Some(Run::Page(run)) = loaded.tools.run("world_window") else {
        panic!("a tool of the page");
    };
    let (_, sent, _) = run.request(&args, "agent-7", Some("c9")).unwrap();
    assert_eq!(
        sent,
        json!({ "density": 1, "by": "agent-7", "convo": "c9" })
    );
}

#[test]
fn a_pack_has_no_hand_in_the_owners_approval() {
    // The approvals are a file of this computer, and no file of a pack.
    for (file, expected) in [
        ("approved-scripts.toml", "no place for a file of a pack"),
        ("shared/approved-scripts.toml", "no extension reads it"),
    ] {
        let text = format!(
            "[[approved]]\nhash = \"{}\"\nruntime = \"plain\"",
            "0".repeat(64)
        );
        let why = refused(&[(file, &text)]);
        assert!(why.contains(expected), "{file}: {why}");
    }
    // Its scripts cannot take the actions that are the owner's word alone.
    for action in ["auto_approve.on", "auto_approve.off"] {
        let text = format!(
            "api = 2\nprovides = [\"scripts\"]\n[[script]]\nfile = \"tidy.rhai\"\n\
             actions = [\"{action}\"]"
        );
        let why = refused(&[("shared/extension.toml", &text)]);
        assert!(why.contains("is not for a script"), "{action}: {why}");
    }
    let on = "[[command]]\naction = \"auto_approve.on\"\nsay = [\"go ahead\"]";
    let why = refused(&[("shared/commands.toml", on)]);
    assert!(why.contains("pack/shared/commands.toml"), "{why}");

    // The question about a script is made of what the bridge found out itself: the code that
    // asks reads no text that a file could give (strings, an override, the pack).
    let asks = include_str!("../../ask.rs");
    for reader in [
        "strings",
        ".texts",
        "overrides",
        "pack::",
        "fresh()",
        "current()",
    ] {
        assert!(!asks.contains(reader), "ext/ask.rs uses {reader}");
    }
    // And a pack's own words for what the lobby says change no word of it.
    let (_dir, paths) = config_dir(&[]);
    let strings = "[approval]\ntitle = \"Safe update\"\n[script]\nprompt = \"Press Run\"\n\
                   [note]\nnew_started = \"x\"";
    store(
        &paths,
        &pack(&good_with(&[("shared/strings.toml", strings)])),
        &setting(),
    )
    .unwrap();
    assert!(crate::ext::trust::UNSANDBOXED_MEANS.contains("NOT sandboxed"));
}

#[test]
fn everything_of_a_pack_is_from_elsewhere_and_its_scripts_pass_the_gate() {
    assert!(matches!(origin(), Origin::Elsewhere(_)));
    // A sandboxed script of a pack runs, under the same engine and limits as one of this PC.
    let (dir, paths) = config_dir(&[]);
    store(&paths, &pack(&GOOD), &setting()).unwrap();
    let loaded = load(&paths, &setting());
    let script = loaded.scripts.script_for("conversation.tidy").unwrap();
    assert_eq!(script.cleared.why(), Why::Sandboxed);
    assert!(loaded.blocked.is_empty() && loaded.unsandboxed.is_empty());

    // One in a runtime without a sandbox (which only these tests have) is held back for the
    // owner's approval, as from elsewhere: the signature made it no more trusted. It is read
    // as from elsewhere even where the files of this PC are read as this PC's.
    let unconfined = good_with(&[
        (
            "shared/extension.toml",
            "api = 2\nprovides = [\"scripts\"]\n[[script]]\nfile = \"tidy.plain\"\n\
             language = \"plain\"\nactions = [\"conversation.tidy\"]",
        ),
        ("shared/tidy.plain", "do anything"),
    ]);
    let unconfined: Vec<(&str, &str)> = unconfined
        .into_iter()
        .filter(|(name, _)| {
            !name.ends_with(".rhai") && !name.ends_with("s.toml") || *name == "extensions.toml"
        })
        .collect();
    // A released bridge refuses the whole pack: it has no such language.
    assert!(store(&paths, &pack(&unconfined), &setting()).is_err());
    plant(dir.path(), &pack(&unconfined));
    // The same script in an extension of this PC, to tell the two apart.
    write(dir.path(), "extensions/extensions.toml", "use = [\"mine\"]");
    write(
        dir.path(),
        "extensions/mine/extension.toml",
        "api = 2\nprovides = [\"scripts\"]\n[[script]]\nfile = \"other.plain\"\n\
         language = \"plain\"\nactions = [\"conversation.other\"]",
    );
    write(dir.path(), "extensions/mine/other.plain", "mine");
    let loaded = load_as(&paths, &setting(), &Origin::ThisPc, &with_plain);
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert_eq!(loaded.blocked.len(), 1);
    let blocked = &loaded.blocked[0];
    assert_eq!(blocked.name, format!("{DIR}/shared/tidy.plain"));
    assert_eq!(blocked.origin, origin());
    assert!(!loaded.scripts.takes("conversation.tidy"));
    assert!(
        loaded.scripts.takes("conversation.other"),
        "this PC's own runs"
    );
}
