//! Rhai, the language scripts are written in for now, set up so that a script can do nothing but
//! compute and ask ([`super::Asked`]).
//!
//! The engine starts empty (`Engine::new_raw`) and is given the packages for numbers, texts,
//! lists and maps only. The crate is built without modules, so there is no `import`, without the
//! clock, and without closures that capture, which need locks; `eval` is switched off. Every limit Rhai has is set ([`limits`]), and on every step
//! it asks the call's [`Ctl`] whether to go on.

use std::cell::RefCell;
use std::sync::{Arc, OnceLock};

use rhai::packages::{
    ArithmeticPackage, BasicArrayPackage, BasicFnPackage, BasicIteratorPackage, BasicMapPackage,
    BasicMathPackage, BasicStringPackage, LogicPackage, MoreStringPackage, Package,
};
use rhai::{AST, CallFnOptions, Dynamic, Engine, EvalAltResult, Scope};
use serde_json::Value;

use super::{
    Asked, Confinement, Ctl, Failure, MAX_ASKED, MAX_SOURCE_BYTES, MAX_TEXT, Program, Returned,
    Runtime, Why, Within,
};
use crate::text::clip;

pub const LANGUAGE: &str = "rhai";

/// What a script is held to, beside the time ([`super::CALL_LIMIT`]).
pub mod limits {
    /// Steps of one call. The clock usually ends a call first; this ends one that the clock
    /// somehow does not.
    pub const OPERATIONS: u64 = 20_000_000;
    /// Calls of functions inside each other.
    pub const CALL_LEVELS: usize = 24;
    /// How deep an expression nests, outside functions and inside.
    pub const EXPR_DEPTH: usize = 64;
    pub const FN_EXPR_DEPTH: usize = 32;
    /// Bytes of a text.
    pub const STRING: usize = 32 * 1024;
    /// Items of a list, those of the lists inside it included.
    pub const ARRAY: usize = 1024;
    pub const MAP: usize = 256;
    pub const VARIABLES: usize = 128;
    pub const FUNCTIONS: usize = 64;
}

const READER_STACK_BYTES: usize = 8 * 1024 * 1024;

type Fails = Box<EvalAltResult>;

/// The call that runs on this thread.
struct Now {
    ctl: Arc<Ctl>,
    strings: Arc<super::Strings>,
    asked: Vec<Asked>,
}

thread_local! {
    static NOW: RefCell<Option<Now>> = const { RefCell::new(None) };
}

fn fails(why: &str) -> Fails {
    Box::new(EvalAltResult::ErrorRuntime(
        why.into(),
        rhai::Position::NONE,
    ))
}

/// Notes what the script asks for. Nothing happens yet.
fn ask(asked: Asked) -> Result<(), Fails> {
    NOW.with_borrow_mut(|now| {
        let now = now.as_mut().ok_or_else(|| fails("no call is running"))?;
        if now.asked.len() >= MAX_ASKED {
            return Err(fails("a call asks for at most 16 things"));
        }
        now.asked.push(asked);
        Ok(())
    })
}

/// A text of the script's, cut to what the bridge takes.
fn text(of: &str) -> String {
    clip(of, MAX_TEXT)
}

/// What the lobby says under `name`, with the script's values filled in.
fn lobby_text(name: &str, vars: &rhai::Map) -> Result<String, Fails> {
    NOW.with_borrow(|now| {
        let now = now.as_ref().ok_or_else(|| fails("no call is running"))?;
        if now.strings.raw(name).is_none() {
            return Err(fails(&format!("the lobby has no text \"{}\"", text(name))));
        }
        let vars: Vec<(String, String)> = vars
            .iter()
            .map(|(key, value)| (key.to_string(), text(&value.to_string())))
            .collect();
        let vars: Vec<(&str, &str)> = vars.iter().map(|(k, v)| (&**k, &**v)).collect();
        Ok(now.strings.get(name, &vars))
    })
}

/// What a script can call beside the language's own functions. Each only notes a wish or reads
/// a text: none waits for anything.
fn host_api(engine: &mut Engine) {
    engine.register_fn("new_conversation", || ask(Asked::New));
    engine.register_fn("open", |which: &str| ask(Asked::Open(text(which))));
    engine.register_fn("then_note", |ready: &str, failed: &str| {
        ask(Asked::Then {
            ready: text(ready),
            failed: text(failed),
        })
    });
    engine.register_fn("park", |which: &str| ask(Asked::Park(text(which))));
    engine.register_fn("archive", |which: &str| ask(Asked::Archive(text(which))));
    engine.register_fn("unarchive", |which: &str| {
        ask(Asked::Unarchive(text(which)))
    });
    engine.register_fn("rename", |which: &str, title: &str| {
        ask(Asked::Rename {
            which: text(which),
            title: text(title),
        })
    });
    engine.register_fn("desktop", |which: &str| ask(Asked::Desktop(text(which))));
    engine.register_fn("note", |said: &str| {
        ask(Asked::Note {
            text: text(said),
            convo: None,
        })
    });
    engine.register_fn("note_in", |which: &str, said: &str| {
        ask(Asked::Note {
            text: text(said),
            convo: Some(text(which)),
        })
    });
    engine.register_fn("numbered", |ids: rhai::Array| {
        let ids = ids.iter().map(|id| text(&id.to_string())).collect();
        ask(Asked::Numbered(ids))
    });
    engine.register_fn("log", |line: &str| ask(Asked::Log(text(line))));
    // A text cut to so many characters, as the lobby cuts a title.
    engine.register_fn("clip", |of: &str, max: i64| {
        clip(of, usize::try_from(max).unwrap_or(0).min(MAX_TEXT))
    });
    engine.register_fn("text", |name: &str| lobby_text(name, &rhai::Map::new()));
    engine.register_fn("text", |name: &str, vars: rhai::Map| {
        lobby_text(name, &vars)
    });
}

fn engine() -> Engine {
    let mut engine = Engine::new_raw();
    // Rhai's own core package is left out: it has `sleep`, which would hold the thread where no
    // switch reaches it, and `exit`.
    ArithmeticPackage::new().register_into_engine(&mut engine);
    BasicStringPackage::new().register_into_engine(&mut engine);
    BasicIteratorPackage::new().register_into_engine(&mut engine);
    BasicFnPackage::new().register_into_engine(&mut engine);
    LogicPackage::new().register_into_engine(&mut engine);
    BasicMathPackage::new().register_into_engine(&mut engine);
    BasicArrayPackage::new().register_into_engine(&mut engine);
    BasicMapPackage::new().register_into_engine(&mut engine);
    MoreStringPackage::new().register_into_engine(&mut engine);
    engine.disable_symbol("eval");
    engine.set_max_operations(limits::OPERATIONS);
    engine.set_max_call_levels(limits::CALL_LEVELS);
    engine.set_max_expr_depths(limits::EXPR_DEPTH, limits::FN_EXPR_DEPTH);
    engine.set_max_string_size(limits::STRING);
    engine.set_max_array_size(limits::ARRAY);
    engine.set_max_map_size(limits::MAP);
    engine.set_max_variables(limits::VARIABLES);
    engine.set_max_functions(limits::FUNCTIONS);
    // A name that is not there is found when the file is read, not when it is first reached.
    engine.set_strict_variables(true);
    engine.on_progress(|steps| {
        NOW.with_borrow(|now| {
            let ctl = &now.as_ref()?.ctl;
            // The clock is read on one step in sixteen.
            let why = if steps % 16 == 0 {
                ctl.stopped()
            } else {
                ctl.told()
            };
            why.map(|why| Dynamic::from_int(why as i64))
        })
    });
    host_api(&mut engine);
    engine
}

pub struct Rhai {
    engine: Arc<Engine>,
}

pub fn runtime() -> &'static Rhai {
    static RUNTIME: OnceLock<Rhai> = OnceLock::new();
    RUNTIME.get_or_init(|| Rhai {
        engine: Arc::new(engine()),
    })
}

impl Runtime for Rhai {
    fn language(&self) -> &'static str {
        LANGUAGE
    }

    /// Sandboxed, as [`engine`] sets it up: an empty engine with the packages for numbers,
    /// texts, lists and maps, no modules, no clock, no `eval`, every limit set and the switch
    /// asked on every step. Whoever changes that set-up changes this answer too;
    /// `script/tests/sandbox.rs` fails until both agree.
    fn confinement(&self) -> Confinement {
        Confinement::Sandboxed
    }

    fn load(&self, source: &str) -> Result<Box<dyn Program>, String> {
        if source.len() > MAX_SOURCE_BYTES {
            return Err(format!("is larger than {MAX_SOURCE_BYTES} bytes"));
        }
        // Reading it goes as deep as its expressions nest, and whoever asks may be on a small
        // stack: it is read on one that is large enough for the deepest that is allowed.
        let read = std::thread::scope(|scope| {
            std::thread::Builder::new()
                .name("script-reader".into())
                .stack_size(READER_STACK_BYTES)
                .spawn_scoped(scope, || self.engine.compile(source))
                .map(|reader| reader.join())
        });
        let ast = match read {
            Ok(Ok(ast)) => ast.map_err(|e| e.to_string())?,
            Ok(Err(_)) => return Err("reading it broke down".into()),
            Err(e) => return Err(format!("no thread to read it on: {e}")),
        };
        Ok(Box::new(Script {
            engine: self.engine.clone(),
            ast,
        }))
    }
}

struct Script {
    engine: Arc<Engine>,
    ast: AST,
}

/// The error itself, out of the calls it happened in.
fn innermost(mut error: &EvalAltResult) -> &EvalAltResult {
    while let EvalAltResult::ErrorInFunctionCall(_, _, inner, _) = error {
        error = inner;
    }
    error
}

fn failure(error: &EvalAltResult, ctl: &Ctl) -> Failure {
    match innermost(error) {
        EvalAltResult::ErrorTerminated(..) => {
            Failure::Stopped(ctl.stopped().unwrap_or(Why::Timeout))
        }
        EvalAltResult::ErrorTooManyOperations(..) => Failure::Limit("too many steps".into()),
        EvalAltResult::ErrorStackOverflow(..) => Failure::Limit("calls too deep".into()),
        EvalAltResult::ErrorDataTooLarge(what, ..) => Failure::Limit(format!("{what} too large")),
        _ => Failure::Error(clip(&error.to_string(), MAX_TEXT)),
    }
}

impl Program for Script {
    fn has(&self, handler: &str) -> bool {
        self.ast
            .iter_functions()
            .any(|f| f.name == handler && f.params.len() == 1)
    }

    fn call(&self, handler: &str, input: &Value, within: Within) -> Result<Returned, Failure> {
        let input = rhai::serde::to_dynamic(input).map_err(|e| Failure::Error(e.to_string()))?;
        let ctl = within.ctl.clone();
        NOW.set(Some(Now {
            ctl: within.ctl,
            strings: within.strings,
            asked: Vec::new(),
        }));
        // Only the handler runs: what stands outside the functions of a file never does. The
        // scope is new each time, so nothing is kept from one call to the next.
        let options = CallFnOptions::new().eval_ast(false);
        let result = self.engine.call_fn_with_options::<Dynamic>(
            options,
            &mut Scope::new(),
            &self.ast,
            handler,
            (input,),
        );
        let now = NOW.take();
        let said = result.map_err(|error| failure(&error, &ctl))?;
        Ok(Returned {
            asked: now.map(|now| now.asked).unwrap_or_default(),
            said: said.into_string().ok().map(|said| text(&said)),
        })
    }
}
