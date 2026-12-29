//! The gate of [`crate::ext::trust`], shown with a runtime that has no sandbox and with files
//! from elsewhere. Neither exists outside these tests: the bridge has only Rhai, and reads only
//! this computer's configuration directory.

use std::cell::Cell;
use std::sync::Arc;

use serde_json::{Value, json};

use super::{config_dir, write};
use crate::ext::approve::{approve, revoke};
use crate::ext::script::{
    self, Confinement, Failure, Program, Returned, Runtime, Runtimes, Within,
};
use crate::ext::trust::{APPROVALS_FILE, Held, Origin, Why, clear, hash_of};
use crate::ext::{Loaded, load, load_as};
use crate::paths::Paths;

thread_local! {
    /// How many scripts the runtime without a sandbox was given on this thread.
    static READ: Cell<usize> = const { Cell::new(0) };
}

/// A runtime that says it has no sandbox. A script in it answers with its own text.
struct Plain;
static PLAIN: Plain = Plain;

struct PlainScript(String);

impl Program for PlainScript {
    fn has(&self, _: &str) -> bool {
        true
    }

    fn call(&self, _: &str, _: &Value, _: Within) -> Result<Returned, Failure> {
        Ok(Returned {
            asked: Vec::new(),
            said: Some(self.0.clone()),
        })
    }
}

impl Runtime for Plain {
    fn language(&self) -> &'static str {
        "plain"
    }

    fn confinement(&self) -> Confinement {
        Confinement::Unsandboxed
    }

    fn load(&self, source: &str) -> Result<Box<dyn Program>, String> {
        READ.set(READ.get() + 1);
        Ok(Box::new(PlainScript(source.trim().to_owned())))
    }
}

/// The bridge's own runtimes, and the one without a sandbox.
pub(crate) fn with_plain(language: &str) -> Option<&'static dyn Runtime> {
    if language == "plain" {
        return Some(&PLAIN);
    }
    script::runtime(language)
}

const RUNTIMES: Runtimes = &with_plain;
pub(super) const ACT: &str = "extensions/shared/act.plain";

pub(super) fn elsewhere() -> Origin {
    Origin::Elsewhere("a pack of the tests".into())
}

/// An extension `shared` with one script, in the language without a sandbox.
pub(super) fn shared(text: &str) -> (tempfile::TempDir, Paths) {
    config_dir(&[
        ("extensions/extensions.toml", "use = [\"shared\"]"),
        (
            "extensions/shared/extension.toml",
            "api = 2\nprovides = [\"scripts\"]\n\
             [[script]]\nfile = \"act.plain\"\nlanguage = \"plain\"\nactions = [\"shared.act\"]\n",
        ),
        (ACT, text),
    ])
}

async fn act(loaded: &Loaded) -> Result<Returned, Failure> {
    let scripts = &loaded.scripts;
    scripts
        .call("shared.act", json!({}), None, Arc::default())
        .await
}

#[test]
fn the_gate_case_by_case() {
    let here = Origin::ThisPc;
    let there = elsewhere();
    for approved in [false, true] {
        for origin in [&here, &there] {
            let cleared = clear(Confinement::Sandboxed, origin, approved);
            assert_eq!(cleared.map(|c| c.why()), Ok(Why::Sandboxed));
        }
        let own = clear(Confinement::Unsandboxed, &here, approved);
        assert_eq!(own.map(|c| c.why()), Ok(Why::OwnUnsandboxed));
    }
    assert_eq!(clear(Confinement::Unsandboxed, &there, false), Err(Held));
    let approved = clear(Confinement::Unsandboxed, &there, true);
    assert_eq!(approved.map(|c| c.why()), Ok(Why::Approved));
}

#[test]
fn the_bridge_itself_reads_this_pc_only_and_holds_nothing_back() {
    // What the bridge does today: its own runtimes, the files of this computer.
    let (_dir, paths) = config_dir(&[
        ("extensions/extensions.toml", "use = [\"mine\"]"),
        (
            "extensions/mine/extension.toml",
            "api = 2\nprovides = [\"scripts\"]\n\
             [[script]]\nfile = \"tidy.rhai\"\nactions = [\"tidy.up\"]\n",
        ),
        ("extensions/mine/tidy.rhai", "fn tidy_up(ctx) { \"tidy\" }"),
    ]);
    let loaded = load(&paths, &crate::ext::pack::Setting::off());
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert!(loaded.scripts.takes("tidy.up"));
    assert!(loaded.blocked.is_empty() && loaded.unsandboxed.is_empty());
    // The language of the tests is not one of the bridge's.
    assert!(script::runtime("plain").is_none());
}

#[tokio::test]
async fn unsandboxed_from_elsewhere_is_blocked_until_the_owner_approves_exactly_it() {
    let (_dir, paths) = shared("first text");
    let loaded = load_as(
        &paths,
        &crate::ext::pack::Setting::off(),
        &elsewhere(),
        RUNTIMES,
    );
    // Blocked: not in use, never given to its runtime, and the owner is asked.
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert!(!loaded.scripts.takes("shared.act"));
    assert_eq!(act(&loaded).await, Err(Failure::Missing));
    assert_eq!(READ.get(), 0);
    assert_eq!(loaded.used, ["extensions/shared: 0 scripts"]);
    let [blocked] = &loaded.blocked[..] else {
        panic!("{:?}", loaded.blocked)
    };
    assert_eq!(blocked.name, ACT);
    assert_eq!(blocked.extension, "shared");
    assert_eq!(blocked.origin, elsewhere());
    assert_eq!(blocked.language, "plain");
    assert_eq!(blocked.hash, hash_of("first text"));
    let asked = blocked.to_string();
    for part in [
        ACT,
        "shared",
        "elsewhere (a pack of the tests)",
        "NOT sandboxed",
        "read and change your files",
        &blocked.hash,
    ] {
        assert!(asked.contains(part), "{part}: {asked}");
    }
    assert!(blocked.line().contains("waits for your approval"));

    // A no changes nothing, and neither does a hash that is not waiting.
    assert!(approve(&paths, &loaded.blocked, &blocked.hash, |_| false).is_err());
    assert!(approve(&paths, &loaded.blocked, &hash_of("other"), |_| true).is_err());
    assert!(approve(&paths, &loaded.blocked, "", |_| true).is_err());
    assert!(!paths.approved_scripts().exists());
    assert!(
        !load_as(
            &paths,
            &crate::ext::pack::Setting::off(),
            &elsewhere(),
            RUNTIMES
        )
        .scripts
        .takes("shared.act")
    );

    // Approved: it runs, and is still named as running without a sandbox.
    let approved = approve(&paths, &loaded.blocked, &blocked.hash[..12], |asked| {
        asked.hash == blocked.hash
    });
    assert_eq!(approved.unwrap().name, ACT);
    let loaded = load_as(
        &paths,
        &crate::ext::pack::Setting::off(),
        &elsewhere(),
        RUNTIMES,
    );
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert!(loaded.blocked.is_empty());
    assert_eq!(
        act(&loaded).await.unwrap().said.as_deref(),
        Some("first text")
    );
    assert_eq!(
        loaded.unsandboxed,
        [format!(
            "{ACT}: runs NOT sandboxed: it came from elsewhere and you approved it"
        )]
    );

    // A changed script is another script: blocked again, under its new hash.
    write(&paths.dir, ACT, "second text");
    let loaded = load_as(
        &paths,
        &crate::ext::pack::Setting::off(),
        &elsewhere(),
        RUNTIMES,
    );
    assert!(!loaded.scripts.takes("shared.act"));
    assert_eq!(loaded.blocked[0].hash, hash_of("second text"));

    // Back to the approved text, it runs; with the approval taken back, it does not.
    write(&paths.dir, ACT, "first text");
    assert!(
        load_as(
            &paths,
            &crate::ext::pack::Setting::off(),
            &elsewhere(),
            RUNTIMES
        )
        .scripts
        .takes("shared.act")
    );
    assert_eq!(revoke(&paths, &hash_of("first text")).unwrap(), 1);
    assert!(!paths.approved_scripts().exists());
    assert!(
        !load_as(
            &paths,
            &crate::ext::pack::Setting::off(),
            &elsewhere(),
            RUNTIMES
        )
        .scripts
        .takes("shared.act")
    );
}

#[test]
fn an_approval_is_of_one_text_in_one_runtime() {
    let (_dir, paths) = shared("first text");
    let hash = hash_of("first text");
    let approval =
        |runtime: &str| format!("[[approved]]\nhash = \"{hash}\"\nruntime = \"{runtime}\"\n");
    write(&paths.dir, APPROVALS_FILE, &approval("rhai"));
    assert_eq!(
        load_as(
            &paths,
            &crate::ext::pack::Setting::off(),
            &elsewhere(),
            RUNTIMES
        )
        .blocked
        .len(),
        1
    );
    write(&paths.dir, APPROVALS_FILE, &approval("plain"));
    assert!(
        load_as(
            &paths,
            &crate::ext::pack::Setting::off(),
            &elsewhere(),
            RUNTIMES
        )
        .blocked
        .is_empty()
    );
    // A file that cannot be read approves nothing, and is named.
    write(
        &paths.dir,
        APPROVALS_FILE,
        &format!("{}everything = true\n", approval("plain")),
    );
    let loaded = load_as(
        &paths,
        &crate::ext::pack::Setting::off(),
        &elsewhere(),
        RUNTIMES,
    );
    assert_eq!(loaded.blocked.len(), 1);
    assert!(
        loaded.wrong[0].starts_with(APPROVALS_FILE),
        "{:?}",
        loaded.wrong
    );
}

#[tokio::test]
async fn sandboxed_from_elsewhere_runs_without_a_question() {
    let (_dir, paths) = config_dir(&[
        ("extensions/extensions.toml", "use = [\"shared\"]"),
        (
            "extensions/shared/extension.toml",
            "api = 2\nprovides = [\"scripts\"]\n\
             [[script]]\nfile = \"act.rhai\"\nactions = [\"shared.act\"]\n",
        ),
        (
            "extensions/shared/act.rhai",
            "fn shared_act(ctx) { \"in the sandbox\" }",
        ),
    ]);
    let loaded = load_as(
        &paths,
        &crate::ext::pack::Setting::off(),
        &elsewhere(),
        RUNTIMES,
    );
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert!(loaded.blocked.is_empty() && loaded.unsandboxed.is_empty());
    assert_eq!(
        act(&loaded).await.unwrap().said.as_deref(),
        Some("in the sandbox")
    );
    assert!(!paths.approved_scripts().exists());
}

#[tokio::test]
async fn unsandboxed_from_this_pc_runs_and_is_reported() {
    let (_dir, paths) = shared("the owner's own");
    let loaded = load_as(
        &paths,
        &crate::ext::pack::Setting::off(),
        &Origin::ThisPc,
        RUNTIMES,
    );
    assert_eq!(loaded.wrong, Vec::<String>::new());
    assert!(loaded.blocked.is_empty());
    assert_eq!(
        act(&loaded).await.unwrap().said.as_deref(),
        Some("the owner's own")
    );
    assert_eq!(
        loaded.unsandboxed,
        [format!("{ACT}: runs NOT sandboxed: it is from this PC")]
    );
    assert!(!paths.approved_scripts().exists());
}

#[test]
fn what_arrives_with_an_extension_cannot_approve_or_place_itself() {
    let (_dir, paths) = shared("first text");
    let hash = hash_of("first text");
    let approval = format!("[[approved]]\nhash = \"{hash}\"\nruntime = \"plain\"\n");
    // The approvals are one file of the configuration directory, outside `extensions/`. One
    // that comes in an extension's folder, or beside the manifest, is not looked at.
    assert_eq!(paths.approved_scripts(), paths.dir.join(APPROVALS_FILE));
    assert!(!paths.approved_scripts().starts_with(paths.extensions()));
    write(
        &paths.dir,
        &format!("extensions/shared/{APPROVALS_FILE}"),
        &approval,
    );
    write(
        &paths.dir,
        &format!("extensions/{APPROVALS_FILE}"),
        &approval,
    );
    assert_eq!(
        load_as(
            &paths,
            &crate::ext::pack::Setting::off(),
            &elsewhere(),
            RUNTIMES
        )
        .blocked
        .len(),
        1
    );

    // Nor can its files say where they are from, that they are sandboxed, or that they are
    // approved: a key like that leaves the extension out whole.
    let entry =
        "[[script]]\nfile = \"act.plain\"\nlanguage = \"plain\"\nactions = [\"shared.act\"]\n";
    for claim in [
        format!("api = 2\norigin = \"this-pc\"\nprovides = [\"scripts\"]\n{entry}"),
        format!("api = 2\nprovides = [\"scripts\"]\n{entry}sandboxed = true\n"),
        format!("api = 2\nprovides = [\"scripts\"]\n{entry}approved = true\n"),
        format!("api = 2\nprovides = [\"scripts\"]\n{entry}origin = \"this-pc\"\n"),
    ] {
        write(&paths.dir, "extensions/shared/extension.toml", &claim);
        let loaded = load_as(
            &paths,
            &crate::ext::pack::Setting::off(),
            &elsewhere(),
            RUNTIMES,
        );
        assert!(!loaded.scripts.takes("shared.act"), "{claim}");
        assert!(
            loaded.wrong[0].contains("unknown field"),
            "{:?}",
            loaded.wrong
        );
    }
    // A script's file is a plain name beside its extension.toml: it cannot name the approvals.
    let outside = format!(
        "api = 2\nprovides = [\"scripts\"]\n\
         [[script]]\nfile = \"../../{APPROVALS_FILE}\"\nlanguage = \"plain\"\nactions = [\"shared.act\"]\n"
    );
    write(&paths.dir, "extensions/shared/extension.toml", &outside);
    let loaded = load_as(
        &paths,
        &crate::ext::pack::Setting::off(),
        &elsewhere(),
        RUNTIMES,
    );
    assert!(
        loaded.wrong[0].contains("named by its name alone"),
        "{:?}",
        loaded.wrong
    );
    assert_eq!(READ.get(), 0);
}
