//! Embedded QuickJS worker-thread sandbox implementing the exact `workerShim.js` contract.
//!
//! Security & resource model:
//! - Runs on a dedicated OS thread per script (single-threaded QuickJS `Runtime` + `Context`).
//! - Zero filesystem, network, process, environment, or ES module loader bindings.
//! - Deletes `print`, `os`, `std`, `load`, `scriptArgs`, `eval`, and browser I/O globals
//!   (`fetch`, `XMLHttpRequest`, `WebSocket`, `WebSocketStream`, `WebTransport`, `EventSource`,
//!   `importScripts`, `Worker`, `SharedWorker`, `BroadcastChannel`, `indexedDB`, `caches`).
//! - Note on dynamic JS code generation: deleting `globalThis.eval` blocks direct `eval()`, while
//!   `Function` / `AsyncFunction` / `GeneratorFunction` constructors remain reachable via JS
//!   prototypes (`(() => {}).constructor`). They cannot escape the sandbox because QuickJS has no
//!   host OS/FS/network/module bindings, no module loader is registered, and every bytecode op
//!   executes under the same memory, stack, message-rate, and interrupt-watchdog limits.
//! - Hard limits: 32 MiB heap, 1 MiB stack, 512 KiB/msg, 500 msg/s, 2 MiB/s, and native
//!   `Runtime::set_interrupt_handler` killing runaway execution within `RULES_WATCHDOG_MS` (2000 ms)
//!   or immediately when [`Sandbox::close`] is called.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use rquickjs::function::Func;
use rquickjs::{CatchResultExt, CaughtError, Context, Ctx, Function, Object, Persistent, Runtime, Value};

use crate::types::{RuleError, Sandbox, SandboxEvents, SandboxFactory, RULES_LOG_LINE_CHARS, RULES_WATCHDOG_MS};

/// Exact copy of `web/src/world/rules/workerShim.js`, embedded so `vr-lobby-rules` is self-contained.
const WORKER_SHIM: &str = include_str!("worker_shim.js");
const PREAMBLE: &str = "self.__run(async (world) => { \"use strict\";";

pub const SANDBOX_MEMORY_LIMIT_BYTES: usize = 32 * 1024 * 1024;
pub const SANDBOX_MAX_STACK_BYTES: usize = 1024 * 1024;

/// Per-script message limits matching `web/src/world/rules/scriptSource.ts`.
pub const MAX_MESSAGE_CHARS: usize = 512 * 1024;
pub const MAX_MESSAGES_PER_SEC: u32 = 500;
pub const MAX_CHARS_PER_SEC: usize = 2 * 1024 * 1024;

const MAX_PENDING_TIMERS: usize = 256;
const MAX_TIMER_DELAY_MS: u64 = 86_400_000;

/// Number of lines preceding the first line of the agent's script in `build_worker_source`.
pub fn lines_before_script() -> usize {
    format!("{WORKER_SHIM}\n{PREAMBLE}").split('\n').count()
}

/// Wraps an agent script behind `workerShim.js` inside an async function receiving `world`.
pub fn build_worker_source(script: &str) -> String {
    let lines = lines_before_script().to_string();
    let shim = WORKER_SHIM.replace("__LINES_BEFORE__", &lines);
    format!("{shim}\n{PREAMBLE}\n{script}\n}});\n")
}

/// Minimal browser-like worker globals (`self`, `console`, `performance`, `queueMicrotask`,
/// cooperative `setTimeout`/`clearTimeout`, `structuredClone`, `postMessage`, `addEventListener`)
/// with all OS/network/storage/eval globals stripped.
const BOOTSTRAP_JS: &str = r#"
(function(nativePost, nativeNowMs, nativeSetTimeout, nativeClearTimeout) {
  'use strict';
  const g = globalThis;
  g.self = g;

  for (const name of [
    'print', 'os', 'std', 'load', 'scriptArgs', 'eval',
    'fetch', 'XMLHttpRequest', 'WebSocket', 'WebSocketStream', 'WebTransport',
    'EventSource', 'importScripts', 'Worker', 'SharedWorker', 'BroadcastChannel',
    'indexedDB', 'caches',
  ]) {
    try {
      delete g[name];
    } catch (_) {
      try {
        Object.defineProperty(g, name, { value: undefined, writable: false, configurable: false });
      } catch (_) {}
    }
  }

  g.console = {};
  g.performance = Object.freeze({ now: () => nativeNowMs() });

  g.queueMicrotask = (fn) => {
    if (typeof fn !== 'function') {
      throw new TypeError('queueMicrotask requires a function');
    }
    Promise.resolve().then(fn);
  };

  const timerCallbacks = new Map();
  g.setTimeout = (fn, delay = 0, ...args) => {
    if (typeof fn !== 'function') {
      throw new TypeError('setTimeout requires a function');
    }
    const ms = Number.isFinite(Number(delay)) ? Math.max(0, Math.floor(Number(delay))) : 0;
    const id = nativeSetTimeout(ms);
    if (id <= 0) {
      throw new RangeError('too many pending timers');
    }
    timerCallbacks.set(id, () => fn(...args));
    return id;
  };
  g.clearTimeout = (id) => {
    const n = Number(id);
    if (timerCallbacks.delete(n)) {
      nativeClearTimeout(n);
    }
  };

  function cloneValue(value, seen) {
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    if (value instanceof Date) return new Date(value.getTime());
    if (value instanceof RegExp) return new RegExp(value.source, value.flags);
    if (Array.isArray(value)) {
      const out = new Array(value.length);
      seen.set(value, out);
      for (let i = 0; i < value.length; i++) {
        out[i] = cloneValue(value[i], seen);
      }
      return out;
    }
    if (value instanceof Map) {
      const out = new Map();
      seen.set(value, out);
      for (const [k, v] of value.entries()) {
        out.set(cloneValue(k, seen), cloneValue(v, seen));
      }
      return out;
    }
    if (value instanceof Set) {
      const out = new Set();
      seen.set(value, out);
      for (const v of value.values()) {
        out.add(cloneValue(v, seen));
      }
      return out;
    }
    const out = {};
    seen.set(value, out);
    for (const key of Object.keys(value)) {
      out[key] = cloneValue(value[key], seen);
    }
    return out;
  }
  g.structuredClone = (value) => cloneValue(value, new WeakMap());

  const listeners = { message: new Set(), unhandledrejection: new Set() };
  g.addEventListener = (type, fn) => {
    if (typeof type === 'string' && typeof fn === 'function' && Object.prototype.hasOwnProperty.call(listeners, type)) {
      listeners[type].add(fn);
    }
  };
  g.removeEventListener = (type, fn) => {
    if (typeof type === 'string' && Object.prototype.hasOwnProperty.call(listeners, type)) {
      listeners[type].delete(fn);
    }
  };
  g.postMessage = (data) => {
    if (typeof data === 'string') {
      nativePost(data);
    }
  };

  const unhandled = new Map();

  return {
    dispatchMessage(text) {
      const ev = { data: text };
      for (const fn of [...listeners.message]) {
        fn(ev);
      }
    },
    fireTimer(id) {
      const cb = timerCallbacks.get(id);
      if (!cb) return;
      timerCallbacks.delete(id);
      cb();
    },
    trackRejection(promise, reason, isHandled) {
      if (isHandled) {
        unhandled.delete(promise);
      } else {
        unhandled.set(promise, reason);
      }
    },
    flushRejections() {
      if (unhandled.size === 0) return;
      const entries = [...unhandled.values()];
      unhandled.clear();
      for (const reason of entries) {
        const ev = { reason, preventDefault() {} };
        for (const fn of [...listeners.unhandledrejection]) {
          fn(ev);
        }
      }
    },
  };
})
"#;

enum SandboxCmd {
    Message(String),
    Close,
}

#[derive(Default)]
struct RateState {
    window_start_ms: f64,
    count: u32,
    chars: usize,
    tripped: bool,
}

struct TimerQueue {
    next_id: u32,
    pending: BTreeMap<u32, Instant>,
}

impl TimerQueue {
    fn new() -> Self {
        Self {
            next_id: 1,
            pending: BTreeMap::new(),
        }
    }

    fn schedule(&mut self, now: Instant, delay_ms: u64) -> u32 {
        if self.pending.len() >= MAX_PENDING_TIMERS {
            return 0;
        }
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        let clamped = delay_ms.min(MAX_TIMER_DELAY_MS);
        self.pending
            .insert(id, now + Duration::from_millis(clamped));
        id
    }

    fn cancel(&mut self, id: u32) {
        self.pending.remove(&id);
    }

    fn next_due_timeout(&self, now: Instant) -> Option<Duration> {
        let earliest = self.pending.values().min().copied()?;
        Some(earliest.saturating_duration_since(now))
    }

    fn take_due(&mut self, now: Instant) -> Vec<u32> {
        let due: Vec<u32> = self
            .pending
            .iter()
            .filter_map(|(&id, &at)| (at <= now).then_some(id))
            .collect();
        for id in &due {
            self.pending.remove(id);
        }
        due
    }
}

/// A sandboxed script executing inside an isolated QuickJS worker thread.
pub struct QuickJsSandbox {
    tx: Sender<SandboxCmd>,
    killed: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
}

impl QuickJsSandbox {
    /// Spawns a new QuickJS sandbox executing `source` (from [`build_worker_source`]).
    pub fn spawn(source: String, events: Arc<dyn SandboxEvents>) -> Result<Self, RuleError> {
        Self::spawn_with_limits(
            source,
            events,
            SANDBOX_MEMORY_LIMIT_BYTES,
            SANDBOX_MAX_STACK_BYTES,
            RULES_WATCHDOG_MS,
        )
    }

    /// Spawns a sandbox with explicit memory, stack, and per-turn execution watchdog limits.
    pub fn spawn_with_limits(
        source: String,
        events: Arc<dyn SandboxEvents>,
        memory_limit_bytes: usize,
        max_stack_bytes: usize,
        watchdog_ms: u64,
    ) -> Result<Self, RuleError> {
        let (tx, rx) = mpsc::channel();
        let killed = Arc::new(AtomicBool::new(false));
        let closed = Arc::new(AtomicBool::new(false));

        let killed_thread = Arc::clone(&killed);
        let closed_thread = Arc::clone(&closed);

        thread::Builder::new()
            .name("vr-rules-js".to_string())
            .spawn(move || {
                run_worker(
                    source,
                    rx,
                    events,
                    killed_thread,
                    closed_thread,
                    memory_limit_bytes,
                    max_stack_bytes,
                    watchdog_ms,
                );
            })
            .map_err(|e| RuleError::internal(format!("spawning JS sandbox thread: {e}")))?;

        Ok(Self { tx, killed, closed })
    }
}

impl Sandbox for QuickJsSandbox {
    fn post(&self, text: String) {
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let _ = self.tx.send(SandboxCmd::Message(text));
    }

    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.killed.store(true, Ordering::Release);
        let _ = self.tx.send(SandboxCmd::Close);
    }
}

impl Drop for QuickJsSandbox {
    fn drop(&mut self) {
        self.close();
    }
}

/// Returns a [`SandboxFactory`] backed by [`QuickJsSandbox`].
pub fn quickjs_sandbox_factory() -> SandboxFactory {
    Arc::new(|source, events| {
        QuickJsSandbox::spawn(source, events).map(|sb| Box::new(sb) as Box<dyn Sandbox>)
    })
}

fn elapsed_ms(start: &Instant) -> u64 {
    start.elapsed().as_millis().min(u64::MAX as u128) as u64
}

fn emit_failed(events: &Arc<dyn SandboxEvents>, closed: &Arc<AtomicBool>, reason: &str) {
    if !closed.swap(true, Ordering::AcqRel) {
        let clipped: String = reason.chars().take(RULES_LOG_LINE_CHARS).collect();
        events.failed(clipped);
    }
}

fn format_caught_error(err: CaughtError<'_>) -> String {
    match err {
        CaughtError::Exception(ex) => {
            let name = ex
                .as_object()
                .get::<_, String>("name")
                .unwrap_or_else(|_| "Error".to_string());
            let message = ex.message().unwrap_or_default();
            let line = ex
                .stack()
                .and_then(|s| first_script_line(&s))
                .map(|n| format!(" (line {n})"))
                .unwrap_or_default();
            if message.is_empty() {
                format!("{name}{line}")
            } else {
                format!("{name}: {message}{line}")
            }
        }
        CaughtError::Value(v) => {
            let text = v
                .as_string()
                .and_then(|s| s.to_string().ok())
                .unwrap_or_else(|| format!("{v:?}"));
            format!("threw {text}")
        }
        CaughtError::Error(e) => e.to_string(),
    }
}

fn first_script_line(stack: &str) -> Option<usize> {
    let lines_before = lines_before_script();
    for line in stack.lines() {
        if let Some(pos) = line.rfind(':') {
            let after = line[..pos].rfind(':')?;
            let num_str = &line[after + 1..pos];
            if let Ok(n) = num_str.parse::<usize>() {
                if n > lines_before {
                    return Some(n - lines_before);
                }
            }
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn run_worker(
    source: String,
    rx: mpsc::Receiver<SandboxCmd>,
    events: Arc<dyn SandboxEvents>,
    killed: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
    memory_limit_bytes: usize,
    max_stack_bytes: usize,
    watchdog_ms: u64,
) {
    let start = Instant::now();
    // 0 means idle (no active deadline); non-zero is monotonic ms since `start`.
    let deadline_ms = Arc::new(AtomicU64::new(0));
    let timed_out = Arc::new(AtomicBool::new(false));
    let flood_tripped = Arc::new(AtomicBool::new(false));

    let rt = match Runtime::new() {
        Ok(rt) => rt,
        Err(e) => {
            emit_failed(&events, &closed, &format!("could not create QuickJS runtime: {e}"));
            return;
        }
    };
    rt.set_memory_limit(memory_limit_bytes);
    rt.set_max_stack_size(max_stack_bytes);

    {
        let killed_cb = Arc::clone(&killed);
        let deadline_cb = Arc::clone(&deadline_ms);
        let timed_out_cb = Arc::clone(&timed_out);
        rt.set_interrupt_handler(Some(Box::new(move || {
            if killed_cb.load(Ordering::Relaxed) {
                return true;
            }
            let dl = deadline_cb.load(Ordering::Relaxed);
            if dl != 0 && elapsed_ms(&start) >= dl {
                timed_out_cb.store(true, Ordering::Release);
                return true;
            }
            false
        })));
    }

    let rejection_hook: Rc<RefCell<Option<Persistent<Function<'static>>>>> =
        Rc::new(RefCell::new(None));
    {
        let hook_cb = Rc::clone(&rejection_hook);
        rt.set_host_promise_rejection_tracker(Some(Box::new(
            move |ctx, promise, reason, is_handled| {
                if let Some(track_persistent) = hook_cb.borrow().as_ref() {
                    if let Ok(track_fn) = track_persistent.clone().restore(&ctx) {
                        let _ = track_fn.call::<_, ()>((promise, reason, is_handled));
                    }
                }
            },
        )));
    }

    let ctx = match Context::full(&rt) {
        Ok(ctx) => ctx,
        Err(e) => {
            emit_failed(&events, &closed, &format!("could not create QuickJS context: {e}"));
            return;
        }
    };

    let timers = Arc::new(Mutex::new(TimerQueue::new()));
    let rate = Arc::new(Mutex::new(RateState::default()));

    let result = ctx.with(|ctx| -> Result<(), String> {
        // Install bootstrap hooks without exposing internal dispatch functions to script globals.
        let boot_factory: Function<'_> = ctx
            .eval(BOOTSTRAP_JS)
            .catch(&ctx)
            .map_err(format_caught_error)?;

        let events_post = Arc::clone(&events);
        let closed_post = Arc::clone(&closed);
        let killed_post = Arc::clone(&killed);
        let rate_post = Arc::clone(&rate);
        let flood_post = Arc::clone(&flood_tripped);
        let native_post = Func::from(move |text: String| {
            if closed_post.load(Ordering::Acquire) || killed_post.load(Ordering::Acquire) {
                return;
            }
            let now_ms = start.elapsed().as_secs_f64() * 1000.0;
            let len = text.len();
            let tripped = {
                let mut r = rate_post.lock().unwrap();
                if r.tripped {
                    true
                } else {
                    if now_ms - r.window_start_ms > 1000.0 {
                        r.window_start_ms = now_ms;
                        r.count = 0;
                        r.chars = 0;
                    }
                    r.count += 1;
                    r.chars = r.chars.saturating_add(len);
                    if len > MAX_MESSAGE_CHARS
                        || r.count > MAX_MESSAGES_PER_SEC
                        || r.chars > MAX_CHARS_PER_SEC
                    {
                        r.tripped = true;
                        true
                    } else {
                        false
                    }
                }
            };
            if tripped {
                flood_post.store(true, Ordering::Release);
                killed_post.store(true, Ordering::Release);
                return;
            }
            events_post.message(text);
        });

        let native_now_ms = Func::from(move || start.elapsed().as_secs_f64() * 1000.0);

        let timers_set = Arc::clone(&timers);
        let native_set_timeout = Func::from(move |delay_ms: f64| -> u32 {
            let ms = if delay_ms.is_finite() && delay_ms > 0.0 {
                delay_ms.min(MAX_TIMER_DELAY_MS as f64) as u64
            } else {
                0
            };
            timers_set.lock().unwrap().schedule(Instant::now(), ms)
        });

        let timers_clear = Arc::clone(&timers);
        let native_clear_timeout = Func::from(move |id: u32| {
            timers_clear.lock().unwrap().cancel(id);
        });

        let hooks: Object<'_> = boot_factory
            .call((
                native_post,
                native_now_ms,
                native_set_timeout,
                native_clear_timeout,
            ))
            .catch(&ctx)
            .map_err(format_caught_error)?;

        let dispatch_message: Function<'_> = hooks
            .get("dispatchMessage")
            .catch(&ctx)
            .map_err(format_caught_error)?;
        let fire_timer: Function<'_> = hooks
            .get("fireTimer")
            .catch(&ctx)
            .map_err(format_caught_error)?;
        let track_rejection: Function<'_> = hooks
            .get("trackRejection")
            .catch(&ctx)
            .map_err(format_caught_error)?;
        let flush_rejections: Function<'_> = hooks
            .get("flushRejections")
            .catch(&ctx)
            .map_err(format_caught_error)?;

        *rejection_hook.borrow_mut() = Some(Persistent::save(&ctx, track_rejection));

        let drain_and_check = |ctx: &Ctx<'_>| -> Result<(), String> {
            loop {
                match ctx.drain_jobs() {
                    Ok(()) => break,
                    Err(job_err) => {
                        if killed.load(Ordering::Relaxed)
                            || timed_out.load(Ordering::Acquire)
                            || flood_tripped.load(Ordering::Acquire)
                        {
                            return Err("interrupted".to_string());
                        }
                        if let Ok(val) = job_err.into_value(ctx) {
                            let err_text = if let Some(ex) = val.as_exception() {
                                format_caught_error(CaughtError::Exception(ex.clone()))
                            } else {
                                format_caught_error(CaughtError::Value(val))
                            };
                            if err_text.contains("out of memory") {
                                return Err(err_text);
                            }
                            log::debug!("rules sandbox job error: {err_text}");
                        }
                    }
                }
            }
            let _ = flush_rejections.call::<_, ()>(());
            if let Err(err) = ctx.drain_jobs() {
                if killed.load(Ordering::Relaxed)
                    || timed_out.load(Ordering::Acquire)
                    || flood_tripped.load(Ordering::Acquire)
                {
                    return Err("interrupted".to_string());
                }
                if let Ok(val) = err.into_value(ctx) {
                    if let Some(ex) = val.as_exception() {
                        let msg = format_caught_error(CaughtError::Exception(ex.clone()));
                        if msg.contains("out of memory") {
                            return Err(msg);
                        }
                    }
                }
            }
            Ok(())
        };

        let begin_turn = || {
            let now = elapsed_ms(&start).max(1);
            deadline_ms.store(now.saturating_add(watchdog_ms), Ordering::Release);
        };
        let end_turn = || {
            deadline_ms.store(0, Ordering::Release);
        };

        // Evaluate workerShim.js + wrapped user script.
        begin_turn();
        let mut eval_opts = rquickjs::context::EvalOptions::default();
        eval_opts.global = true;
        eval_opts.strict = false;
        eval_opts.backtrace_barrier = false;
        eval_opts.promise = false;
        eval_opts.filename = Some("script.js".to_string());
        let eval_res: Result<Value<'_>, String> = ctx
            .eval_with_options(source, eval_opts)
            .catch(&ctx)
            .map_err(format_caught_error);
        if let Err(err) = eval_res {
            end_turn();
            return Err(err);
        }
        let drain_res = drain_and_check(&ctx);
        end_turn();
        drain_res?;

        // Message & timer event loop.
        while !killed.load(Ordering::Acquire) && !closed.load(Ordering::Acquire) {
            let now_instant = Instant::now();
            let due_timers = timers.lock().unwrap().take_due(now_instant);
            if !due_timers.is_empty() {
                for timer_id in due_timers {
                    if killed.load(Ordering::Acquire) || closed.load(Ordering::Acquire) {
                        break;
                    }
                    begin_turn();
                    let call_res = fire_timer
                        .call::<_, ()>((timer_id,))
                        .catch(&ctx)
                        .map_err(format_caught_error);
                    if let Err(err) = call_res {
                        end_turn();
                        return Err(err);
                    }
                    let drain_res = drain_and_check(&ctx);
                    end_turn();
                    drain_res?;
                }
                continue;
            }

            let wait = timers.lock().unwrap().next_due_timeout(now_instant);
            let cmd = match wait {
                Some(timeout) => match rx.recv_timeout(timeout) {
                    Ok(cmd) => Some(cmd),
                    Err(RecvTimeoutError::Timeout) => None,
                    Err(RecvTimeoutError::Disconnected) => break,
                },
                None => match rx.recv() {
                    Ok(cmd) => Some(cmd),
                    Err(_) => break,
                },
            };

            let Some(cmd) = cmd else {
                continue;
            };
            match cmd {
                SandboxCmd::Close => break,
                SandboxCmd::Message(text) => {
                    if killed.load(Ordering::Acquire) || closed.load(Ordering::Acquire) {
                        break;
                    }
                    begin_turn();
                    let call_res = dispatch_message
                        .call::<_, ()>((text,))
                        .catch(&ctx)
                        .map_err(format_caught_error);
                    if let Err(err) = call_res {
                        end_turn();
                        return Err(err);
                    }
                    let drain_res = drain_and_check(&ctx);
                    end_turn();
                    drain_res?;
                }
            }
        }

        Ok(())
    });

    // Release Persistent<Function> before dropping Context / Runtime so QuickJS refcounts hit 0.
    *rejection_hook.borrow_mut() = None;
    drop(ctx);
    drop(rt);

    if flood_tripped.load(Ordering::Acquire) {
        emit_failed(&events, &closed, "it sent too much too fast");
    } else if timed_out.load(Ordering::Acquire) {
        emit_failed(
            &events,
            &closed,
            &format!(
                "it did not answer for {} s, as if in an endless loop, and was stopped",
                watchdog_ms.max(1000) / 1000
            ),
        );
    } else if let Err(err) = result {
        if !killed.load(Ordering::Acquire) {
            emit_failed(&events, &closed, &err);
        }
    }
}
