//! The shared pack: its signature, how it is kept and swapped, and where it stands among the
//! layers. What a pack may not do is in `limits.rs`, the fetching in `site.rs`.

mod limits;
mod site;

use std::path::Path;
use std::sync::Arc;

use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};

use super::check::index_of;
use super::*;
use crate::ext::tests::{config_dir, write};
use crate::ext::{Extensions, Loaded, load};

/// The pack key of these tests. The real one is in no file.
pub(super) fn key() -> SigningKey {
    SigningKey::from_bytes(&[9; 32])
}

pub(super) fn setting() -> Setting {
    Setting {
        enabled: true,
        pin: None,
        url: "https://site.invalid/bridge-pack/v1/".into(),
        key: Some(key().verifying_key().to_bytes()),
    }
}

pub(super) fn sign(index: &[u8], by: &SigningKey) -> String {
    base64::engine::general_purpose::STANDARD.encode(by.sign(index).to_bytes())
}

/// These files as a pack, signed with the tests' key.
pub(super) fn pack(files: &[(&str, &str)]) -> Fetched {
    let files: Vec<(String, Vec<u8>)> = files
        .iter()
        .map(|(name, text)| ((*name).to_owned(), text.as_bytes().to_vec()))
        .collect();
    let index = index_of(&files);
    Fetched {
        signature: sign(&index, &key()),
        index,
        files,
    }
}

pub(super) const FOG: &str = r#"
[[tool]]
name = "world_fog"
description = "Sets the fog, says the pack."
run = { page = "set_fog" }
"#;

const TIDY: &str = "fn conversation_tidy(ctx) { \"tidied by the pack\" }";

/// A pack with one extension that has a tool, a text, a command and a script.
pub(super) const GOOD: [(&str, &str); 6] = [
    ("extensions.toml", "use = [\"shared\"]"),
    (
        "shared/extension.toml",
        "api = 2\nprovides = [\"tools\", \"strings\", \"commands\", \"scripts\"]\n\
         [[script]]\nfile = \"tidy.rhai\"\nactions = [\"conversation.tidy\"]",
    ),
    ("shared/tools.toml", FOG),
    (
        "shared/strings.toml",
        "[note]\nnew_started = \"Pack page.\"",
    ),
    (
        "shared/commands.toml",
        "[[command]]\naction = \"conversation.tidy\"\nsay = [\"tidy up\"]",
    ),
    ("shared/tidy.rhai", TIDY),
];

/// `GOOD` with these files added, or put in the place of the ones of the same name.
pub(super) fn good_with<'a>(more: &[(&'a str, &'a str)]) -> Vec<(&'a str, &'a str)> {
    let mut files: Vec<(&str, &str)> = GOOD
        .iter()
        .filter(|(name, _)| !more.iter().any(|(other, _)| other == name))
        .copied()
        .collect();
    files.extend(more);
    files
}

/// Puts a pack where a fetched one is kept, without checking anything: what a disk could hold
/// after someone wrote to it.
pub(super) fn plant(dir: &Path, fetched: &Fetched) -> String {
    let fingerprint = sha256(&fetched.index);
    let at = dir.join(DIR).join(&fingerprint);
    std::fs::create_dir_all(at.join(FILES_DIR)).unwrap();
    std::fs::write(at.join(INDEX), &fetched.index).unwrap();
    std::fs::write(at.join(SIGNATURE), &fetched.signature).unwrap();
    for (name, data) in &fetched.files {
        let file = at.join(FILES_DIR).join(name);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, data).unwrap();
    }
    std::fs::write(dir.join(DIR).join(CURRENT), &fingerprint).unwrap();
    fingerprint
}

fn names(loaded: &Loaded) -> Vec<String> {
    let tools = loaded.tools.tools(false, None);
    tools.iter().map(|t| t.name.to_string()).collect()
}

#[test]
fn a_signed_pack_is_taken_and_one_that_is_not_what_was_signed_is_refused() {
    let key = key().verifying_key().to_bytes();
    let good = pack(&GOOD);
    let index = good.verified(&key).unwrap();
    assert_eq!(index.files.len(), GOOD.len());
    assert_eq!(index.fingerprint, sha256(&good.index));

    // Another key, however good the pack.
    let other = SigningKey::from_bytes(&[3; 32]);
    let mut forged = good.clone();
    forged.signature = sign(&forged.index, &other);
    let why = forged.verified(&key).unwrap_err();
    assert!(why.contains("not signed with this program's key"), "{why}");
    // The release key's signature is not the pack key's: they are two keys.
    assert!(good.verified(&other.verifying_key().to_bytes()).is_err());

    // The index changed after it was signed: a line more, a hash another.
    let mut more = good.clone();
    more.index
        .extend_from_slice(format!("{}  shared/extra.rhai\n", "0".repeat(64)).as_bytes());
    assert!(more.verified(&key).is_err());
    let mut other_hash = good.clone();
    let at = other_hash.index.len() - 80;
    other_hash.index[at] ^= 1;
    assert!(other_hash.verified(&key).is_err());

    // A file changed, cut short, missing, or one more than was signed.
    let mut changed = good.clone();
    changed.files[2].1.extend_from_slice(b"\n# more");
    let why = changed.verified(&key).unwrap_err();
    assert!(
        why.contains("shared/tools.toml is not the file that was signed"),
        "{why}"
    );
    let mut cut = good.clone();
    cut.files[5].1.truncate(10);
    assert!(cut.verified(&key).unwrap_err().contains("shared/tidy.rhai"));
    let mut missing = good.clone();
    missing.files.pop();
    assert!(missing.verified(&key).is_err());
    let mut added = good.clone();
    added.files.push(("shared/more.rhai".into(), b"x".to_vec()));
    assert!(added.verified(&key).is_err());

    // No signature at all, or one that is not a signature.
    for signature in ["", "AAAA", &"A".repeat(2000)] {
        let mut unsigned = good.clone();
        unsigned.signature = signature.to_owned();
        assert!(unsigned.verified(&key).is_err(), "{signature}");
    }
}

#[test]
fn a_pack_has_limits_on_its_size() {
    let key = key().verifying_key().to_bytes();
    // Signed and listed as it is, and still too large: a file, then all of them together.
    let big = "x".repeat(MAX_FILE_BYTES + 1);
    let large = pack(&good_with(&[("shared/tidy.rhai", &big)]));
    let why = large.verified(&key).unwrap_err();
    assert!(why.contains("shared/tidy.rhai is larger than"), "{why}");

    let chunk = "y".repeat(MAX_FILE_BYTES);
    let names: Vec<String> = (0..=MAX_TOTAL_BYTES / MAX_FILE_BYTES)
        .map(|n| format!("shared/f{n}.rhai"))
        .collect();
    let many: Vec<(&str, &str)> = names.iter().map(|name| (&**name, &*chunk)).collect();
    let why = pack(&many).verified(&key).unwrap_err();
    assert!(why.contains("the pack is larger than"), "{why}");

    let lines: String = (0..=MAX_FILES)
        .map(|n| format!("{}  shared/f{n}.rhai\n", "0".repeat(64)))
        .collect();
    let why = Index::parse(format!("{HEADER}\n{lines}").as_bytes()).unwrap_err();
    assert!(why.contains("at most"), "{why}");
    let huge = format!("{HEADER}\n{}", "0".repeat(MAX_INDEX_BYTES));
    assert!(
        Index::parse(huge.as_bytes())
            .unwrap_err()
            .contains("larger")
    );
}

#[test]
fn the_index_lists_only_places_a_pack_has() {
    let line = |path: &str| format!("{HEADER}\n{}  {path}\n", "a".repeat(64));
    for good in [
        "extensions.toml",
        "weather/tools.toml",
        "weather/recipes/clock.md",
        "weather/behaviors/follow.js",
        "w-2_x/Tidy.rhai",
    ] {
        Index::parse(line(good).as_bytes()).unwrap_or_else(|why| panic!("{good}: {why}"));
    }
    for bad in [
        "../overrides/tools.toml",
        "/etc/passwd",
        "C:/x/y",
        "weather/../../config.toml",
        "weather\\tools.toml",
        "weather/.hidden",
        "weather/a/b/c.md",
        "weather/other/x.md",
        "Weather/tools.toml",
        "weather/nul.toml",
        "weather/com1",
        "weather/x.",
        "weather/",
        "config.toml",
        "approved-scripts.toml",
        "agents.json",
        "weather/tools.toml ",
        "weather/tööls.toml",
    ] {
        assert!(Index::parse(line(bad).as_bytes()).is_err(), "{bad}");
    }
    // Another format, a line that is not one, the same file twice (as Windows sees it).
    let hash = "a".repeat(64);
    for bad in [
        format!("vr-lobby-pack v2\n{hash}  extensions.toml\n"),
        format!("{hash}  extensions.toml\n"),
        format!("{HEADER}\n{hash} extensions.toml\n"),
        format!("{HEADER}\n{}  extensions.toml\n", "A".repeat(64)),
        format!("{HEADER}\n\n{hash}  extensions.toml\n"),
        format!("{HEADER}\n{hash}  x/a.rhai\n{hash}  x/A.rhai\n"),
    ] {
        assert!(Index::parse(bad.as_bytes()).is_err(), "{bad}");
    }
    // A pack with nothing in it is a pack: that is how the shared extensions are all taken away.
    assert!(
        Index::parse(format!("{HEADER}\n").as_bytes())
            .unwrap()
            .files
            .is_empty()
    );
}

#[test]
fn a_pack_is_kept_and_read_as_the_lowest_layer_of_files() {
    let (dir, paths) = config_dir(&[]);
    assert_eq!(in_use(&paths, &setting()), Ok(None));
    let fingerprint = store(&paths, &pack(&GOOD), &setting()).unwrap();
    let kept = in_use(&paths, &setting()).unwrap().unwrap();
    assert_eq!(
        (kept.fingerprint.as_str(), kept.files),
        (fingerprint.as_str(), 6)
    );
    assert!(kept.dir.starts_with(dir.path().join(DIR)));

    let loaded = load(&paths, &setting());
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert_eq!(
        loaded.used,
        ["pack/shared: 1 tools, 1 strings, 1 commands, 1 scripts"]
    );
    assert_eq!(loaded.pack.as_ref().unwrap().fingerprint, fingerprint);
    assert!(loaded.tools.exists("world_fog"));
    assert_eq!(loaded.strings.get("note.new_started", &[]), "Pack page.");
    assert_eq!(
        loaded.commands.read("tidy up").unwrap().action,
        "conversation.tidy"
    );
    let script = loaded.scripts.script_for("conversation.tidy").unwrap();
    assert_eq!(script.name, "pack/shared/tidy.rhai");

    // Turned off, or in a build without the key: as if there were none.
    for none in [
        Setting::off(),
        Setting {
            enabled: false,
            ..setting()
        },
        Setting {
            key: None,
            ..setting()
        },
    ] {
        let loaded = load(&paths, &none);
        assert!(loaded.used.is_empty() && loaded.wrong.is_empty() && loaded.pack.is_none());
        assert_eq!(names(&loaded), names(&Loaded::as_built()));
    }
}

#[test]
fn what_is_on_this_pc_comes_above_the_pack_and_the_pack_above_what_is_built_in() {
    let (dir, paths) = config_dir(&[]);
    let files = good_with(&[
        (
            "shared/extension.toml",
            "api = 2\nprovides = [\"tools\", \"strings\", \"commands\", \"scripts\", \"prompt\", \
             \"recipes\", \"behaviors\"]\n[[script]]\nfile = \"tidy.rhai\"\n\
             actions = [\"conversation.tidy\"]",
        ),
        ("shared/prompt.md", "The pack's prompt."),
        ("shared/recipes/clock.md", "# The pack's clock"),
        ("shared/behaviors/orbit.js", "// the pack's"),
        (
            "shared/strings.toml",
            "[note]\nnew_started = \"Pack page.\"\nnow_in = \"Pack: {title}.\"",
        ),
    ]);
    store(&paths, &pack(&files), &setting()).unwrap();

    // The pack alone: above what is built in.
    let loaded = load(&paths, &setting());
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert_eq!(loaded.strings.get("note.new_started", &[]), "Pack page.");
    assert_eq!(loaded.texts.prompt().as_deref(), Some("The pack's prompt."));
    assert_eq!(
        loaded.texts.recipe("clock", &[]).unwrap(),
        "# The pack's clock"
    );
    assert_eq!(loaded.behavior_dirs.len(), 1);

    // The same names on this PC, in an extension and in overrides/.
    for (name, text) in [
        ("extensions/extensions.toml", "use = [\"mine\"]"),
        (
            "extensions/mine/extension.toml",
            "api = 2\nprovides = [\"tools\", \"strings\", \"commands\", \"scripts\", \"recipes\", \
             \"behaviors\"]\n[[script]]\nfile = \"tidy.rhai\"\nactions = [\"conversation.tidy\"]",
        ),
        (
            "extensions/mine/tools.toml",
            "[[tool]]\nname = \"world_fog\"\ndescription = \"My fog.\"\nrun = { page = \"my_fog\" }",
        ),
        (
            "extensions/mine/strings.toml",
            "[note]\nnew_started = \"My page.\"",
        ),
        (
            "extensions/mine/commands.toml",
            "[[command]]\naction = \"conversation.new\"\nsay = [\"tidy up\"]",
        ),
        (
            "extensions/mine/tidy.rhai",
            "fn conversation_tidy(ctx) { \"mine\" }",
        ),
        ("extensions/mine/recipes/clock.md", "# My clock"),
        ("extensions/mine/behaviors/orbit.js", "// mine"),
        ("overrides/prompt.md", "My prompt."),
    ] {
        write(dir.path(), name, text);
    }
    let loaded = load(&paths, &setting());
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert_eq!(loaded.used.len(), 2);
    assert!(
        loaded.used[0].starts_with("pack/shared:"),
        "the pack is the lower one"
    );
    assert!(loaded.used[1].starts_with("extensions/mine:"));
    // A tool, a text, a way to say something, a script, a recipe, a behavior, the prompt: each
    // is this PC's where this PC has one, and the pack's where it has none.
    let Some(crate::mcp::Run::Page(run)) = loaded.tools.run("world_fog") else {
        panic!("a tool of the page");
    };
    assert_eq!(run.op, "my_fog");
    assert!(
        loaded.tools.elsewhere().is_empty(),
        "it is this PC's tool now"
    );
    assert_eq!(loaded.strings.get("note.new_started", &[]), "My page.");
    assert_eq!(
        loaded.strings.get("note.now_in", &[("title", "T")]),
        "Pack: T."
    );
    assert_eq!(
        loaded.commands.read("tidy up").unwrap().action,
        "conversation.new"
    );
    let script = loaded.scripts.script_for("conversation.tidy").unwrap();
    assert_eq!(script.name, "extensions/mine/tidy.rhai");
    assert_eq!(loaded.texts.recipe("clock", &[]).unwrap(), "# My clock");
    assert_eq!(loaded.texts.prompt().as_deref(), Some("My prompt."));
    assert!(loaded.behavior_dirs[0].starts_with(dir.path().join("extensions")));
    assert!(loaded.behavior_dirs[1].starts_with(dir.path().join(DIR)));
}

#[test]
fn a_pack_that_fails_a_check_leaves_the_one_in_use_as_it_was() {
    let (dir, paths) = config_dir(&[]);
    let first = store(&paths, &pack(&GOOD), &setting()).unwrap();
    let files_of = |fingerprint: &str| dir.path().join(DIR).join(fingerprint).join(FILES_DIR);

    // Not signed with the key, a file that was changed, and one whose files cannot be used.
    let mut forged = pack(&good_with(&[(
        "shared/tidy.rhai",
        "fn conversation_tidy(ctx) { 1 }",
    )]));
    forged.signature = sign(&forged.index, &SigningKey::from_bytes(&[3; 32]));
    let mut changed = pack(&GOOD);
    changed.files[5].1 = b"fn conversation_tidy(ctx) { \"changed on the way\" }".to_vec();
    let broken = pack(&good_with(&[("shared/tools.toml", "[[tool]]\nname = 7")]));
    let no_handler = pack(&good_with(&[("shared/tidy.rhai", "fn other(ctx) { 1 }")]));
    for (bad, expected) in [
        (&forged, "not signed with this program's key"),
        (&changed, "not the file that was signed"),
        (&broken, "pack/shared/tools.toml"),
        (&no_handler, "pack/shared/tidy.rhai"),
    ] {
        let why = store(&paths, bad, &setting()).unwrap_err();
        assert!(why.contains(expected), "{expected} in {why}");
        let kept = in_use(&paths, &setting()).unwrap().unwrap();
        assert_eq!(kept.fingerprint, first, "the last good one");
        assert!(load(&paths, &setting()).tools.exists("world_fog"));
    }
    // Nothing of them is left behind.
    let left: Vec<String> = std::fs::read_dir(dir.path().join(DIR))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(left.len(), 2, "{left:?}");

    // The next good one takes its place, whole; the one before goes with the one after that.
    let files = good_with(&[("shared/strings.toml", "[note]\nnew_started = \"Second.\"")]);
    let second = store(&paths, &pack(&files), &setting()).unwrap();
    assert_ne!(second, first);
    assert_eq!(
        in_use(&paths, &setting()).unwrap().unwrap().fingerprint,
        second
    );
    assert!(files_of(&first).is_dir(), "whoever reads it now may finish");
    store(&paths, &pack(&GOOD), &setting()).unwrap();
    store(&paths, &pack(&files), &setting()).unwrap();
    assert!(files_of(&second).is_dir() && files_of(&first).is_dir());
    let third = store(&paths, &pack(&[]), &setting()).unwrap();
    assert!(!files_of(&first).exists(), "two packs back");
    assert_eq!(load(&paths, &setting()).pack.unwrap().fingerprint, third);
}

#[test]
fn the_pack_on_disk_is_checked_each_time_it_is_read() {
    let (dir, paths) = config_dir(&[]);
    let fingerprint = store(&paths, &pack(&GOOD), &setting()).unwrap();
    let files = dir.path().join(DIR).join(&fingerprint).join(FILES_DIR);
    let unused = |paths: &Paths| {
        let loaded = load(paths, &setting());
        assert!(loaded.pack.is_none() && loaded.used.is_empty());
        assert!(!loaded.tools.exists("world_fog"));
        assert_eq!(loaded.wrong.len(), 1, "{:?}", loaded.wrong);
        loaded.wrong[0].clone()
    };

    // A file that was changed on disk, in place.
    let tools = std::fs::read_to_string(files.join("shared/tools.toml")).unwrap();
    std::fs::write(
        files.join("shared/tools.toml"),
        tools.replace("set_fog", "get"),
    )
    .unwrap();
    let why = unused(&paths);
    assert!(
        why.contains("does not check out") && why.contains("shared/tools.toml"),
        "{why}"
    );
    std::fs::write(files.join("shared/tools.toml"), tools).unwrap();
    assert!(load(&paths, &setting()).pack.is_some());

    // A file put beside the signed ones: an agent catalog, say, or a second tools file.
    std::fs::write(files.join("shared/agents.json"), "{}").unwrap();
    assert!(unused(&paths).contains("not those the pack lists"));
    std::fs::remove_file(files.join("shared/agents.json")).unwrap();

    // A pack planted whole with another key, and `current` pointed at something else.
    let mut forged = pack(&good_with(&[(
        "shared/tidy.rhai",
        "fn conversation_tidy(ctx) { 2 }",
    )]));
    forged.signature = sign(&forged.index, &SigningKey::from_bytes(&[3; 32]));
    plant(dir.path(), &forged);
    assert!(unused(&paths).contains("not signed with this program's key"));
    std::fs::write(dir.path().join(DIR).join(CURRENT), "../../extensions").unwrap();
    assert!(unused(&paths).contains("does not name a pack"));
    std::fs::write(dir.path().join(DIR).join(CURRENT), "f".repeat(64)).unwrap();
    assert!(unused(&paths).contains("does not check out"));

    // The next pack from the site puts it right.
    assert_eq!(
        store(&paths, &pack(&GOOD), &setting()).unwrap(),
        fingerprint
    );
    assert!(load(&paths, &setting()).tools.exists("world_fog"));
}

#[test]
fn a_bridge_that_starts_without_a_network_uses_the_pack_it_kept() {
    let (_dir, paths) = config_dir(&[]);
    let fingerprint = store(&paths, &pack(&GOOD), &setting()).unwrap();
    // A new bridge: it reads what is on disk, and nothing here asks any site.
    let extensions = Extensions::default();
    extensions.set_pack(setting());
    extensions.keep_in(paths.clone());
    let first = extensions.current();
    assert_eq!(first.pack.as_ref().unwrap().fingerprint, fingerprint);
    assert!(first.tools.exists("world_fog"));
    assert!(Arc::ptr_eq(&first, &extensions.fresh()), "nothing changed");

    // A swap is seen by whoever next lists the tools, and the set is replaced whole.
    let rain = FOG.replace("world_fog", "world_rain");
    let files = good_with(&[("shared/tools.toml", &rain)]);
    store(&paths, &pack(&files), &setting()).unwrap();
    let second = extensions.fresh();
    assert!(!Arc::ptr_eq(&first, &second));
    assert!(second.tools.exists("world_rain") && !second.tools.exists("world_fog"));
    assert!(
        first.tools.exists("world_fog"),
        "who holds the old set keeps it whole"
    );

    // Turned off while it runs: gone with the next reading of the files.
    extensions.set_pack(Setting {
        enabled: false,
        ..setting()
    });
    assert!(!extensions.reload().tools.exists("world_rain"));
}

#[test]
fn a_pin_holds_the_bridge_to_one_pack() {
    let (_dir, paths) = config_dir(&[]);
    let first = store(&paths, &pack(&GOOD), &setting()).unwrap();
    let pinned = Setting {
        pin: Some(first[..12].to_owned()),
        ..setting()
    };
    assert_eq!(in_use(&paths, &pinned).unwrap().unwrap().fingerprint, first);
    let other = pack(&good_with(&[(
        "shared/strings.toml",
        "[note]\nnew_started = \"Other.\"",
    )]));
    let why = store(&paths, &other, &pinned).unwrap_err();
    assert!(why.contains("[pack] pin allows only"), "{why}");
    assert_eq!(in_use(&paths, &pinned).unwrap().unwrap().fingerprint, first);
    // Pinned to a pack that is not the one kept here: none is used, and it is said.
    let elsewhere = Setting {
        pin: Some("0".repeat(8)),
        ..setting()
    };
    let loaded = load(&paths, &elsewhere);
    assert!(loaded.pack.is_none() && loaded.wrong[0].contains("pin allows only"));
}

#[test]
fn what_is_made_for_a_later_bridge_is_left_out_and_the_rest_is_used() {
    let (_dir, paths) = config_dir(&[]);
    let files = good_with(&[
        ("extensions.toml", "use = [\"shared\", \"newer\"]"),
        (
            "newer/extension.toml",
            "api = 99\nprovides = [\"holograms\"]\nwants = [\"world_fog\"]",
        ),
        ("newer/holograms.toml", "whatever a later bridge reads"),
    ]);
    store(&paths, &pack(&files), &setting()).unwrap();
    let loaded = load(&paths, &setting());
    // Not wrong: `config check` stays green on the older bridge.
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert_eq!(loaded.used.len(), 1);
    assert!(loaded.tools.exists("world_fog"));
    assert_eq!(loaded.notes.len(), 1, "{:?}", loaded.notes);
    assert!(loaded.notes[0].starts_with("pack/newer: skipped: it is made for api 99"));

    // A whole pack for a later bridge: nothing of it is used, and nothing is wrong.
    let later = [
        ("extensions.toml", "api = 99\nuse = [\"x\"]\nlayers = 3"),
        ("x/extension.toml", "api = 99\nprovides = []"),
    ];
    store(&paths, &pack(&later), &setting()).unwrap();
    let loaded = load(&paths, &setting());
    assert!(loaded.wrong.is_empty() && loaded.used.is_empty() && loaded.pack.is_some());
    assert!(loaded.notes[0].contains("made for api 99"));

    // The same key in an extension of this bridge's own api is a fault, not a later bridge.
    let odd = good_with(&[(
        "shared/extension.toml",
        "api = 2\nprovides = [\"tools\"]\nwants = [\"world_fog\"]",
    )]);
    let why = store(&paths, &pack(&odd), &setting()).unwrap_err();
    assert!(why.contains("unknown field `wants`"), "{why}");
}

#[test]
fn the_pack_of_the_repository_is_one_the_bridge_takes() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../pack");
    let (used, later) = check::check_dir(&dir, None).unwrap();
    assert_eq!(used, ["pack/conversations: 1 commands, 1 scripts"]);
    assert!(later.is_empty());
}

#[test]
fn config_check_says_which_pack_is_in_use_and_what_went_wrong() {
    let (_dir, paths) = config_dir(&[]);
    let none = report(&Setting::off(), None, &Status::default());
    assert_eq!(none.len(), 1);
    assert!(none[0].contains("none (turned off"), "{none:?}");
    let unkeyed = report(
        &Setting {
            key: None,
            ..setting()
        },
        None,
        &Status::default(),
    );
    assert!(unkeyed[0].contains("no key for packs"));
    assert!(report(&setting(), None, &Status::default())[0].contains("none yet"));

    let fingerprint = store(&paths, &pack(&GOOD), &setting()).unwrap();
    let kept = in_use(&paths, &setting()).unwrap();
    let status = Status {
        checked: Some(now() - 200),
        problem: Some("shared/tools.toml is not the file that was signed".into()),
        problem_at: Some(now() - 30),
    };
    let lines = report(&setting(), kept.as_ref(), &status);
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(lines[0].contains(&fingerprint) && lines[0].contains("6 files"));
    assert!(lines[0].contains("in use for") && lines[0].contains("3 min ago"));
    assert!(lines[1].contains("not updated (30 s ago)") && lines[1].contains("stays in use"));
    assert_eq!(fact(&paths, &Setting::off()), "off");
    assert!(fact(&paths, &setting()).starts_with(&short(&fingerprint)));
}

#[test]
fn the_configuration_turns_the_pack_off_pins_it_and_says_where_it_is() {
    use crate::config::Config;
    let config = Config::parse("schema_version = 1").unwrap();
    let default = Setting::of(&config.pack);
    assert!(default.enabled && default.pin.is_none());
    assert!(default.url.starts_with("https://") && default.url.ends_with("/bridge-pack/v1/"));
    let text = "schema_version = 1\n[pack]\nsource = \"builtin\"\npin = \"ABCDEF0123\"\n\
                url = \"https://example.invalid/p/\"";
    let set = Setting::of(&Config::parse(text).unwrap().pack);
    assert!(!set.enabled);
    assert_eq!(set.pin.as_deref(), Some("abcdef0123"));
    assert_eq!(set.url, "https://example.invalid/p/");
    for bad in [
        "source = \"anywhere\"",
        "pin = \"xyz\"",
        "pin = \"abc\"",
        "url = \"http://example.invalid/p/\"",
        "url = \"https://example.invalid/p\"",
        "url = \"https://user@example.invalid/p/\"",
        "key = \"00\"",
    ] {
        let text = format!("schema_version = 1\n[pack]\n{bad}");
        assert!(Config::parse(&text).is_err(), "{bad}");
    }
}
