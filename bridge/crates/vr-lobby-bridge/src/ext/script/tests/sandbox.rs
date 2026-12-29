//! What the claim "Rhai scripts are sandboxed" rests on, pinned ([`Confinement`]).
//!
//! When one of these fails, the set-up of the engine or of the crate was changed. Either take
//! the change back, or show that the four properties of [`Confinement`] still hold and update
//! the pin; if they do not hold any more, `Rhai::confinement` has to say
//! [`Confinement::Unsandboxed`], and its scripts then pass the gate of [`crate::ext::trust`].
//! That scripts are bounded and can be stopped is tested beside this, in `tests/mod.rs`.

use std::collections::BTreeSet;

use super::*;

const ENGINE: &str = include_str!("../rhai_lang.rs");
const CARGO: &str = include_str!("../../../../Cargo.toml");

/// The runtimes that say they are sandboxed. One that is added here needs a pin like this file.
const SANDBOXED: [&str; 1] = ["rhai"];

/// The functions a script can call beside the language's own: all it can cause.
const HOST_API: [&str; 14] = [
    "archive",
    "clip",
    "desktop",
    "log",
    "new_conversation",
    "note",
    "note_in",
    "numbered",
    "open",
    "park",
    "rename",
    "text",
    "then_note",
    "unarchive",
];

/// The packages of Rhai the engine is given: numbers, texts, lists, maps, and nothing with a
/// file, a clock or a `sleep` in it (Rhai's core and standard packages have `sleep`).
const PACKAGES: [&str; 9] = [
    "ArithmeticPackage",
    "BasicArrayPackage",
    "BasicFnPackage",
    "BasicIteratorPackage",
    "BasicMapPackage",
    "BasicMathPackage",
    "BasicStringPackage",
    "LogicPackage",
    "MoreStringPackage",
];

/// How the crate is built: without modules (`import`), the clock, closures that capture and
/// custom syntax, and without its default features.
const FEATURES: [&str; 8] = [
    "compact_str",
    "no_closure",
    "no_custom_syntax",
    "no_module",
    "no_time",
    "serde",
    "std",
    "sync",
];

/// The words that stand right before each `marker` in `text`.
fn before<'a>(text: &'a str, marker: &str) -> BTreeSet<&'a str> {
    let word = |at: usize| {
        let head = &text[..at];
        let start = head
            .rfind(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .map_or(0, |i| i + 1);
        &head[start..]
    };
    text.match_indices(marker).map(|(at, _)| word(at)).collect()
}

/// The quoted words that stand right after each `marker` in `text`.
fn quoted_after<'a>(text: &'a str, marker: &str) -> BTreeSet<&'a str> {
    let quoted = |rest: &'a str| rest.split('"').next().unwrap_or_default();
    text.match_indices(marker)
        .map(|(at, _)| quoted(&text[at + marker.len()..]))
        .collect()
}

#[test]
fn every_runtime_says_whether_it_is_sandboxed_and_only_the_pinned_ones_say_yes() {
    let sandboxed: Vec<&str> = languages()
        .into_iter()
        .filter(|l| runtime(l).unwrap().confinement() == Confinement::Sandboxed)
        .collect();
    assert_eq!(sandboxed, SANDBOXED);
}

#[test]
fn the_engine_is_set_up_as_the_sandbox_claim_says() {
    // An empty engine, never Rhai's standard one.
    assert_eq!(ENGINE.matches("Engine::new_raw()").count(), 1);
    assert!(!ENGINE.contains("Engine::new()"));
    assert_eq!(
        before(ENGINE, "::new().register_into_engine("),
        BTreeSet::from(PACKAGES)
    );
    // All a script can call that the language does not have itself.
    assert_eq!(
        quoted_after(ENGINE, "register_fn(\""),
        BTreeSet::from(HOST_API)
    );
    assert_eq!(
        ENGINE.matches("register_fn(").count(),
        ENGINE.matches("engine.register_fn(\"").count(),
        "every function a script can call is registered by a name written out"
    );
    // No other way to give a script something to call or to load.
    for way in [
        "register_global_module",
        "register_static_module",
        "register_raw_fn",
        "register_type",
        "register_get",
        "register_indexer",
        "set_module_resolver",
        "on_var",
        "on_print",
        "on_debug",
        "on_def_var",
        "register_custom",
        "StandardPackage",
        "CorePackage",
        "LanguageCorePackage",
        "std::fs",
        "std::net",
        "std::process",
        "std::env",
    ] {
        assert!(!ENGINE.contains(way), "{way}");
    }
    // `eval` is off, every limit is set, and each step asks whether to go on.
    for needed in [
        "disable_symbol(\"eval\")",
        "set_max_operations(limits::OPERATIONS)",
        "set_max_call_levels(limits::CALL_LEVELS)",
        "set_max_expr_depths(limits::EXPR_DEPTH, limits::FN_EXPR_DEPTH)",
        "set_max_string_size(limits::STRING)",
        "set_max_array_size(limits::ARRAY)",
        "set_max_map_size(limits::MAP)",
        "set_max_variables(limits::VARIABLES)",
        "set_max_functions(limits::FUNCTIONS)",
        "set_strict_variables(true)",
        "on_progress(",
        "eval_ast(false)",
        "&mut Scope::new()",
    ] {
        assert_eq!(ENGINE.matches(needed).count(), 1, "{needed}");
    }
}

#[test]
fn the_crate_is_built_without_what_reaches_outside() {
    let line = CARGO
        .lines()
        .find(|line| line.starts_with("rhai = "))
        .expect("rhai is a dependency");
    assert!(line.contains("default-features = false"), "{line}");
    let features = line.split("features = [").nth(1).unwrap_or_default();
    let features: BTreeSet<&str> = features
        .split(']')
        .next()
        .unwrap_or_default()
        .split(',')
        .map(|f| f.trim().trim_matches('"'))
        .collect();
    assert_eq!(features, BTreeSet::from(FEATURES));
}

/// The limits themselves: a script is bounded by numbers, not by good will. Raising one does
/// not compile until it is raised here too.
const _: () = {
    assert!(CALL_LIMIT.as_millis() <= 100 && WAIT_LIMIT.as_millis() <= 400);
    assert!(limits::OPERATIONS <= 20_000_000 && limits::CALL_LEVELS <= 24);
    assert!(limits::EXPR_DEPTH <= 64 && limits::FN_EXPR_DEPTH <= 32);
    assert!(limits::STRING <= 32 * 1024 && limits::ARRAY <= 1024 && limits::MAP <= 256);
    assert!(limits::VARIABLES <= 128 && limits::FUNCTIONS <= 64);
    assert!(MAX_ASKED <= 16 && MAX_SOURCE_BYTES <= 64 * 1024 && QUEUE <= 16);
};

/// None of what a script can ask for touches the approvals of [`crate::ext::trust`], the
/// configuration or any file outside the conversations. Written out, so that a new thing to ask
/// for does not compile until it is looked at here.
#[test]
fn nothing_a_script_can_ask_for_reaches_the_approvals() {
    let conversations_only = |asked: &Asked| match asked {
        Asked::New
        | Asked::Open(_)
        | Asked::Then { .. }
        | Asked::Park(_)
        | Asked::Archive(_)
        | Asked::Unarchive(_)
        | Asked::Rename { .. }
        | Asked::Desktop(_)
        | Asked::Note { .. }
        | Asked::Numbered(_)
        | Asked::Log(_) => true,
    };
    assert!(conversations_only(&Asked::New));
    for name in HOST_API {
        assert!(!name.contains("approv") && !name.contains("file"), "{name}");
    }
}

#[tokio::test]
async fn a_script_has_no_function_that_approves_or_writes() {
    for body in [
        "approve(\"0123456789abcdef\")",
        "approve_script(\"0123456789abcdef\")",
        "write_file(\"approved-scripts.toml\", \"x\")",
        "write(\"approved-scripts.toml\", \"x\")",
        "rename(\"approved-scripts.toml\")",
        "import_module(\"fs\")",
    ] {
        let scripts = scripts(&format!("fn t_x(ctx) {{ {body} }}"), &["t.x"]);
        let failed = call(&scripts, "t.x", json!({})).await;
        assert!(
            matches!(failed, Err(Failure::Error(_))),
            "{body}: {failed:?}"
        );
    }
}
