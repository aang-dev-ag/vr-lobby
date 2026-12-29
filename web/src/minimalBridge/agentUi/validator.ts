/**
 * The strict validators of a widget file and of the layout file (`protocol/agent-ui.md`). The input is
 * JSON an agent wrote: nothing here throws on it, unknown properties are refused, and every refusal
 * says which file and path, what is wrong and what is allowed. What passes is rebuilt from the checked
 * values only. The limits and the text cleaning are those the panel is read with (agentUi/types.ts).
 * Lengths are UTF-16 code units, which is what `length` counts.
 */
import {
  cleanText,
  MAX_CHILDREN,
  MAX_DEPTH,
  MAX_NODES,
  MAX_ROWS,
  MAX_ROW_WIDGETS,
  MAX_STATE_KEYS,
  MAX_TEXT,
  MAX_TITLE,
  MAX_WIDGET_TEXT,
  MAX_WIDGETS,
  type ActionKind,
  type Format,
  type Scalar,
  type Tone,
} from '../../agentUi/types.ts';

/** Contract §6, plus the smaller bounds §1–§4 give. */
export const LIMITS = {
  widgets: MAX_WIDGETS,
  widget_nodes: MAX_NODES,
  widget_depth: MAX_DEPTH,
  widget_text_chars: MAX_WIDGET_TEXT,
  children: MAX_CHILDREN,
  panel_actions: 16,
  file_bytes: 64 * 1024,
  document_bytes: 64 * 1024,
  state_bytes: 16 * 1024,
  state_keys: MAX_STATE_KEYS,
  state_string_chars: 500,
  timers: 8,
  timer_seconds: 86_400,
  text_chars: MAX_TEXT,
  title_chars: MAX_TITLE,
  button_label_chars: 40,
  control_label_chars: 60,
  prompt_chars: 1000,
  invoke_args_bytes: 8 * 1024,
  key_chars: 64,
  layout_rows: MAX_ROWS,
  layout_row_widgets: MAX_ROW_WIDGETS,
} as const;

/** Maximum UTF-16 length of the optional `wake` text on `timer.start`. */
export const TIMER_WAKE_CHARS = 500;

/** The state keys a timer owns, as suffixes of its key. */
export const TIMER_FIELDS = ['running', 'remaining', 'total', 'done'] as const;
/** So short that `<key>.remaining` is a state key. */
const TIMER_KEY_CHARS = LIMITS.key_chars - '.remaining'.length;

export const WORLD_OPS = ['play_sound', 'spawn', 'update', 'remove', 'say', 'rules_load', 'rules_unload'] as const;
export type WorldOp = (typeof WORLD_OPS)[number];

const TONES: readonly Tone[] = ['ink', 'muted', 'live', 'warn', 'danger'];
const FORMATS: readonly Format[] = ['text', 'integer', 'decimal1', 'percent', 'duration'];
const ACTION_KINDS: readonly ActionKind[] = [
  'timer.start',
  'timer.pause',
  'timer.reset',
  'state.set',
  'state.add',
  'state.toggle',
  'prompt',
  'world.invoke',
  'agent.cancel',
];
const RESERVED_TYPES = ['table', 'list', 'image', 'icon', 'input', 'textinput', 'text_input'];
const COMMON = ['grow', 'width', 'height'];
const NODE_PROPS = new Map<string, readonly string[]>([
  ['column', ['children', 'gap', 'padding', 'justify', 'align']],
  ['row', ['children', 'gap', 'padding', 'justify', 'align']],
  ['spacer', ['size']],
  ['divider', []],
  ['label', ['text']],
  ['text', ['text', 'bind', 'format', 'style', 'tone', 'align', 'lines']],
  ['value', ['text', 'bind', 'format', 'style', 'tone', 'align']],
  ['status', ['bind', 'on', 'off', 'on_text', 'off_text']],
  ['badge', ['text', 'bind', 'format', 'tone']],
  ['progress', ['bind', 'max', 'tone']],
  ['button', ['id', 'label', 'tone', 'action']],
  ['toggle', ['id', 'bind', 'label', 'action']],
  ['slider', ['id', 'bind', 'min', 'max', 'step', 'label', 'format', 'action']],
]);
const NODE_TYPES = [...NODE_PROPS.keys()];
const ACTION_PROPS: Readonly<Record<ActionKind, readonly string[]>> = {
  'timer.start': ['key', 'seconds', 'wake'],
  'timer.reset': ['key', 'seconds'],
  'timer.pause': ['key'],
  'state.toggle': ['key'],
  'state.set': ['key', 'value'],
  'state.add': ['key', 'value', 'min', 'max'],
  prompt: ['text'],
  'world.invoke': ['op', 'args'],
  'agent.cancel': [],
};
const MAX_ERRORS = 24;
/** Deeper nesting than this is refused, so that nothing here can overflow the stack. */
const MAX_JSON_DEPTH = 128;

export type Json = Record<string, unknown>;

/** A button, toggle or slider as checked: `{ type, id, bind?, action?, … }`. */
export type ControlSpec = Json;

/** A widget that passed. */
export interface ValidWidget {
  id: string;
  title?: string;
  /** `{ id, title?, root }`, as it goes into the panel document. */
  widget: Json;
  defaults: Map<string, Scalar>;
  /** The buttons, toggles and sliders, in document order. */
  controls: ControlSpec[];
  nodes: number;
  /** How many nodes declare an action. */
  actions: number;
  /** Every state key the widget reads or writes, a timer's four included. */
  keys: Set<string>;
  /** The timer keys its actions name. */
  timers: Set<string>;
}

export interface Layout {
  title?: string;
  gap: number;
  padding: number;
  rows: string[][];
}

export type Checked<T> = { ok: true; value: T } | { ok: false; errors: string[] };

export function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** An own property only: the input is not to reach `constructor` and its like. */
function own(obj: Json, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

const has = (obj: Json, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

/** Removes control, zero-width and bidirectional control characters (§3), without cutting. */
export function sanitizeText(text: string, keepNewlines = false): string {
  return cleanText(text, text.length, keepNewlines);
}

/** The longest start of `text` with at most `max` UTF-16 code units; never splits a character. */
export function prefix(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

export const isId = (id: string): boolean => /^[a-z][a-z0-9_-]{0,31}$/.test(id);

function isDotted(key: string, segments: number): boolean {
  const parts = key.split('.');
  return parts.length <= segments && parts.every((part) => /^[a-z][a-z0-9_]*$/.test(part));
}

/** A state key: lower-case words joined by dots, at most 4 words and 64 characters. */
export const isStateKey = (key: string): boolean => key.length <= LIMITS.key_chars && isDotted(key, 4);

/** A timer key: a state key of at most 3 words, short enough that `<key>.remaining` is one. */
export const isTimerKey = (key: string): boolean => key.length <= TIMER_KEY_CHARS && isDotted(key, 3);

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export const isScalar = (v: unknown): v is Scalar => typeof v === 'string' || typeof v === 'boolean' || finite(v);

/** True when `value` is nested more than [`MAX_JSON_DEPTH`] deep. Does not recurse. */
function tooDeep(value: unknown): boolean {
  const stack: Array<[unknown, number]> = [[value, 0]];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const [v, depth] = next;
    if (depth > MAX_JSON_DEPTH) return true;
    if (typeof v === 'object' && v !== null) for (const item of Object.values(v)) stack.push([item, depth + 1]);
  }
  return false;
}

const encoder = new TextEncoder();

/** The size of `value` as compact JSON in bytes; null when it is nested too deeply or is not JSON. */
export function jsonBytes(value: unknown): number | null {
  if (tooDeep(value)) return null;
  const text = JSON.stringify(value) as string | undefined;
  return text === undefined ? null : encoder.encode(text).length;
}

/** A copy as the JSON would read back: `-0` is `0`. The depth was checked before. */
function canonical(value: unknown): unknown {
  if (value === 0) return 0;
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, canonical(v)]));
  return value;
}

/** How a refused value is named in an error. */
function show(v: unknown): string {
  if (v === undefined) return 'nothing';
  if (typeof v === 'string') {
    const long = v.length > 40;
    const quoted = JSON.stringify(sanitizeText(long ? prefix(v, 40) : v));
    return long ? `${quoted}…` : quoted;
  }
  if (Array.isArray(v)) return 'a list';
  if (isObject(v)) return 'an object';
  return typeof v === 'number' || typeof v === 'boolean' ? String(v) : 'null';
}

const at = (path: string, key: string): string => (path ? `${path}.${key}` : key);
const article = (word: string): string => (/^[aeiou]/.test(word) ? `an ${word}` : `a ${word}`);

interface TextOptions {
  required?: boolean;
  newlines?: boolean;
  /** Not counted towards the widget's text. */
  uncounted?: boolean;
  nonEmpty?: boolean;
}

/** Collects refusals for one file, and what a widget adds up to. */
class Check {
  readonly errors: string[] = [];
  dropped = 0;
  nodes = 0;
  actions = 0;
  tooMany = false;
  private text = 0;
  private tooMuchText = false;
  readonly ids = new Set<string>();
  readonly controls: ControlSpec[] = [];
  readonly keys = new Set<string>();
  readonly timers = new Set<string>();

  constructor(private readonly file: string) {}

  fail(path: string, message: string): void {
    if (this.errors.length < MAX_ERRORS) this.errors.push(path ? `${this.file}: ${path}: ${message}` : `${this.file}: ${message}`);
    else this.dropped += 1;
  }

  get refused(): number {
    return this.errors.length + this.dropped;
  }

  refusal(): { ok: false; errors: string[] } {
    return { ok: false, errors: this.dropped > 0 ? [...this.errors, `${this.file}: and ${this.dropped} more`] : this.errors };
  }

  /** Refuses the properties of `obj` that are not in `allowed`. */
  known(obj: Json, path: string, allowed: readonly string[], what: string): void {
    for (const key of Object.keys(obj)) {
      if (allowed.includes(key)) continue;
      const name = /^[A-Za-z0-9_.-]{1,40}$/.test(key) ? key : '?';
      this.fail(at(path, name), `unknown property (${what} may have: ${allowed.join(', ')})`);
    }
  }

  number(obj: Json, key: string, path: string, min: number, max: number, opts: { integer?: boolean; required?: boolean } = {}): number | undefined {
    const what = opts.integer ? 'a whole number' : 'a number';
    if (!has(obj, key)) {
      if (opts.required) this.fail(at(path, key), `missing; give ${what} from ${min} to ${max}`);
      return undefined;
    }
    const v = obj[key];
    if (finite(v) && v >= min && v <= max && (!opts.integer || Number.isInteger(v))) return v === 0 ? 0 : v;
    this.fail(at(path, key), `must be ${what} from ${min} to ${max}, got ${show(v)}`);
    return undefined;
  }

  choice<T extends string>(obj: Json, key: string, path: string, allowed: readonly T[]): T | undefined {
    if (!has(obj, key)) return undefined;
    const v = obj[key];
    if (typeof v === 'string' && (allowed as readonly string[]).includes(v)) return v as T;
    this.fail(at(path, key), `must be one of ${allowed.join(', ')}, got ${show(v)}`);
    return undefined;
  }

  /** A text property: cleaned, at most `max` characters, counted towards the widget's text. */
  string(obj: Json, key: string, path: string, max: number, opts: TextOptions = {}): string | undefined {
    if (!has(obj, key)) {
      if (opts.required) this.fail(at(path, key), `missing; give a text of at most ${max} characters`);
      return undefined;
    }
    const raw = obj[key];
    if (typeof raw !== 'string') {
      this.fail(at(path, key), `must be a text of at most ${max} characters, got ${show(raw)}`);
      return undefined;
    }
    const text = sanitizeText(raw, opts.newlines);
    if (text.length > max) {
      this.fail(at(path, key), `is ${text.length} characters; at most ${max} are allowed`);
      return undefined;
    }
    if (opts.nonEmpty && text.trim() === '') {
      this.fail(at(path, key), 'must not be empty');
      return undefined;
    }
    if (!opts.uncounted) {
      this.text += text.length;
      if (this.text > LIMITS.widget_text_chars && !this.tooMuchText) {
        this.tooMuchText = true;
        this.fail(path, `the widget's text adds up to more than ${LIMITS.widget_text_chars} characters; shorten it`);
      }
    }
    return text;
  }

  stateKey(obj: Json, key: string, path: string, required: boolean): string | undefined {
    if (!has(obj, key)) {
      if (required) this.fail(at(path, key), 'missing; give a state key such as "score" or "timer.remaining"');
      return undefined;
    }
    const v = obj[key];
    if (typeof v === 'string' && isStateKey(v)) {
      this.keys.add(v);
      return v;
    }
    this.fail(
      at(path, key),
      `must be a state key: lower-case words of a-z, 0-9 and _ joined by dots, at most 4 words and ${LIMITS.key_chars} characters, such as "score.red"; got ${show(v)}`,
    );
    return undefined;
  }

  timerKey(obj: Json, path: string): string | undefined {
    const v = own(obj, 'key');
    if (typeof v === 'string' && isTimerKey(v)) {
      this.timers.add(v);
      for (const field of TIMER_FIELDS) this.keys.add(`${v}.${field}`);
      return v;
    }
    const got = v === undefined ? 'missing' : `got ${show(v)}`;
    this.fail(
      `${path}.key`,
      `${got}; a timer key is lower-case words of a-z, 0-9 and _ joined by dots, at most 3 words and ${TIMER_KEY_CHARS} characters, such as "timer"`,
    );
    return undefined;
  }
}

function put(out: Json, key: string, value: unknown): void {
  if (value !== undefined) out[key] = value;
}

function timerAction(c: Check, raw: Json, path: string, kind: ActionKind, out: Json): void {
  put(out, 'key', c.timerKey(raw, path));
  if (kind !== 'timer.pause') put(out, 'seconds', c.number(raw, 'seconds', path, 1, LIMITS.timer_seconds, { integer: true }));
  if (kind === 'timer.start') put(out, 'wake', c.string(raw, 'wake', path, TIMER_WAKE_CHARS, { uncounted: true, nonEmpty: true }));
}

function stateSetAction(c: Check, raw: Json, path: string, out: Json): void {
  put(out, 'key', c.stateKey(raw, 'key', path, true));
  const value = own(raw, 'value');
  if (typeof value === 'string') put(out, 'value', c.string(raw, 'value', path, LIMITS.state_string_chars, { uncounted: true }));
  else if (isScalar(value)) out.value = canonical(value);
  else c.fail(`${path}.value`, `must be a number, a text of at most ${LIMITS.state_string_chars} characters, true or false; got ${show(value)}`);
}

function stateAddAction(c: Check, raw: Json, path: string, out: Json): void {
  put(out, 'key', c.stateKey(raw, 'key', path, true));
  const value = own(raw, 'value');
  if (finite(value)) out.value = canonical(value);
  else c.fail(`${path}.value`, `must be a number (negative subtracts), got ${show(value)}`);
  for (const bound of ['min', 'max']) {
    if (!has(raw, bound)) continue;
    if (finite(raw[bound])) out[bound] = canonical(raw[bound]);
    else c.fail(`${path}.${bound}`, `must be a number, got ${show(raw[bound])}`);
  }
  const { min, max } = out;
  if (finite(min) && finite(max) && min > max) c.fail(`${path}.min`, `is ${min}, above max ${max}; min must not be greater than max`);
}

function invokeAction(c: Check, raw: Json, path: string, out: Json): void {
  const op = own(raw, 'op');
  if (typeof op === 'string' && (WORLD_OPS as readonly string[]).includes(op)) out.op = op;
  else c.fail(`${path}.op`, `must be one of ${WORLD_OPS.join(', ')}, got ${show(op)}`);
  const args = own(raw, 'args');
  if (!isObject(args)) {
    c.fail(`${path}.args`, `must be an object: the arguments of the op, as the world_* tool takes them; got ${show(args)}`);
    return;
  }
  const bytes = jsonBytes(args);
  if (bytes === null) c.fail(`${path}.args`, 'is nested too deeply to be sent');
  else if (bytes > LIMITS.invoke_args_bytes) c.fail(`${path}.args`, `is ${bytes} bytes as JSON; at most ${LIMITS.invoke_args_bytes} are allowed`);
  else out.args = canonical(args);
}

function checkAction(c: Check, raw: unknown, path: string): Json | undefined {
  if (!isObject(raw)) {
    c.fail(path, `must be an object with "kind", one of ${ACTION_KINDS.join(', ')}; got ${show(raw)}`);
    return undefined;
  }
  const kind = ACTION_KINDS.find((k) => k === own(raw, 'kind'));
  if (kind === undefined) {
    c.fail(`${path}.kind`, `must be one of ${ACTION_KINDS.join(', ')}, got ${show(own(raw, 'kind'))}`);
    return undefined;
  }
  const before = c.refused;
  c.known(raw, path, ['kind', ...ACTION_PROPS[kind]], `${article(kind)} action`);
  const out: Json = { kind };
  switch (kind) {
    case 'timer.start':
    case 'timer.pause':
    case 'timer.reset':
      timerAction(c, raw, path, kind, out);
      break;
    case 'state.set':
      stateSetAction(c, raw, path, out);
      break;
    case 'state.add':
      stateAddAction(c, raw, path, out);
      break;
    case 'state.toggle':
      put(out, 'key', c.stateKey(raw, 'key', path, true));
      break;
    case 'prompt':
      put(out, 'text', c.string(raw, 'text', path, LIMITS.prompt_chars, { required: true, newlines: true, uncounted: true, nonEmpty: true }));
      break;
    case 'world.invoke':
      invokeAction(c, raw, path, out);
      break;
    case 'agent.cancel':
      break;
  }
  return c.refused === before ? out : undefined;
}

function controlId(c: Check, raw: Json, path: string, kind: string, out: Json): void {
  const id = own(raw, 'id');
  if (typeof id === 'string' && isId(id)) {
    if (c.ids.has(id)) c.fail(`${path}.id`, `"${id}" is used twice in this widget; every control needs its own id`);
    else {
      c.ids.add(id);
      out.id = id;
    }
    return;
  }
  const got = id === undefined ? `missing; ${article(kind)} needs an id` : `got ${show(id)}`;
  c.fail(`${path}.id`, `${got}: a lower-case letter, then up to 31 of a-z, 0-9, _ and -, such as "start"`);
}

function containerNode(c: Check, raw: Json, path: string, depth: number, out: Json): void {
  const childrenPath = `${path}.children`;
  const children = own(raw, 'children');
  const list: Json[] = [];
  if (!Array.isArray(children)) {
    const got = children === undefined ? 'missing' : `got ${show(children)}`;
    c.fail(childrenPath, `${got}; give a list of at most ${LIMITS.children} nodes (it may be empty)`);
  } else if (children.length > LIMITS.children) {
    c.fail(childrenPath, `has ${children.length} nodes; at most ${LIMITS.children} are allowed: group some in a row or column`);
  } else if (children.length > 0 && depth >= LIMITS.widget_depth) {
    c.fail(childrenPath, `is nested more than ${LIMITS.widget_depth} deep; flatten the widget`);
  } else {
    for (let i = 0; i < children.length && !c.tooMany; i++) {
      const child = checkNode(c, children[i], `${childrenPath}[${i}]`, depth + 1);
      if (child) list.push(child);
    }
  }
  out.children = list;
  put(out, 'gap', c.number(raw, 'gap', path, 0, 64));
  put(out, 'padding', c.number(raw, 'padding', path, 0, 64));
  put(out, 'justify', c.choice(raw, 'justify', path, ['start', 'center', 'between', 'end']));
  put(out, 'align', c.choice(raw, 'align', path, ['start', 'center', 'end', 'stretch']));
}

/** `text`, `value` and `badge`. */
function wordsNode(c: Check, raw: Json, path: string, kind: string, out: Json): void {
  if (has(raw, 'text')) put(out, 'text', c.string(raw, 'text', path, LIMITS.text_chars, { newlines: kind === 'text' }));
  if (has(raw, 'bind')) put(out, 'bind', c.stateKey(raw, 'bind', path, false));
  put(out, 'format', c.choice(raw, 'format', path, FORMATS));
  if (kind === 'text') put(out, 'style', c.choice(raw, 'style', path, ['body', 'title', 'label', 'display']));
  if (kind === 'value') put(out, 'style', c.choice(raw, 'style', path, ['display', 'title']));
  put(out, 'tone', c.choice(raw, 'tone', path, TONES));
  if (kind !== 'badge') put(out, 'align', c.choice(raw, 'align', path, ['start', 'center', 'end']));
  if (kind === 'text') put(out, 'lines', c.number(raw, 'lines', path, 1, 8, { integer: true }));
}

function statusNode(c: Check, raw: Json, path: string, out: Json): void {
  put(out, 'bind', c.stateKey(raw, 'bind', path, true));
  put(out, 'on', c.choice(raw, 'on', path, TONES));
  put(out, 'off', c.choice(raw, 'off', path, TONES));
  put(out, 'on_text', c.string(raw, 'on_text', path, LIMITS.text_chars));
  put(out, 'off_text', c.string(raw, 'off_text', path, LIMITS.text_chars));
}

function progressNode(c: Check, raw: Json, path: string, out: Json): void {
  put(out, 'bind', c.stateKey(raw, 'bind', path, true));
  if (has(raw, 'max')) {
    const max = raw.max;
    if (isObject(max)) {
      const maxPath = `${path}.max`;
      c.known(max, maxPath, ['bind'], 'a bound max');
      const bind = c.stateKey(max, 'bind', maxPath, true);
      if (bind !== undefined) out.max = { bind };
    } else if (finite(max) && max > 0) out.max = max;
    else c.fail(`${path}.max`, `must be a number above 0 or { "bind": state key }, got ${show(max)}`);
  }
  put(out, 'tone', c.choice(raw, 'tone', path, TONES));
}

function buttonNode(c: Check, raw: Json, path: string, out: Json): void {
  put(out, 'label', c.string(raw, 'label', path, LIMITS.button_label_chars, { required: true }));
  put(out, 'tone', c.choice(raw, 'tone', path, ['default', 'primary', 'danger']));
  if (!has(raw, 'action')) {
    c.fail(`${path}.action`, `missing; a button needs an action: an object with "kind", one of ${ACTION_KINDS.join(', ')}`);
  }
}

function toggleNode(c: Check, raw: Json, path: string, out: Json): void {
  put(out, 'bind', c.stateKey(raw, 'bind', path, true));
  put(out, 'label', c.string(raw, 'label', path, LIMITS.control_label_chars));
}

function sliderNode(c: Check, raw: Json, path: string, out: Json): void {
  put(out, 'bind', c.stateKey(raw, 'bind', path, true));
  const min = c.number(raw, 'min', path, -1e9, 1e9, { required: true });
  const max = c.number(raw, 'max', path, -1e9, 1e9, { required: true });
  put(out, 'min', min);
  put(out, 'max', max);
  if (min !== undefined && max !== undefined && min >= max) c.fail(`${path}.min`, `is ${min}, not below max ${max}; min must be less than max`);
  const step = own(raw, 'step');
  if (finite(step) && step > 0 && step <= 2e9) out.step = step;
  else {
    const got = step === undefined ? 'missing' : `got ${show(step)}`;
    c.fail(`${path}.step`, `${got}; give a number above 0, such as 1`);
  }
  put(out, 'label', c.string(raw, 'label', path, LIMITS.control_label_chars));
  put(out, 'format', c.choice(raw, 'format', path, FORMATS));
}

/** What the kind itself has, after `type` and before the sizes. */
function nodeBody(c: Check, raw: Json, path: string, depth: number, kind: string, out: Json): void {
  switch (kind) {
    case 'column':
    case 'row':
      containerNode(c, raw, path, depth, out);
      break;
    case 'spacer':
      put(out, 'size', c.number(raw, 'size', path, 0, 256));
      break;
    case 'label':
      put(out, 'text', c.string(raw, 'text', path, LIMITS.text_chars, { required: true }));
      break;
    case 'text':
    case 'value':
    case 'badge':
      wordsNode(c, raw, path, kind, out);
      break;
    case 'status':
      statusNode(c, raw, path, out);
      break;
    case 'progress':
      progressNode(c, raw, path, out);
      break;
    case 'button':
      buttonNode(c, raw, path, out);
      break;
    case 'toggle':
      toggleNode(c, raw, path, out);
      break;
    case 'slider':
      sliderNode(c, raw, path, out);
      break;
  }
}

function nodeKind(c: Check, raw: Json, path: string): string | undefined {
  const type = own(raw, 'type');
  if (typeof type === 'string' && NODE_PROPS.has(type)) return type;
  if (typeof type === 'string' && RESERVED_TYPES.includes(type)) {
    c.fail(`${path}.type`, `"${type}" is reserved for later and not available in v1; use one of ${NODE_TYPES.join(', ')}`);
  } else c.fail(`${path}.type`, `must be one of ${NODE_TYPES.join(', ')}, got ${show(type)}`);
  return undefined;
}

function checkNode(c: Check, raw: unknown, path: string, depth: number): Json | undefined {
  if (!isObject(raw)) {
    c.fail(path, `must be a node: an object with "type", one of ${NODE_TYPES.join(', ')}; got ${show(raw)}`);
    return undefined;
  }
  c.nodes += 1;
  if (c.nodes > LIMITS.widget_nodes) {
    if (!c.tooMany) c.fail(path, `the widget has more than ${LIMITS.widget_nodes} nodes; split it into two widgets`);
    c.tooMany = true;
    return undefined;
  }
  const kind = nodeKind(c, raw, path);
  if (kind === undefined) return undefined;
  const props = NODE_PROPS.get(kind)!;
  const control = kind === 'button' || kind === 'toggle' || kind === 'slider';
  c.known(raw, path, ['type', ...props, ...COMMON], article(kind));
  const out: Json = { type: kind };
  if (control) controlId(c, raw, path, kind, out);

  if (kind === 'text' || kind === 'value' || kind === 'badge') {
    if (has(raw, 'text') && has(raw, 'bind')) {
      c.fail(path, 'has both "text" and "bind"; give one: "text" for fixed words, "bind" for a state value');
    } else if (!has(raw, 'text') && !has(raw, 'bind')) {
      c.fail(path, `${article(kind)} needs "text" (fixed words) or "bind" (a state key)`);
    }
  }
  nodeBody(c, raw, path, depth, kind, out);

  if (control && has(raw, 'action')) {
    const action = checkAction(c, raw.action, `${path}.action`);
    if (action) {
      out.action = action;
      c.actions += 1;
    }
  }
  put(out, 'grow', c.number(raw, 'grow', path, 0, 8));
  put(out, 'width', c.number(raw, 'width', path, 8, 1000));
  put(out, 'height', c.number(raw, 'height', path, 8, 1000));
  if (control) c.controls.push(out);
  return out;
}

/** Whether the file is JSON that may be looked into at all; refuses it otherwise. */
function fits(c: Check, json: unknown, what: string): boolean {
  const bytes = jsonBytes(json);
  if (bytes === null) c.fail('', 'is nested too deeply');
  else if (bytes > LIMITS.file_bytes) c.fail('', `is ${bytes} bytes; ${what} may be at most ${LIMITS.file_bytes}`);
  else return true;
  return false;
}

function checkDefault(c: Check, key: string, value: unknown, defaults: Map<string, Scalar>): void {
  if (!isStateKey(key)) {
    c.fail('defaults', `${show(key)} is not a state key: lower-case words of a-z, 0-9 and _ joined by dots, at most 4 words and ${LIMITS.key_chars} characters`);
  } else if (typeof value === 'string') {
    const text = sanitizeText(value);
    if (text.length > LIMITS.state_string_chars) {
      c.fail(`defaults.${key}`, `is ${text.length} characters; a state text may be at most ${LIMITS.state_string_chars}`);
    } else defaults.set(key, text);
  } else if (isScalar(value)) {
    defaults.set(key, value === 0 ? 0 : value);
  } else {
    c.fail(`defaults.${key}`, `must be a number, a text, true or false; got ${show(value)}`);
  }
  c.keys.add(key);
}

function checkDefaults(c: Check, obj: Json): Map<string, Scalar> {
  const defaults = new Map<string, Scalar>();
  if (!has(obj, 'defaults')) return defaults;
  const raw = obj.defaults;
  if (!isObject(raw)) {
    c.fail('defaults', `must be an object from state keys to values, such as { "score": 0 }; got ${show(raw)}`);
  } else if (Object.keys(raw).length > LIMITS.state_keys) {
    c.fail('defaults', `has ${Object.keys(raw).length} keys; the state holds at most ${LIMITS.state_keys}`);
  } else {
    for (const [key, value] of Object.entries(raw)) checkDefault(c, key, value, defaults);
  }
  return defaults;
}

/** Checks one widget file. `id` is its name without `.json`. */
export function validateWidget(id: string, json: unknown): Checked<ValidWidget> {
  const c = new Check(`widgets/${prefix(sanitizeText(id), 64)}.json`);
  if (!isId(id)) {
    c.fail('', 'the file name must be <id>.json, where id is a lower-case letter and then up to 31 of a-z, 0-9, _ and -, such as timer.json');
    return c.refusal();
  }
  if (!isObject(json)) {
    c.fail('', `must be an object such as { "title": "…", "root": { "type": "column", "children": [] } }; got ${show(json)}`);
    return c.refusal();
  }
  if (!fits(c, json, 'a widget file')) return c.refusal();
  c.known(json, '', ['title', 'defaults', 'root'], 'a widget file');
  const title = c.string(json, 'title', '', LIMITS.title_chars, { uncounted: true });
  const defaults = checkDefaults(c, json);
  let root: Json | undefined;
  if (has(json, 'root')) root = checkNode(c, json.root, 'root', 1);
  else c.fail('root', 'missing; give the widget\'s top node, such as { "type": "column", "children": [] }');
  if (!root || c.errors.length > 0) return c.refusal();
  const titled = title === undefined ? {} : { title };
  return {
    ok: true,
    value: {
      id,
      ...titled,
      widget: { id, ...titled, root },
      defaults,
      controls: c.controls,
      nodes: c.nodes,
      actions: c.actions,
      keys: c.keys,
      timers: c.timers,
    },
  };
}

function layoutRow(c: Check, row: unknown, r: number, seen: Set<string>): string[] | undefined {
  const path = `rows[${r}]`;
  if (!Array.isArray(row) || row.length === 0 || row.length > LIMITS.layout_row_widgets) {
    const got = Array.isArray(row) ? `has ${row.length} ids` : `got ${show(row)}`;
    c.fail(path, `${got}; a row is a list of 1 to ${LIMITS.layout_row_widgets} widget ids`);
    return undefined;
  }
  const ids: string[] = [];
  row.forEach((id: unknown, i) => {
    if (typeof id !== 'string' || !isId(id)) {
      c.fail(`${path}[${i}]`, `must be a widget id (the name of a file in widgets/ without .json), got ${show(id)}`);
    } else if (seen.has(id)) {
      c.fail(`${path}[${i}]`, `"${id}" is named twice; a widget can be shown once`);
    } else {
      seen.add(id);
      ids.push(id);
    }
  });
  return ids;
}

function layoutRows(c: Check, obj: Json): string[][] {
  const raw = own(obj, 'rows');
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > LIMITS.layout_rows) {
    const got = raw === undefined ? 'missing' : Array.isArray(raw) ? `has ${raw.length} rows` : `got ${show(raw)}`;
    c.fail(
      'rows',
      `${got}; give a list of 1 to ${LIMITS.layout_rows} rows, each a list of 1 to ${LIMITS.layout_row_widgets} widget ids, such as [["timer", "score"], ["sounds"]]`,
    );
    return [];
  }
  const seen = new Set<string>();
  const rows: string[][] = [];
  raw.forEach((row: unknown, r) => {
    const ids = layoutRow(c, row, r, seen);
    if (ids) rows.push(ids);
  });
  return rows;
}

/** Checks the layout file. Whether its ids name widgets is for the composer to say. */
export function validateLayout(json: unknown): Checked<Layout> {
  const c = new Check('layout.json');
  if (!isObject(json)) {
    c.fail('', `must be an object such as { "rows": [["timer", "score"]] }; got ${show(json)}`);
    return c.refusal();
  }
  if (!fits(c, json, 'the layout file')) return c.refusal();
  c.known(json, '', ['title', 'gap', 'padding', 'rows'], 'the layout file');
  const title = c.string(json, 'title', '', LIMITS.title_chars, { uncounted: true });
  const gap = c.number(json, 'gap', '', 0, 64);
  const padding = c.number(json, 'padding', '', 0, 64);
  const rows = layoutRows(c, json);
  if (c.errors.length > 0) return c.refusal();
  return { ok: true, value: { ...(title === undefined ? {} : { title }), gap: gap ?? 16, padding: padding ?? 24, rows } };
}
