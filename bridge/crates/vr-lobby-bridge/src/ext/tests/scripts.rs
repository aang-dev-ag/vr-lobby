use std::time::{Duration, Instant};

use serde_json::json;

use super::{config_dir, quickest_load};
use crate::ext::script::{Failure, Why};
use crate::ext::{Extensions, load};

const MANIFEST: (&str, &str) = ("extensions/extensions.toml", "use = [\"mine\"]");
const FINE: &str = "fn tidy_up(ctx) { \"tidy\" }\nfn tidy_spin(ctx) { loop { } }\n";

/// What `config check` says is wrong with an extension whose `extension.toml` is this.
fn wrong(extension: &str, files: &[(&str, &str)]) -> String {
    let mut all = vec![MANIFEST, ("extensions/mine/extension.toml", extension)];
    all.extend_from_slice(files);
    let (_dir, paths) = config_dir(&all);
    load(&paths, &crate::ext::pack::Setting::off())
        .wrong
        .join("\n")
}

#[test]
fn a_script_says_its_language_and_the_actions_it_takes() {
    let (_dir, paths) = config_dir(&[
        MANIFEST,
        (
            "extensions/mine/extension.toml",
            "api = 2\nprovides = [\"commands\", \"scripts\"]\n\
             [[script]]\nfile = \"tidy.rhai\"\nlanguage = \"rhai\"\nactions = [\"tidy.up\"]\n\
             [[script]]\nfile = \"other.txt\"\nlanguage = \"rhai\"\nactions = [\"tidy.spin\"]\n",
        ),
        ("extensions/mine/tidy.rhai", FINE),
        ("extensions/mine/other.txt", FINE),
        (
            "extensions/mine/commands.toml",
            "[[command]]\naction = \"tidy.up\"\nsay = [\"tidy up\"]\n",
        ),
    ]);
    let loaded = load(&paths, &crate::ext::pack::Setting::off());
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert_eq!(loaded.used, ["extensions/mine: 1 commands, 2 scripts"]);
    assert!(loaded.scripts.takes("tidy.up") && loaded.scripts.takes("tidy.spin"));
    assert_eq!(
        loaded.scripts.script_for("tidy.up").unwrap().name,
        "extensions/mine/tidy.rhai"
    );
    let heard = loaded.commands.read("Tidy up!").unwrap();
    assert_eq!(heard.action, "tidy.up");
}

#[test]
fn a_script_that_cannot_be_used_is_left_out_with_the_reason() {
    let script = |entry: &str| {
        format!("api = 2\nprovides = [\"scripts\"]\n[[script]]\n{entry}\nactions = [\"tidy.up\"]")
    };
    let rhai = ("extensions/mine/tidy.rhai", FINE);
    // A language this bridge was not built with: said plainly, and nothing of it runs.
    let lua = wrong(
        &script("file = \"tidy.lua\"\nlanguage = \"lua\""),
        &[("extensions/mine/tidy.lua", "function tidy_up(ctx) end")],
    );
    assert_eq!(
        lua,
        "extensions/mine/tidy.lua: skipped: this bridge has no language \"lua\" (it has: rhai); \
         a later bridge may"
    );
    for (extension, files, why) in [
        (script("file = \"tidy.txt\""), vec![], "say which language"),
        (
            script("file = \"../tidy.rhai\""),
            vec![rhai],
            "beside extension.toml",
        ),
        (script("file = \"gone.rhai\""), vec![], "is not"),
        (
            script("file = \"tidy.rhai\""),
            vec![("extensions/mine/tidy.rhai", "fn tidy_up(ctx) { ")],
            "tidy.rhai: skipped:",
        ),
        (
            script("file = \"tidy.rhai\""),
            vec![("extensions/mine/tidy.rhai", "fn tidy_up() { }")],
            "no function tidy_up(ctx)",
        ),
        (
            script("file = \"tidy.rhai\"").replace("tidy.up", "auto_approve.off"),
            vec![rhai],
            "\"auto_approve.off\" is not for a script",
        ),
        (
            script("file = \"tidy.rhai\"").replace("tidy.up", "Tidy"),
            vec![rhai],
            "is no name for an action",
        ),
        // An older bridge reads `api = 2` as "update the bridge"; with 1 it would only see a
        // key it does not know.
        (
            script("file = \"tidy.rhai\"").replace("api = 2", "api = 1"),
            vec![rhai],
            "scripts need api = 2",
        ),
        (
            "api = 2\nprovides = [\"scripts\"]".to_owned(),
            vec![rhai],
            "go together",
        ),
        (
            script("file = \"tidy.rhai\"").replace("api = 2", "api = 3"),
            vec![rhai],
            "update the bridge",
        ),
        (
            script("file = \"tidy.rhai\"\nruns = \"node\""),
            vec![rhai],
            "unknown field",
        ),
    ] {
        let said = wrong(&extension, &files);
        assert!(said.contains(why), "{extension}\n-> {said}");
    }
    // A command for an action that no script takes after all is left out as well.
    let orphan = wrong(
        "api = 2\nprovides = [\"commands\"]",
        &[(
            "extensions/mine/commands.toml",
            "[[command]]\naction = \"tidy.up\"\nsay = [\"tidy up\"]\n",
        )],
    );
    assert!(orphan.contains("tidy.up"), "{orphan}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reading_the_files_anew_stops_a_script_that_runs() {
    let (_dir, paths) = config_dir(&[
        MANIFEST,
        (
            "extensions/mine/extension.toml",
            "api = 2\nprovides = [\"scripts\"]\n[[script]]\nfile = \"tidy.rhai\"\n\
             actions = [\"tidy.up\", \"tidy.spin\"]\n",
        ),
        ("extensions/mine/tidy.rhai", FINE),
    ]);
    let extensions = std::sync::Arc::new(Extensions::default());
    extensions.keep_in(paths);
    let old = extensions.current();
    let running = tokio::spawn(async move {
        let strings = old.strings.clone();
        old.scripts
            .call("tidy.spin", json!({}), None, strings)
            .await
    });
    // It is in its loop when the files are read anew, not still on its way there.
    let scripts = &extensions.current().scripts;
    let began = Instant::now();
    while !scripts.running() {
        assert!(
            began.elapsed() < Duration::from_secs(10),
            "it did not start"
        );
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    let new = extensions.reload();
    assert_eq!(running.await.unwrap(), Err(Failure::Stopped(Why::Reload)));
    // The set that took its place works.
    let tidy = new
        .scripts
        .call("tidy.up", json!({}), None, new.strings.clone())
        .await;
    assert_eq!(tidy.unwrap().said.as_deref(), Some("tidy"));
    extensions.shut();
    let after = new
        .scripts
        .call("tidy.up", json!({}), None, new.strings.clone())
        .await;
    assert_eq!(after, Err(Failure::Stopped(Why::Shutdown)));
}

#[test]
fn loading_forty_scripts_is_quick() {
    let example = include_str!("../../../../../../docs/extensions/conversations/builtin.rhai");
    let mut files: Vec<(String, String)> = Vec::new();
    let mut names = Vec::new();
    for e in 0..10 {
        let mut extension = String::from("api = 2\nprovides = [\"scripts\"]\n");
        for s in 0..4 {
            extension.push_str(&format!(
                "[[script]]\nfile = \"s{s}.rhai\"\nactions = [\"e{e}.s{s}\"]\n"
            ));
            let source = format!("{example}\nfn e{e}_s{s}(ctx) {{ conversation_list(ctx) }}\n");
            files.push((format!("extensions/e{e}/s{s}.rhai"), source));
        }
        files.push((format!("extensions/e{e}/extension.toml"), extension));
        names.push(format!("\"e{e}\""));
    }
    let manifest = format!("use = [{}]", names.join(", "));
    files.push(("extensions/extensions.toml".into(), manifest));
    let files: Vec<(&str, &str)> = files.iter().map(|(n, t)| (&**n, &**t)).collect();
    let (_dir, paths) = config_dir(&files);
    drop(load(&paths, &crate::ext::pack::Setting::off()));
    let (loaded, took) = quickest_load(&paths);
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert!(loaded.scripts.takes("e9.s3"));
    eprintln!("loading 10 extensions with 40 scripts took {took:?}");
    // Ten times the slowest single load seen on CI (300 ms) and fifty times what it takes
    // here: reading the scripts twice would pass, something that takes a second would not.
    assert!(took < Duration::from_secs(3), "{took:?}");
}
