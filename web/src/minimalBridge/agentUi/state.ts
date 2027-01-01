/**
 * The state of a panel, its timers, and what a press does (`protocol/agent-ui.md` §4, §5).
 *
 * State is a flat map of scalars. A running timer is kept as its deadline (UTC milliseconds), so it
 * is right again after a reload; its `remaining` is derived from the clock. A press names a control:
 * [`PanelStore.dispatch`] looks it up in the actions of the current document and runs what it
 * declares. A refusal is an answer, and it is remembered for `panel_get`.
 *
 * No I/O and no clock of its own: the caller says what time it is, stores [`PanelStore.state`] and
 * [`PanelStore.timerRecord`] when [`PanelStore.takeDirty`] says so, and carries out the [`Effect`] a
 * press asks for.
 */
import type { PanelState, Scalar } from '../../agentUi/types.ts';
import {
  isId,
  isObject,
  isScalar,
  isStateKey,
  isTimerKey,
  jsonBytes,
  LIMITS,
  prefix,
  sanitizeText,
  TIMER_FIELDS,
  TIMER_WAKE_CHARS,
  WORLD_OPS,
  type ControlSpec,
  type Json,
  type WorldOp,
} from './validator.ts';
import { actingPlayer, type PlayerSide } from '../../ui/guest.ts';

export const PROMPT_INTERVAL_MS = 2000;
export const TICK_FLOOR_MS = 250;
export const MAX_REFUSALS = 20;
/** More presses than this in a second are refused: nobody presses that fast. */
export const MAX_INPUTS_PER_SECOND = 20;
/** `world.invoke` actions waiting for the page's answer. */
export const MAX_INVOKES_IN_FLIGHT = 8;

export interface Refusal {
  at_ms: number;
  widget?: string;
  node?: string;
  kind?: string;
  message: string;
}

/** Which control an effect came from, for the note when it fails. */
export interface Origin {
  widget: string;
  node: string;
  kind: 'prompt' | 'world.invoke' | 'agent.cancel';
}

/** What a press asks of the world outside. */
export type Effect = { kind: 'prompt'; text: string } | { kind: 'world.invoke'; op: WorldOp; args: Json } | { kind: 'agent.cancel' };

export interface Dispatch {
  /** Why it was refused; null when it was not. */
  error: string | null;
  /** The state changed and the player is to see it, before the effect is carried out. */
  changed: boolean;
  effect?: { effect: Effect; origin: Origin };
}

/** By timer key: the deadline while it runs, else null; optionally paired with wake text. */
export type TimerEntry = number | null | { deadline: number | null; wake?: string; player?: 'friend' };
export type TimerRecord = Record<string, TimerEntry>;

interface Ran {
  changed: boolean;
  effect?: Effect;
}

function truthy(value: Scalar | undefined): boolean {
  if (typeof value === 'string') return value !== '';
  return typeof value === 'number' ? value !== 0 : value === true;
}

/** Whole seconds, if `value` is a sensible count of them. */
function wholeSeconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(Math.ceil(value), LIMITS.timer_seconds) : undefined;
}

/** Seconds left until `deadline`, rounded up. */
const secondsLeft = (deadline: number, now: number): number => Math.ceil((deadline - now) / 1000);

/** Reads a stored timer entry in either legacy `number | null` or `{ deadline, wake?, player? }` form. */
function parseTimerEntry(entry: unknown, latest: number): { deadline: number | null; wake?: string; player?: 'friend' } {
  if (typeof entry === 'number' && Number.isFinite(entry)) return { deadline: Math.min(entry, latest) };
  if (!isObject(entry)) return { deadline: null };
  const raw = entry.deadline;
  const deadline = typeof raw === 'number' && Number.isFinite(raw) ? Math.min(raw, latest) : null;
  if (typeof entry.wake !== 'string') return { deadline };
  const clean = prefix(sanitizeText(entry.wake), TIMER_WAKE_CHARS);
  if (!clean.trim()) return { deadline };
  return { deadline, wake: clean, ...(entry.player === 'friend' ? { player: 'friend' as const } : {}) };
}

/** A refusal that reaches the player: thrown by what runs a press, and caught by it. */
class Refused extends Error {}

export class PanelStore {
  private values = new Map<string, Scalar>();
  /** Every timer that was ever started or reset; with a deadline while it runs. */
  private readonly timers = new Map<string, number | null>();
  /** Optional wake text armed on `timer.start` for each timer key. */
  private readonly timerWakes = new Map<string, string>();
  /** Timer wakes that fired since the caller last drained them. */
  /** The timers the friend started: what one wakes is signed by them. Every other one is the owner's. */
  private readonly friendTimers = new Set<string>();
  private readonly finishedWakes: Array<{ key: string; wake: string; player: PlayerSide }> = [];
  /** What the current panel uses. */
  private declaredKeys: ReadonlySet<string> = new Set();
  private declaredTimers: ReadonlySet<string> = new Set();
  private readonly refusals: Refusal[] = [];
  private inputTimes: number[] = [];
  private lastPrompt: number | null = null;
  private invokes = 0;
  private dirty = false;

  /** What an earlier load left: whatever of it does not fit the limits is left out. */
  static load(state: unknown, timers: unknown, now: number): PanelStore {
    const store = new PanelStore();
    if (isObject(state)) {
      for (const [key, value] of Object.entries(state)) {
        if (store.values.size >= LIMITS.state_keys) break;
        if (!isStateKey(key) || !isScalar(value)) continue;
        store.values.set(key, typeof value === 'string' ? prefix(sanitizeText(value), LIMITS.state_string_chars) : value);
      }
    }
    while (store.values.size > 0 && store.bytes() > LIMITS.state_bytes) store.values.delete([...store.values.keys()].at(-1)!);
    if (isObject(timers)) {
      const latest = now + LIMITS.timer_seconds * 1000;
      for (const [key, entry] of Object.entries(timers)) {
        if (store.timers.size >= LIMITS.timers) break;
        if (!isTimerKey(key)) continue;
        const parsed = parseTimerEntry(entry, latest);
        store.timers.set(key, parsed.deadline);
        if (parsed.wake !== undefined) store.timerWakes.set(key, parsed.wake);
        if (parsed.player) store.friendTimers.add(key);
      }
    }
    for (const [key, deadline] of store.timers) {
      const running = `${key}.running`;
      if (deadline !== null || store.values.get(running) === true) store.values.set(running, deadline !== null);
    }
    store.advance(now);
    // What the clock alone changed needs no write: it is derived from the deadlines again.
    store.dirty = false;
    return store;
  }

  get state(): PanelState {
    return Object.fromEntries(this.values);
  }

  get timerRecord(): TimerRecord {
    const out: TimerRecord = {};
    for (const [key, deadline] of this.timers) {
      const wake = this.timerWakes.get(key);
      out[key] = wake !== undefined ? { deadline, wake, ...(this.friendTimers.has(key) ? { player: 'friend' as const } : {}) } : deadline;
    }
    return out;
  }

  get refused(): readonly Refusal[] {
    return this.refusals;
  }

  /** Whether something changed that has to be written. */
  takeDirty(): boolean {
    const dirty = this.dirty;
    this.dirty = false;
    return dirty;
  }

  private note(refusal: Refusal): void {
    this.refusals.push(refusal);
    if (this.refusals.length > MAX_REFUSALS) this.refusals.shift();
  }

  private bytes(): number {
    return jsonBytes(this.state) ?? Infinity;
  }

  /** The timer that owns `key`, if one does. */
  private owner(key: string): string | undefined {
    const dot = key.lastIndexOf('.');
    if (dot < 0 || !(TIMER_FIELDS as readonly string[]).includes(key.slice(dot + 1))) return undefined;
    const owner = key.slice(0, dot);
    return this.timers.has(owner) || this.declaredTimers.has(owner) ? owner : undefined;
  }

  /** Drops what the current panel does not use. True when that made room. */
  private evict(): boolean {
    let removed = false;
    for (const [key, deadline] of this.timers) {
      if (deadline !== null || this.declaredTimers.has(key)) continue;
      this.timers.delete(key);
      this.timerWakes.delete(key);
      for (const field of TIMER_FIELDS) this.values.delete(`${key}.${field}`);
      removed = true;
    }
    for (const key of [...this.values.keys()]) {
      if (this.declaredKeys.has(key) || this.owner(key) !== undefined) continue;
      this.values.delete(key);
      removed = true;
    }
    this.dirty ||= removed;
    return removed;
  }

  /** Sets all of `entries` or none of them. True when the state changed. */
  private apply(entries: ReadonlyArray<readonly [string, Scalar]>): boolean {
    for (let attempt = 0; ; attempt++) {
      const before = new Map(this.values);
      for (const [key, value] of entries) this.values.set(key, value);
      let error: string;
      if (this.values.size > LIMITS.state_keys) error = `the state is full: it holds at most ${LIMITS.state_keys} keys`;
      else if (this.bytes() > LIMITS.state_bytes) error = `the state is full: as JSON it may be at most ${LIMITS.state_bytes} bytes`;
      else {
        const changed = entries.some(([key, value]) => before.get(key) !== value);
        this.dirty ||= changed;
        return changed;
      }
      this.values = before;
      if (attempt > 0 || !this.evict()) throw new Refused(error);
    }
  }

  /** The agent's own write (`panel_set_state`): all of them or none, and no key of a timer. Gives why not. */
  setValues(entries: Readonly<Record<string, unknown>>): { error: string } | { changed: boolean } {
    const checked: Array<[string, Scalar]> = [];
    for (const [key, value] of Object.entries(entries)) {
      if (!isStateKey(key)) return { error: `"${prefix(sanitizeText(key), 64)}" is not a state key: lower-case words of a-z, 0-9 and _ joined by dots, at most 4 words and ${LIMITS.key_chars} characters` };
      const owner = this.owner(key);
      if (owner !== undefined) return { error: `"${key}" belongs to the timer "${owner}"; only timer actions change it` };
      if (!isScalar(value)) return { error: `${key}: must be a number, a text, true or false` };
      const clean = typeof value === 'string' ? sanitizeText(value) : value;
      if (typeof clean === 'string' && clean.length > LIMITS.state_string_chars) {
        return { error: `${key}: a state text may be at most ${LIMITS.state_string_chars} characters` };
      }
      checked.push([key, clean]);
    }
    try {
      return { changed: this.apply(checked) };
    } catch (error) {
      if (error instanceof Refused) return { error: error.message };
      throw error;
    }
  }

  private setTimer(key: string, running: boolean, remaining: number, total: number): void {
    this.apply([
      [`${key}.running`, running],
      [`${key}.remaining`, remaining],
      [`${key}.total`, total],
      [`${key}.done`, false],
    ]);
  }

  private ensureTimer(key: string): void {
    if (this.timers.has(key)) return;
    if (this.timers.size >= LIMITS.timers) this.evict();
    if (this.timers.size >= LIMITS.timers) throw new Refused(`there are ${LIMITS.timers} timers already, the most allowed; reuse one of their keys`);
    this.timers.set(key, null);
    this.dirty = true;
  }

  private finishTimer(key: string): void {
    const wake = this.timerWakes.get(key);
    if (wake !== undefined) {
      this.timerWakes.delete(key);
      this.finishedWakes.push({ key, wake, player: this.friendTimers.has(key) ? 'friend' : 'mine' });
    }
    if (this.timers.has(key)) this.timers.set(key, null);
    // Three keys that are there already: there is room.
    this.values.set(`${key}.running`, false);
    this.values.set(`${key}.remaining`, 0);
    this.values.set(`${key}.done`, true);
    this.dirty = true;
  }

  /** Drains wakes queued by timers that reached zero since the last call. */
  takeFinishedWakes(): Array<{ key: string; wake: string; player: PlayerSide }> {
    return this.finishedWakes.length === 0 ? [] : this.finishedWakes.splice(0);
  }

  /** Brings every running timer up to the clock. True when the state changed. */
  advance(now: number): boolean {
    let changed = false;
    for (const [key, deadline] of this.timers) {
      if (deadline === null) continue;
      const left = secondsLeft(deadline, now);
      if (left <= 0) {
        this.finishTimer(key);
        changed = true;
      } else if (this.values.get(`${key}.remaining`) !== left) {
        this.values.set(`${key}.remaining`, left);
        changed = true;
      }
    }
    return changed;
  }

  /** How many milliseconds until the next `remaining` changes; null when no timer runs. */
  nextTick(now: number): number | null {
    let next: number | null = null;
    for (const deadline of this.timers.values()) {
      if (deadline === null) continue;
      const ms = deadline - now;
      const wait = ms <= 0 ? 0 : ms % 1000 || 1000;
      next = Math.min(next ?? wait, wait);
    }
    return next === null ? null : Math.max(next, TICK_FLOOR_MS);
  }

  private setDefault(key: string, value: Scalar): boolean {
    if (typeof value === 'string' && value.length > LIMITS.state_string_chars) {
      throw new Refused(`the text is longer than ${LIMITS.state_string_chars} characters`);
    }
    const owner = this.owner(key);
    const timerDefault =
      (key.endsWith('.total') || key.endsWith('.remaining')) &&
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= LIMITS.timer_seconds;
    if (owner !== undefined && !timerDefault) {
      throw new Refused(
        `it belongs to the timer "${owner}"; only its total and remaining can have a default, a whole number of seconds from 0 to ${LIMITS.timer_seconds}`,
      );
    }
    return this.apply([[key, value]]);
  }

  /**
   * Sets each key that has no value yet, and notes which keys and timers the panel uses: when the
   * state is full, what no panel uses makes room. True when the state changed.
   */
  applyDefaults(defaults: ReadonlyMap<string, Scalar>, keys: ReadonlySet<string>, timers: ReadonlySet<string>, now: number): boolean {
    this.declaredKeys = keys;
    this.declaredTimers = timers;
    let changed = false;
    for (const [key, value] of defaults) {
      if (!isStateKey(key) || !isScalar(value) || this.values.has(key)) continue;
      try {
        if (this.setDefault(key, value)) changed = true;
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        const message = `the default for "${key}" was not set: ${error.message}`;
        if (!this.refusals.some((r) => r.message === message)) this.note({ at_ms: now, message });
      }
    }
    return changed;
  }

  private startTimer(key: string, action: Json, now: number): Ran {
    this.ensureTimer(key);
    if (this.timers.get(key) !== null) return { changed: false };
    let left = wholeSeconds(this.values.get(`${key}.remaining`));
    let total = wholeSeconds(this.values.get(`${key}.total`));
    const seconds = wholeSeconds(action.seconds);
    if (seconds && (left === undefined || left <= 0)) {
      total = seconds;
      left = seconds;
    } else if (left === undefined && total) left = total;
    if (!left) throw new Refused(`timer "${key}" has nothing to run: it is at zero or was never set; give timer.start "seconds", or reset it first`);
    this.setTimer(key, true, left, total !== undefined && total >= left ? total : left);
    this.timers.set(key, now + left * 1000);
    // Timers are started by presses only, so who is acting now is who started it.
    if (actingPlayer() === 'friend') this.friendTimers.add(key);
    else this.friendTimers.delete(key);
    if (typeof action.wake === 'string') {
      const wake = prefix(sanitizeText(action.wake), TIMER_WAKE_CHARS);
      if (wake.trim()) this.timerWakes.set(key, wake);
      else this.timerWakes.delete(key);
    } else {
      this.timerWakes.delete(key);
    }
    this.dirty = true;
    return { changed: true };
  }

  private pauseTimer(key: string, now: number): Ran {
    const deadline = this.timers.get(key);
    if (deadline === undefined || deadline === null) return { changed: false };
    const left = secondsLeft(deadline, now);
    if (left <= 0) {
      this.finishTimer(key);
      return { changed: true };
    }
    this.timers.set(key, null);
    this.apply([
      [`${key}.running`, false],
      [`${key}.remaining`, left],
    ]);
    this.dirty = true;
    return { changed: true };
  }

  private resetTimer(key: string, action: Json): Ran {
    this.ensureTimer(key);
    const total = wholeSeconds(action.seconds) || wholeSeconds(this.values.get(`${key}.total`)) || 0;
    this.setTimer(key, false, total, total);
    this.timers.set(key, null);
    this.timerWakes.delete(key);
    this.dirty = true;
    return { changed: true };
  }

  private runTimer(action: Json, now: number): Ran {
    const key = action.key;
    if (typeof key !== 'string' || !isTimerKey(key)) throw new Refused('the action has no valid timer key');
    if (action.kind === 'timer.start') return this.startTimer(key, action, now);
    if (action.kind === 'timer.pause') return this.pauseTimer(key, now);
    return this.resetTimer(key, action);
  }

  private nextValue(action: Json, key: string): Scalar {
    if (action.kind === 'state.toggle') return !truthy(this.values.get(key));
    const value = action.value;
    if (action.kind === 'state.set') {
      if (!isScalar(value) || (typeof value === 'string' && value.length > LIMITS.state_string_chars)) {
        throw new Refused('the value is not a number, a short text, true or false');
      }
      return value;
    }
    if (typeof value !== 'number') throw new Refused('the value to add is not a number');
    const before = this.values.get(key);
    let sum = (typeof before === 'number' ? before : 0) + value;
    if (typeof action.max === 'number') sum = Math.min(sum, action.max);
    if (typeof action.min === 'number') sum = Math.max(sum, action.min);
    if (!Number.isFinite(sum)) throw new Refused('the result is not a number that can be kept');
    return sum === 0 ? 0 : sum;
  }

  private runState(action: Json): Ran {
    const key = action.key;
    if (typeof key !== 'string' || !isStateKey(key)) throw new Refused('the action has no valid state key');
    const owner = this.owner(key);
    if (owner !== undefined) {
      throw new Refused(`"${key}" belongs to the timer "${owner}"; only timer.start, timer.pause and timer.reset change it`);
    }
    return { changed: this.apply([[key, this.nextValue(action, key)]]) };
  }

  private askPrompt(action: Json, now: number): Ran {
    const raw = typeof action.text === 'string' ? action.text : '';
    const text = prefix(sanitizeText(raw, true), LIMITS.prompt_chars);
    if (text.trim() === '') throw new Refused('the prompt has no text');
    if (this.lastPrompt !== null && now - this.lastPrompt < PROMPT_INTERVAL_MS) {
      throw new Refused('a prompt was sent less than 2 seconds ago; wait a moment');
    }
    return { changed: false, effect: { kind: 'prompt', text } };
  }

  private askInvoke(action: Json): Ran {
    const op = WORLD_OPS.find((o) => o === action.op);
    if (!op) throw new Refused(`the op is not one of ${WORLD_OPS.join(', ')}`);
    const args = action.args;
    if (!isObject(args)) throw new Refused('the args are not an object');
    if ((jsonBytes(args) ?? Infinity) > LIMITS.invoke_args_bytes) {
      throw new Refused(`the args are more than ${LIMITS.invoke_args_bytes} bytes as JSON`);
    }
    if (this.invokes >= MAX_INVOKES_IN_FLIGHT) throw new Refused('too many actions are still waiting for the page; try again in a moment');
    this.invokes += 1;
    return { changed: false, effect: { kind: 'world.invoke', op, args: structuredClone(args) } };
  }

  private run(action: Json, now: number): Ran {
    switch (action.kind) {
      case 'timer.start':
      case 'timer.pause':
      case 'timer.reset':
        return this.runTimer(action, now);
      case 'state.set':
      case 'state.add':
      case 'state.toggle':
        return this.runState(action);
      case 'prompt':
        return this.askPrompt(action, now);
      case 'world.invoke':
        return this.askInvoke(action);
      case 'agent.cancel':
        return { changed: false, effect: { kind: 'agent.cancel' } };
      default:
        throw new Refused('the action is of a kind this page does not know');
    }
  }

  /** What a toggle or a slider puts into the key it is bound to. */
  private controlValue(spec: ControlSpec, value: unknown): Scalar {
    if (spec.type === 'toggle') {
      if (typeof value !== 'boolean') throw new Refused('a toggle takes true or false');
      return value;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Refused('a slider takes a number');
    const { min, max, step } = spec;
    if (typeof min !== 'number' || typeof max !== 'number' || typeof step !== 'number' || !(step > 0 && min < max)) {
      throw new Refused('the slider has no valid range');
    }
    const clamped = Math.min(max, Math.max(min, value));
    const stepped = Math.min(max, min + Math.floor((clamped - min) / step + 0.5) * step);
    // Twelve significant digits, so that 0.1 + 0.2 reads 0.3.
    const rounded = Number(stepped.toPrecision(12));
    return rounded === 0 ? 0 : rounded;
  }

  private press(widget: string, node: string, value: unknown, actions: ReadonlyMap<string, ControlSpec>, now: number, out: Dispatch): void {
    this.inputTimes = this.inputTimes.filter((at) => now - at < 1000);
    if (this.inputTimes.length >= MAX_INPUTS_PER_SECOND) throw new Refused('too many inputs in one second; this one was ignored');
    this.inputTimes.push(now);

    const spec = actions.get(`${widget}/${node}`);
    if (!spec) throw new Refused(`there is no control "${node}" in widget "${widget}" of the current panel`);
    if (spec.type === 'toggle' || spec.type === 'slider') {
      const next = this.controlValue(spec, value);
      const bind = spec.bind;
      if (typeof bind !== 'string' || !isStateKey(bind)) throw new Refused(`the ${spec.type} is bound to no valid state key`);
      const owner = this.owner(bind);
      if (owner !== undefined) throw new Refused(`"${bind}" belongs to the timer "${owner}"; a ${spec.type} cannot change it`);
      out.changed = this.apply([[bind, next]]);
    } else if (spec.type !== 'button') throw new Refused('that node is not a control');
    if (!isObject(spec.action)) return;
    const ran = this.run(spec.action, now);
    out.changed ||= ran.changed;
    if (ran.effect) out.effect = { effect: ran.effect, origin: { widget, node, kind: ran.effect.kind } };
  }

  /** The press of a button, a toggle or a slider let go. */
  dispatch(widget: string, node: string, value: unknown, actions: ReadonlyMap<string, ControlSpec>, now: number): Dispatch {
    const out: Dispatch = { error: null, changed: false };
    if (!isId(widget) || !isId(node)) {
      this.note({ at_ms: now, message: 'an input without a valid widget and node id was ignored' });
      out.error = 'The input names no control.';
      return out;
    }
    try {
      this.press(widget, node, value, actions, now, out);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      const action = actions.get(`${widget}/${node}`)?.action;
      const kind = isObject(action) && typeof action.kind === 'string' ? { kind: action.kind } : {};
      this.note({ at_ms: now, widget, node, ...kind, message: error.message });
      out.error = error.message;
    }
    return out;
  }

  /** What became of the effect of a press: `failure` says why it failed, null that it did not. */
  finish(origin: Origin, failure: string | null, now: number): void {
    if (origin.kind === 'world.invoke') this.invokes = Math.max(0, this.invokes - 1);
    if (failure === null) {
      if (origin.kind === 'prompt') this.lastPrompt = now;
      return;
    }
    const message = prefix(sanitizeText(failure), 200) || 'failed';
    this.note({ at_ms: now, widget: origin.widget, node: origin.node, kind: origin.kind, message });
  }
}
