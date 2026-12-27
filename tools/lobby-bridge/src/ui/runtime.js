import { lstatSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import {
  ID_PATTERN, LIMITS, TIMER_FIELDS, WORLD_OPS, isScalar, isStateKey, isTimerKey, sanitizeText, utf8Bytes,
} from './schema.js';
import { writeFileAtomic } from './workspace.js';

/**
 * The host side of a panel (contract §4, §5): the state store, the timers and what a press does.
 *
 * State is a flat map of scalars, kept in `<workspace>/state.json` together with the timers. A
 * running timer is stored as its deadline, so it goes on while no page is connected and across a
 * restart; its `remaining` is derived from the clock and never needs a write of its own.
 *
 * A page sends only the id of a control. `dispatch` looks the control up in the actions of the
 * current document, which the caller passes, and runs what it declares. It never throws and never
 * rejects: a refusal is an answer, and it is remembered for `ui_check`.
 */

/**
 * @typedef {import('./schema.js').Scalar} Scalar
 * @typedef {import('./schema.js').UiAction} UiAction
 * @typedef {import('./compose.js').Control} Control
 * @typedef {{ ok: true } | { ok: false, message: string }} DispatchResult
 * @typedef {{ at_ms: number, widget?: string, node?: string, kind?: string, message: string }} Refusal
 * @typedef {{ ok: boolean, message?: string, [more: string]: unknown }} PromptResult
 *
 * @typedef {object} UiRuntime
 * @property {() => Record<string, Scalar>} state  A copy.
 * @property {(defaults: Record<string, Scalar>, referenced?: { keys?: Iterable<string>, timers?: Iterable<string> }) => boolean} applyDefaults
 *   Sets each key that has no value yet, and notes which keys and timers the panel uses: when the
 *   state is full, what no panel uses makes room. True if the state changed (`onState` was called).
 * @property {(input: { widget: string, node: string, value?: unknown }, actions: Map<string, Control>) => Promise<DispatchResult>} dispatch
 * @property {() => Refusal[]} refused  The last refused or failed actions, oldest first.
 * @property {() => void} flush  Writes `state.json` now if it is due.
 * @property {() => void} close  Stops the clock and writes.
 */

export const PROMPT_INTERVAL_MS = 2000;
export const TICK_FLOOR_MS = 250;
export const SAVE_DELAY_MS = 200;
export const MAX_REFUSALS = 20;
/** A page that sends more presses than this in a second is refused: nobody presses that fast. */
export const MAX_INPUTS_PER_SECOND = 20;
/** `world.invoke` actions waiting for the page's answer. */
export const MAX_INVOKES_IN_FLIGHT = 8;

const OWNED = new RegExp(`^(.+)\\.(${TIMER_FIELDS.join('|')})$`);

/** @param {() => void} fn @param {number} ms @returns {() => void} */
function defaultSetTimer(fn, ms) {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

/** @param {unknown} v @returns {number | undefined}  Whole seconds, if `v` is a sensible count of them. */
function wholeSeconds(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return undefined;
  return Math.min(LIMITS.timer_seconds, Math.ceil(v));
}

/** @param {unknown} e */
function reason(e) {
  const text = e instanceof Error ? e.message : typeof e === 'string' ? e : 'failed';
  return sanitizeText(text).slice(0, 200) || 'failed';
}

/**
 * @param {object} options
 * @param {string} options.dir  The workspace; `state.json` lives in it.
 * @param {(state: Record<string, Scalar>) => void} [options.onState]  After every change, with the whole state.
 * @param {(op: string, args: Record<string, unknown>) => Promise<unknown>} options.invokeWorld  A page op; rejects when the page refuses.
 * @param {(text: string) => PromptResult | Promise<PromptResult>} options.prompt  Starts a turn; `ok: false` while the agent is busy.
 * @param {() => void} options.cancel  Stops the agent's turn.
 * @param {() => number} [options.now]  Milliseconds, as `Date.now`.
 * @param {(fn: () => void, ms: number) => (() => void)} [options.setTimer]  Calls `fn` once after `ms`; returns what cancels it.
 * @param {(line: string) => void} [options.log]
 * @returns {UiRuntime}
 */
export function createUiRuntime({ dir, onState = () => {}, invokeWorld, prompt, cancel, now = Date.now, setTimer = defaultSetTimer, log = () => {} }) {
  const file = join(dir, 'state.json');
  /** @type {Map<string, Scalar>} */
  const state = new Map();
  /** Every timer that was ever started or reset; `deadline` while it runs. @type {Map<string, { deadline: number | null }>} */
  const timers = new Map();
  /** What the current panel uses. */
  let declared = { keys: /** @type {Set<string>} */ (new Set()), timers: /** @type {Set<string>} */ (new Set()) };
  /** @type {Refusal[]} */
  const refusals = [];
  /** @type {number[]} */
  const inputTimes = [];
  let lastPromptAt = -Infinity;
  let invokes = 0;
  let closed = false;
  let unsaved = false;
  /** @type {(() => void) | null} */
  let cancelSave = null;
  /** @type {(() => void) | null} */
  let cancelTick = null;

  const snapshot = () => Object.fromEntries(state);
  const stateBytes = () => utf8Bytes(JSON.stringify(snapshot()));

  function emit() {
    try {
      onState(snapshot());
    } catch (e) {
      log(`ui: onState failed: ${reason(e)}`);
    }
  }

  function flush() {
    cancelSave?.();
    cancelSave = null;
    if (!unsaved) return;
    unsaved = false;
    /** @type {Record<string, { deadline: number | null }>} */
    const savedTimers = {};
    for (const [key, t] of timers) savedTimers[key] = { deadline: t.deadline };
    try {
      mkdirSync(dir, { recursive: true });
      writeFileAtomic(file, `${JSON.stringify({ version: 1, state: snapshot(), timers: savedTimers }, null, 1)}\n`, 0o600);
    } catch (e) {
      log(`ui: cannot write state.json: ${reason(e)}`);
    }
  }

  function save() {
    unsaved = true;
    if (closed || cancelSave) return;
    cancelSave = setTimer(() => {
      cancelSave = null;
      flush();
    }, SAVE_DELAY_MS);
  }

  /** @param {string} key @returns {string | null}  The timer that owns `key`, if one does. */
  function ownerOf(key) {
    const m = OWNED.exec(key);
    return m && (timers.has(m[1]) || declared.timers.has(m[1])) ? m[1] : null;
  }

  /** Drops what the current panel does not use. @returns {boolean} whether that made room */
  function evict() {
    let removed = false;
    for (const [key, t] of timers) {
      if (t.deadline !== null || declared.timers.has(key)) continue;
      timers.delete(key);
      for (const field of TIMER_FIELDS) removed = state.delete(`${key}.${field}`) || removed;
      removed = true;
    }
    for (const key of [...state.keys()]) {
      if (declared.keys.has(key) || ownerOf(key)) continue;
      state.delete(key);
      removed = true;
    }
    if (removed) save();
    return removed;
  }

  /**
   * Sets all of `entries` or none of them.
   * @param {Array<[string, Scalar]>} entries
   * @returns {{ error: string | null, changed: boolean }}
   */
  function apply(entries) {
    const before = new Map(state);
    const restore = () => {
      state.clear();
      for (const [k, v] of before) state.set(k, v);
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const [key, value] of entries) state.set(key, value);
      /** @type {string | null} */
      let error = null;
      if (state.size > LIMITS.state_keys) error = `the state is full: it holds at most ${LIMITS.state_keys} keys`;
      else if (stateBytes() > LIMITS.state_bytes) error = `the state is full: as JSON it may be at most ${LIMITS.state_bytes} bytes`;
      if (!error) {
        const changed = entries.some(([key, value]) => before.get(key) !== value);
        if (changed) save();
        return { error: null, changed };
      }
      restore();
      if (attempt === 1 || !evict()) return { error, changed: false };
      before.clear();
      for (const [k, v] of state) before.set(k, v);
    }
    return { error: 'the state is full', changed: false };
  }

  /** @param {string} key @returns {string | null}  Why there cannot be such a timer. */
  function ensureTimer(key) {
    if (timers.has(key)) return null;
    if (timers.size >= LIMITS.timers) evict();
    if (timers.size >= LIMITS.timers) return `there are ${LIMITS.timers} timers already, the most allowed; reuse one of their keys`;
    timers.set(key, { deadline: null });
    save();
    return null;
  }

  /** @param {string} key */
  function finish(key) {
    const t = timers.get(key);
    if (t) t.deadline = null;
    apply([[`${key}.running`, false], [`${key}.remaining`, 0], [`${key}.done`, true]]);
    save();
  }

  /** Brings every running timer up to the clock. @returns {boolean} whether the state changed */
  function advance() {
    let changed = false;
    const t = now();
    for (const [key, timer] of timers) {
      if (timer.deadline === null) continue;
      const left = Math.ceil((timer.deadline - t) / 1000);
      if (left <= 0) {
        finish(key);
        changed = true;
      } else if (state.get(`${key}.remaining`) !== left) {
        state.set(`${key}.remaining`, left);
        changed = true;
      }
    }
    return changed;
  }

  /** One scheduler for all timers: sleeps until the next `remaining` changes, never under 250 ms. */
  function arm() {
    if (cancelTick || closed) return;
    const t = now();
    let next = Infinity;
    for (const timer of timers.values()) {
      if (timer.deadline === null) continue;
      const ms = timer.deadline - t;
      next = Math.min(next, ms <= 0 ? 0 : ms % 1000 || 1000);
    }
    if (next === Infinity) return;
    cancelTick = setTimer(() => {
      cancelTick = null;
      if (closed) return;
      try {
        if (advance()) emit();
      } catch (e) {
        log(`ui: timer tick failed: ${reason(e)}`);
      }
      arm();
    }, Math.max(TICK_FLOOR_MS, Math.ceil(next)));
  }

  /** @param {Omit<Refusal, 'at_ms'>} entry */
  function note(entry) {
    refusals.push({ at_ms: now(), ...entry });
    if (refusals.length > MAX_REFUSALS) refusals.splice(0, refusals.length - MAX_REFUSALS);
  }

  /**
   * @param {UiAction} action
   * @returns {Promise<{ error: string | null, changed: boolean }>}
   */
  async function runAction(action) {
    const fine = { error: null, changed: false };
    /** @param {string} error */
    const no = (error) => ({ error, changed: false });
    const key = action.key;
    switch (action.kind) {
      case 'timer.start': {
        if (!isTimerKey(key)) return no('the action has no valid timer key');
        const refused = ensureTimer(key);
        if (refused) return no(refused);
        const t = /** @type {{ deadline: number | null }} */ (timers.get(key));
        if (t.deadline !== null) return fine;
        let left = wholeSeconds(state.get(`${key}.remaining`));
        let total = wholeSeconds(state.get(`${key}.total`));
        const seconds = wholeSeconds(action.seconds);
        if (seconds !== undefined && seconds > 0 && !(left !== undefined && left > 0)) {
          total = seconds;
          left = seconds;
        } else if (left === undefined && total !== undefined && total > 0) {
          left = total;
        }
        if (left === undefined || left <= 0) {
          return no(`timer "${key}" has nothing to run: it is at zero or was never set; give timer.start "seconds", or reset it first`);
        }
        if (total === undefined || total < left) total = left;
        const done = apply([[`${key}.running`, true], [`${key}.remaining`, left], [`${key}.total`, total], [`${key}.done`, false]]);
        if (done.error) return done;
        t.deadline = now() + left * 1000;
        save();
        arm();
        return { error: null, changed: true };
      }
      case 'timer.pause': {
        if (!isTimerKey(key)) return no('the action has no valid timer key');
        const t = timers.get(key);
        if (!t || t.deadline === null) return fine;
        const left = Math.ceil((t.deadline - now()) / 1000);
        if (left <= 0) {
          finish(key);
          return { error: null, changed: true };
        }
        t.deadline = null;
        apply([[`${key}.running`, false], [`${key}.remaining`, left]]);
        save();
        return { error: null, changed: true };
      }
      case 'timer.reset': {
        if (!isTimerKey(key)) return no('the action has no valid timer key');
        const refused = ensureTimer(key);
        if (refused) return no(refused);
        const t = /** @type {{ deadline: number | null }} */ (timers.get(key));
        const seconds = wholeSeconds(action.seconds);
        const total = seconds !== undefined && seconds > 0 ? seconds : wholeSeconds(state.get(`${key}.total`)) ?? 0;
        const done = apply([[`${key}.running`, false], [`${key}.remaining`, total], [`${key}.total`, total], [`${key}.done`, false]]);
        if (done.error) return done;
        t.deadline = null;
        save();
        return { error: null, changed: true };
      }
      case 'state.set':
      case 'state.add':
      case 'state.toggle': {
        if (!isStateKey(key)) return no('the action has no valid state key');
        const owner = ownerOf(key);
        if (owner) return no(`"${key}" belongs to the timer "${owner}"; only timer.start, timer.pause and timer.reset change it`);
        if (action.kind === 'state.set') {
          const value = action.value;
          if (!isScalar(value) || (typeof value === 'string' && value.length > LIMITS.state_string_chars)) return no('the value is not a number, a short text, true or false');
          return apply([[key, value]]);
        }
        if (action.kind === 'state.toggle') return apply([[key, !state.get(key)]]);
        const by = action.value;
        if (typeof by !== 'number' || !Number.isFinite(by)) return no('the value to add is not a number');
        const old = state.get(key);
        let sum = (typeof old === 'number' ? old : 0) + by;
        if (typeof action.max === 'number') sum = Math.min(sum, action.max);
        if (typeof action.min === 'number') sum = Math.max(sum, action.min);
        if (!Number.isFinite(sum)) return no('the result is not a number that can be kept');
        return apply([[key, sum]]);
      }
      case 'prompt': {
        const text = sanitizeText(action.text, true).slice(0, LIMITS.prompt_chars);
        if (text.trim() === '') return no('the prompt has no text');
        const t = now();
        if (t - lastPromptAt < PROMPT_INTERVAL_MS) return no('a prompt was sent less than 2 seconds ago; wait a moment');
        /** @type {PromptResult | undefined} */
        let answer;
        try {
          answer = await prompt(text);
        } catch (e) {
          return no(`the agent could not be asked: ${reason(e)}`);
        }
        if (!answer || answer.ok !== true) {
          return no(typeof answer?.message === 'string' && answer.message ? reason(answer.message) : 'the agent is busy; try again when it has finished');
        }
        lastPromptAt = t;
        return fine;
      }
      case 'world.invoke': {
        const { op, args } = action;
        if (typeof op !== 'string' || !WORLD_OPS.includes(op)) return no(`the op is not one of ${WORLD_OPS.join(', ')}`);
        if (typeof args !== 'object' || args === null || Array.isArray(args)) return no('the args are not an object');
        const json = JSON.stringify(args);
        if (utf8Bytes(json) > LIMITS.invoke_args_bytes) return no(`the args are more than ${LIMITS.invoke_args_bytes} bytes as JSON`);
        if (invokes >= MAX_INVOKES_IN_FLIGHT) return no('too many actions are still waiting for the page; try again in a moment');
        invokes += 1;
        try {
          await invokeWorld(op, JSON.parse(json));
          return fine;
        } catch (e) {
          return no(`${op} failed: ${reason(e)}`);
        } finally {
          invokes -= 1;
        }
      }
      case 'agent.cancel':
        try {
          cancel();
        } catch (e) {
          return no(`the agent could not be stopped: ${reason(e)}`);
        }
        return fine;
      default:
        return no('the action is of a kind this bridge does not know');
    }
  }

  /**
   * @param {unknown} input @param {unknown} actions
   * @returns {Promise<DispatchResult>}
   */
  async function run(input, actions) {
    const raw = typeof input === 'object' && input !== null ? /** @type {Record<string, unknown>} */ (input) : {};
    const { widget, node, value } = raw;
    if (typeof widget !== 'string' || typeof node !== 'string' || !ID_PATTERN.test(widget) || !ID_PATTERN.test(node)) {
      note({ message: 'an input without a valid widget and node id was ignored' });
      return { ok: false, message: 'The input names no control.' };
    }
    /** @param {string} message @param {string} [kind] @returns {DispatchResult} */
    const refuse = (message, kind) => {
      note(kind ? { widget, node, kind, message } : { widget, node, message });
      return { ok: false, message };
    };
    const t = now();
    while (inputTimes.length > 0 && t - inputTimes[0] >= 1000) inputTimes.shift();
    if (inputTimes.length >= MAX_INPUTS_PER_SECOND) return refuse('too many inputs in one second; this one was ignored');
    inputTimes.push(t);

    const control = actions instanceof Map ? /** @type {Control | undefined} */ (actions.get(`${widget}/${node}`)) : undefined;
    if (!control) return refuse(`there is no control "${node}" in widget "${widget}" of the current panel`);
    const { node: spec, action } = control;
    let changed = false;

    if (spec.type === 'toggle' || spec.type === 'slider') {
      /** @type {Scalar} */
      let next;
      if (spec.type === 'toggle') {
        if (typeof value !== 'boolean') return refuse('a toggle takes true or false');
        next = value;
      } else {
        const { min, max, step } = spec;
        if (typeof value !== 'number' || !Number.isFinite(value)) return refuse('a slider takes a number');
        if (typeof min !== 'number' || typeof max !== 'number' || typeof step !== 'number' || !(step > 0) || !(min < max)) return refuse('the slider has no valid range');
        const clamped = Math.min(max, Math.max(min, value));
        next = Number(Math.min(max, min + Math.round((clamped - min) / step) * step).toPrecision(12));
      }
      if (!isStateKey(spec.bind)) return refuse(`the ${spec.type} is bound to no valid state key`);
      const owner = ownerOf(spec.bind);
      if (owner) return refuse(`"${spec.bind}" belongs to the timer "${owner}"; a ${spec.type} cannot change it`);
      const set = apply([[spec.bind, next]]);
      if (set.error) return refuse(set.error);
      changed = set.changed;
    } else if (spec.type !== 'button') {
      return refuse('that node is not a control');
    }

    /** @type {DispatchResult} */
    let result = { ok: true };
    if (action) {
      // The state is sent before a slow action answers: the control shows its new value at once.
      if (changed && (action.kind === 'prompt' || action.kind === 'world.invoke')) {
        emit();
        changed = false;
      }
      const done = await runAction(action);
      changed = changed || done.changed;
      if (done.error) result = refuse(done.error, action.kind);
    }
    if (changed) emit();
    return result;
  }

  // Load what an earlier run left.
  (function load() {
    /** @type {any} */
    let raw;
    try {
      const s = lstatSync(file);
      if (!s.isFile() || s.size > 4 * LIMITS.state_bytes + 4096) throw new Error('not a state file');
      raw = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof raw !== 'object' || raw === null || typeof raw.state !== 'object' || raw.state === null || Array.isArray(raw.state)) throw new Error('not a state file');
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') {
        log(`ui: state.json is unusable (${reason(e)}); starting empty, the old file is kept as state.json.corrupt`);
        try {
          renameSync(file, `${file}.corrupt`);
        } catch {
          // It stays where it is and is overwritten at the next change.
        }
      }
      return;
    }
    for (const [key, value] of Object.entries(raw.state)) {
      if (state.size >= LIMITS.state_keys) break;
      if (!isStateKey(key) || !isScalar(value)) continue;
      state.set(key, typeof value === 'string' ? sanitizeText(value).slice(0, LIMITS.state_string_chars) : value);
    }
    while (state.size > 0 && stateBytes() > LIMITS.state_bytes) state.delete(/** @type {string} */ ([...state.keys()].pop()));
    const t = now();
    if (typeof raw.timers === 'object' && raw.timers !== null && !Array.isArray(raw.timers)) {
      for (const [key, timer] of Object.entries(raw.timers)) {
        if (timers.size >= LIMITS.timers) break;
        if (!isTimerKey(key)) continue;
        const deadline = /** @type {{ deadline?: unknown } | null} */ (timer)?.deadline;
        const valid = typeof deadline === 'number' && Number.isFinite(deadline);
        timers.set(key, { deadline: valid ? Math.min(deadline, t + LIMITS.timer_seconds * 1000) : null });
      }
    }
    for (const [key, timer] of timers) {
      if (timer.deadline === null && state.get(`${key}.running`) === true) state.set(`${key}.running`, false);
      if (timer.deadline !== null) state.set(`${key}.running`, true);
    }
    advance();
    // What the clock alone changed needs no write: it is derived from the deadlines again next time.
    unsaved = false;
    /** @type {(() => void) | null} */ (cancelSave)?.();
    cancelSave = null;
    arm();
  })();

  return {
    state: snapshot,
    applyDefaults(defaults, referenced = {}) {
      declared = { keys: new Set(referenced.keys ?? []), timers: new Set(referenced.timers ?? []) };
      let changed = false;
      try {
        for (const [key, value] of Object.entries(defaults ?? {})) {
          if (!isStateKey(key) || !isScalar(value) || state.has(key)) continue;
          /** @type {string | null} */
          let error = null;
          const owner = ownerOf(key);
          if (typeof value === 'string' && value.length > LIMITS.state_string_chars) {
            error = `the text is longer than ${LIMITS.state_string_chars} characters`;
          } else if (owner && !(/\.(total|remaining)$/.test(key) && typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= LIMITS.timer_seconds)) {
            error = `it belongs to the timer "${owner}"; only its total and remaining can have a default, a whole number of seconds from 0 to ${LIMITS.timer_seconds}`;
          } else {
            const set = apply([[key, value]]);
            error = set.error;
            changed = changed || set.changed;
          }
          const message = `the default for "${key}" was not set: ${error}`;
          if (error && !refusals.some((r) => r.message === message)) note({ message });
        }
      } catch (e) {
        log(`ui: defaults failed: ${reason(e)}`);
      }
      if (changed) emit();
      return changed;
    },
    async dispatch(input, actions) {
      try {
        return await run(input, actions);
      } catch (e) {
        log(`ui: an action failed: ${reason(e)}`);
        const message = 'the action failed inside the bridge';
        try {
          note({ message });
        } catch {
          // Nothing more to do.
        }
        return { ok: false, message };
      }
    },
    refused: () => refusals.map((r) => ({ ...r })),
    flush,
    close() {
      if (closed) return;
      closed = true;
      cancelTick?.();
      cancelTick = null;
      flush();
    },
  };
}
