/**
 * The agent UI contract (protocol/agent-ui.md) as code: limits, patterns, text cleaning, value
 * formats and the validators for a widget file and the layout file.
 *
 * Everything here reads untrusted JSON written by an AI agent. The validators never throw, refuse
 * unknown properties, and say for each refusal which file and path, what is wrong and what is
 * allowed. What they return is rebuilt from the checked values only, in a fixed property order, so
 * nothing unchecked reaches a client.
 */

/** Contract §6, plus the smaller bounds §1–§4 give. */
export const LIMITS = Object.freeze({
  widgets: 8,
  widget_nodes: 64,
  widget_depth: 12,
  widget_text_chars: 2000,
  children: 16,
  panel_actions: 16,
  file_bytes: 64 * 1024,
  document_bytes: 64 * 1024,
  state_bytes: 16 * 1024,
  state_keys: 256,
  state_string_chars: 500,
  timers: 8,
  timer_seconds: 86_400,
  text_chars: 500,
  title_chars: 60,
  button_label_chars: 40,
  control_label_chars: 60,
  prompt_chars: 1000,
  invoke_args_bytes: 8 * 1024,
  key_chars: 64,
  layout_rows: 8,
  layout_row_widgets: 4,
});

/** A widget id (the file name without `.json`) and a control's `id`. */
export const ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
/** A state key; also at most `LIMITS.key_chars` long. */
export const KEY_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,3}$/;
/** A timer key: a state key of at most 3 segments, short enough that `<key>.remaining` is a state key. */
export const TIMER_KEY_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,2}$/;
/** The state keys a timer owns, as suffixes of its key. */
export const TIMER_FIELDS = Object.freeze(['running', 'remaining', 'total', 'done']);
const TIMER_KEY_CHARS = LIMITS.key_chars - '.remaining'.length;

export const TONES = Object.freeze(['ink', 'muted', 'live', 'warn', 'danger']);
export const FORMATS = Object.freeze(['text', 'integer', 'decimal1', 'percent', 'duration']);
export const WORLD_OPS = Object.freeze(['play_sound', 'spawn', 'update', 'remove', 'say', 'rules_load', 'rules_unload']);
export const ACTION_KINDS = Object.freeze([
  'timer.start', 'timer.pause', 'timer.reset', 'state.set', 'state.add', 'state.toggle', 'prompt', 'world.invoke', 'agent.cancel',
]);
export const NODE_TYPES = Object.freeze([
  'column', 'row', 'spacer', 'divider', 'label', 'text', 'value', 'status', 'badge', 'progress', 'button', 'toggle', 'slider',
]);
const RESERVED_TYPES = ['table', 'list', 'image', 'icon', 'input', 'textinput', 'text_input'];
export const DEFAULT_PANEL_TITLE = 'agent panel';
export const MISSING = '\u2014';

const MAX_ERRORS = 24;

/**
 * @typedef {number | string | boolean} Scalar
 * @typedef {{ kind: string, [property: string]: any }} UiAction
 * @typedef {{ type: string, [property: string]: any }} UiNode
 * @typedef {{ id: string, title?: string, root: UiNode }} PanelWidget
 * @typedef {{ gap: number, padding: number, rows: string[][] }} PanelLayout
 * @typedef {{ version: 1, title: string, layout: PanelLayout, widgets: PanelWidget[] }} PanelDoc
 *   As sent, it also has `revision`, which the workspace adds.
 *
 * @typedef {object} ValidWidget
 * @property {true} ok
 * @property {PanelWidget} widget  Normalized: checked properties only, fixed order, text cleaned.
 * @property {Record<string, Scalar>} defaults
 * @property {UiNode[]} controls  The buttons, toggles and sliders, in document order.
 * @property {number} nodes
 * @property {number} actions  How many nodes declare an action.
 * @property {string[]} keys  Every state key the widget reads or writes, a timer's four included.
 * @property {string[]} timers  The timer keys its actions name.
 * @property {string[]} warnings
 *
 * @typedef {{ ok: false, errors: string[] }} Invalid
 *
 * @typedef {object} ValidLayout
 * @property {true} ok
 * @property {{ title?: string, gap: number, padding: number, rows: string[][] }} layout
 * @property {string[]} warnings
 */

// Built from escapes on purpose: none of these characters may appear in this file.
const STRIP = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2069\\ufeff]', 'g');
const STRIP_KEEP_NEWLINE = new RegExp('[\\u0000-\\u0009\\u000b-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2069\\ufeff]', 'g');

/**
 * Removes control characters, zero-width characters and bidirectional controls (contract §3).
 * @param {unknown} text  Anything but a string gives `''`.
 * @param {boolean} [keepNewlines]  Keep `\n`: only for the `text` of a `text` node and a prompt.
 * @returns {string}
 */
export function sanitizeText(text, keepNewlines = false) {
  if (typeof text !== 'string') return '';
  return text.replace(keepNewlines ? STRIP_KEEP_NEWLINE : STRIP, '');
}

/**
 * A state value as the panel shows it (contract §3, `format`). The web client repeats this; both
 * are tested from protocol/agent-ui-vectors.json.
 * @param {unknown} value
 * @param {string} [format]  An unknown one counts as `text`.
 * @returns {string}
 */
export function formatValue(value, format = 'text') {
  if (value === undefined || value === null) return MISSING;
  const numeric = format === 'integer' || format === 'decimal1' || format === 'percent' || format === 'duration';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return MISSING;
    if (format === 'integer') return String(Math.round(value) + 0);
    if (format === 'decimal1') {
      const text = value.toFixed(1);
      return text === '-0.0' ? '0.0' : text;
    }
    if (format === 'percent') return `${Math.round(value * 100) + 0}%`;
    if (format === 'duration') {
      const total = Math.max(0, Math.ceil(value));
      const s = total % 60;
      const m = Math.floor(total / 60) % 60;
      const h = Math.floor(total / 3600);
      const two = (/** @type {number} */ n) => String(n).padStart(2, '0');
      return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
    }
    return String(Math.round(value * 1000) / 1000 + 0);
  }
  if (numeric) return MISSING;
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return MISSING;
}

/** @param {unknown} value @returns {value is Scalar} */
export function isScalar(value) {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

/** @param {unknown} key @returns {key is string} */
export function isStateKey(key) {
  return typeof key === 'string' && key.length <= LIMITS.key_chars && KEY_PATTERN.test(key);
}

/** @param {unknown} key @returns {key is string} */
export function isTimerKey(key) {
  return typeof key === 'string' && key.length <= TIMER_KEY_CHARS && TIMER_KEY_PATTERN.test(key);
}

/** @param {string} text */
export function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

/** @param {unknown} v @returns {v is Record<string, unknown>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v */
function show(v) {
  if (v === undefined) return 'nothing';
  if (typeof v === 'string') return v.length > 40 ? `${JSON.stringify(sanitizeText(v.slice(0, 40)))}…` : JSON.stringify(sanitizeText(v));
  if (typeof v === 'number' || typeof v === 'boolean' || v === null) return String(v);
  return Array.isArray(v) ? 'a list' : 'an object';
}

/** @param {string} path @param {string} key */
const at = (path, key) => (path ? `${path}.${key}` : key);
const article = (/** @type {string} */ word) => (/^[aeiou]/.test(word) ? `an ${word}` : `a ${word}`);

/** Collects refusals for one file, and what a widget adds up to. */
class Check {
  /** @param {string} file */
  constructor(file) {
    this.file = file;
    /** @type {string[]} */
    this.errors = [];
    /** @type {string[]} */
    this.warnings = [];
    this.dropped = 0;
    this.nodes = 0;
    this.text = 0;
    this.actions = 0;
    /** @type {Set<string>} */
    this.ids = new Set();
    /** @type {UiNode[]} */
    this.controls = [];
    /** @type {Set<string>} */
    this.keys = new Set();
    /** @type {Set<string>} */
    this.timers = new Set();
    this.tooMany = false;
    this.tooMuchText = false;
  }

  /** @param {string} path @param {string} message */
  fail(path, message) {
    if (this.errors.length < MAX_ERRORS) this.errors.push(path ? `${this.file}: ${path}: ${message}` : `${this.file}: ${message}`);
    else this.dropped += 1;
  }

  /** @returns {string[]} */
  result() {
    return this.dropped > 0 ? [...this.errors, `${this.file}: and ${this.dropped} more`] : this.errors;
  }

  /**
   * Refuses the properties of `obj` that are not in `allowed`.
   * @param {Record<string, unknown>} obj @param {string} path @param {readonly string[]} allowed @param {string} what
   */
  known(obj, path, allowed, what) {
    for (const key of Object.keys(obj)) {
      if (allowed.includes(key)) continue;
      const name = /^[A-Za-z0-9_.-]{1,40}$/.test(key) ? key : '?';
      this.fail(path ? `${path}.${name}` : name, `unknown property (${what} may have: ${allowed.join(', ')})`);
    }
  }

  /**
   * @param {Record<string, unknown>} obj @param {string} key @param {string} path
   * @param {number} min @param {number} max @param {{ integer?: boolean, required?: boolean }} [opts]
   * @returns {number | undefined}
   */
  number(obj, key, path, min, max, opts = {}) {
    const v = own(obj, key);
    if (v === undefined) {
      if (opts.required) this.fail(at(path, key), `missing; give ${opts.integer ? 'a whole number' : 'a number'} from ${min} to ${max}`);
      return undefined;
    }
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max || (opts.integer && !Number.isInteger(v))) {
      this.fail(at(path, key), `must be ${opts.integer ? 'a whole number' : 'a number'} from ${min} to ${max}, got ${show(v)}`);
      return undefined;
    }
    return v;
  }

  /**
   * @param {Record<string, unknown>} obj @param {string} key @param {string} path @param {readonly string[]} allowed
   * @returns {string | undefined}
   */
  choice(obj, key, path, allowed) {
    const v = own(obj, key);
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || !allowed.includes(v)) {
      this.fail(at(path, key), `must be one of ${allowed.join(', ')}, got ${show(v)}`);
      return undefined;
    }
    return v;
  }

  /**
   * A text property: cleaned, at most `max` characters, counted towards the widget's text.
   * @param {Record<string, unknown>} obj @param {string} key @param {string} path @param {number} max
   * @param {{ required?: boolean, newlines?: boolean, count?: boolean, nonEmpty?: boolean }} [opts]
   * @returns {string | undefined}
   */
  string(obj, key, path, max, opts = {}) {
    const v = own(obj, key);
    if (v === undefined) {
      if (opts.required) this.fail(at(path, key), `missing; give a text of at most ${max} characters`);
      return undefined;
    }
    if (typeof v !== 'string') {
      this.fail(at(path, key), `must be a text of at most ${max} characters, got ${show(v)}`);
      return undefined;
    }
    const text = sanitizeText(v, opts.newlines === true);
    if (text.length > max) {
      this.fail(at(path, key), `is ${text.length} characters; at most ${max} are allowed`);
      return undefined;
    }
    if (opts.nonEmpty && text.trim() === '') {
      this.fail(at(path, key), 'must not be empty');
      return undefined;
    }
    if (opts.count !== false) {
      this.text += text.length;
      if (this.text > LIMITS.widget_text_chars && !this.tooMuchText) {
        this.tooMuchText = true;
        this.fail(path, `the widget's text adds up to more than ${LIMITS.widget_text_chars} characters; shorten it`);
      }
    }
    return text;
  }

  /**
   * @param {Record<string, unknown>} obj @param {string} key @param {string} path @param {boolean} required
   * @returns {string | undefined}
   */
  stateKey(obj, key, path, required) {
    const v = own(obj, key);
    if (v === undefined) {
      if (required) this.fail(at(path, key), 'missing; give a state key such as "score" or "timer.remaining"');
      return undefined;
    }
    if (!isStateKey(v)) {
      this.fail(at(path, key), `must be a state key: lower-case words of a-z, 0-9 and _ joined by dots, at most 4 words and ${LIMITS.key_chars} characters, such as "score.red"; got ${show(v)}`);
      return undefined;
    }
    this.keys.add(v);
    return v;
  }

  /** @param {Record<string, unknown>} obj @param {string} path @returns {string | undefined} */
  timerKey(obj, path) {
    const v = own(obj, 'key');
    if (!isTimerKey(v)) {
      this.fail(`${path}.key`, `${v === undefined ? 'missing' : `got ${show(v)}`}; a timer key is lower-case words of a-z, 0-9 and _ joined by dots, at most 3 words and ${TIMER_KEY_CHARS} characters, such as "timer"`);
      return undefined;
    }
    this.timers.add(v);
    for (const field of TIMER_FIELDS) this.keys.add(`${v}.${field}`);
    return v;
  }
}

/** @param {Record<string, unknown>} obj @param {string} key @returns {unknown} */
function own(obj, key) {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/** @param {UiNode | UiAction} out @param {string} key @param {unknown} value */
function put(out, key, value) {
  if (value !== undefined) out[key] = value;
}

const COMMON = ['grow', 'width', 'height'];
/** @type {Record<string, string[]>} */
const NODE_PROPS = {
  column: ['children', 'gap', 'padding', 'justify', 'align'],
  row: ['children', 'gap', 'padding', 'justify', 'align'],
  spacer: ['size'],
  divider: [],
  label: ['text'],
  text: ['text', 'bind', 'format', 'style', 'tone', 'align', 'lines'],
  value: ['text', 'bind', 'format', 'style', 'tone', 'align'],
  status: ['bind', 'on', 'off', 'on_text', 'off_text'],
  badge: ['text', 'bind', 'format', 'tone'],
  progress: ['bind', 'max', 'tone'],
  button: ['id', 'label', 'tone', 'action'],
  toggle: ['id', 'bind', 'label', 'action'],
  slider: ['id', 'bind', 'min', 'max', 'step', 'label', 'format', 'action'],
};
/** @type {Record<string, string[]>} */
const ACTION_PROPS = {
  'timer.start': ['key', 'seconds'],
  'timer.pause': ['key'],
  'timer.reset': ['key', 'seconds'],
  'state.set': ['key', 'value'],
  'state.add': ['key', 'value', 'min', 'max'],
  'state.toggle': ['key'],
  prompt: ['text'],
  'world.invoke': ['op', 'args'],
  'agent.cancel': [],
};

/**
 * @param {Check} c @param {unknown} raw @param {string} path
 * @returns {UiAction | undefined}
 */
function checkAction(c, raw, path) {
  if (!isObject(raw)) {
    c.fail(path, `must be an object with "kind", one of ${ACTION_KINDS.join(', ')}; got ${show(raw)}`);
    return undefined;
  }
  const kind = own(raw, 'kind');
  if (typeof kind !== 'string' || !ACTION_KINDS.includes(kind)) {
    c.fail(`${path}.kind`, `must be one of ${ACTION_KINDS.join(', ')}, got ${show(kind)}`);
    return undefined;
  }
  const before = c.errors.length + c.dropped;
  c.known(raw, path, ['kind', ...ACTION_PROPS[kind]], `${article(kind)} action`);
  /** @type {UiAction} */
  const out = { kind };
  if (kind === 'timer.start' || kind === 'timer.pause' || kind === 'timer.reset') {
    put(out, 'key', c.timerKey(raw, path));
    if (kind !== 'timer.pause') put(out, 'seconds', c.number(raw, 'seconds', path, 1, LIMITS.timer_seconds, { integer: true }));
  } else if (kind === 'state.set') {
    put(out, 'key', c.stateKey(raw, 'key', path, true));
    const value = own(raw, 'value');
    if (typeof value === 'string') put(out, 'value', c.string(raw, 'value', path, LIMITS.state_string_chars, { count: false }));
    else if (isScalar(value)) out.value = value;
    else c.fail(`${path}.value`, `must be a number, a text of at most ${LIMITS.state_string_chars} characters, true or false; got ${show(value)}`);
  } else if (kind === 'state.add') {
    put(out, 'key', c.stateKey(raw, 'key', path, true));
    const value = own(raw, 'value');
    if (typeof value === 'number' && Number.isFinite(value)) out.value = value;
    else c.fail(`${path}.value`, `must be a number (negative subtracts), got ${show(value)}`);
    for (const bound of ['min', 'max']) {
      const v = own(raw, bound);
      if (v === undefined) continue;
      if (typeof v === 'number' && Number.isFinite(v)) out[bound] = v;
      else c.fail(`${path}.${bound}`, `must be a number, got ${show(v)}`);
    }
    if (typeof out.min === 'number' && typeof out.max === 'number' && out.min > out.max) {
      c.fail(`${path}.min`, `is ${out.min}, above max ${out.max}; min must not be greater than max`);
    }
  } else if (kind === 'state.toggle') {
    put(out, 'key', c.stateKey(raw, 'key', path, true));
  } else if (kind === 'prompt') {
    put(out, 'text', c.string(raw, 'text', path, LIMITS.prompt_chars, { required: true, newlines: true, count: false, nonEmpty: true }));
  } else if (kind === 'world.invoke') {
    const op = own(raw, 'op');
    if (typeof op === 'string' && WORLD_OPS.includes(op)) out.op = op;
    else c.fail(`${path}.op`, `must be one of ${WORLD_OPS.join(', ')}, got ${show(op)}`);
    const args = own(raw, 'args');
    if (!isObject(args)) {
      c.fail(`${path}.args`, `must be an object: the arguments of the op, as the world_* tool takes them; got ${show(args)}`);
    } else {
      let json = '';
      try {
        json = JSON.stringify(args);
      } catch {
        json = '';
      }
      const bytes = utf8Bytes(json);
      if (json === '') c.fail(`${path}.args`, 'is nested too deeply to be sent');
      else if (bytes > LIMITS.invoke_args_bytes) c.fail(`${path}.args`, `is ${bytes} bytes as JSON; at most ${LIMITS.invoke_args_bytes} are allowed`);
      else out.args = JSON.parse(json);
    }
  }
  return c.errors.length + c.dropped === before ? out : undefined;
}

/**
 * @param {Check} c @param {unknown} raw @param {string} path @param {number} depth
 * @returns {UiNode | undefined}
 */
function checkNode(c, raw, path, depth) {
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
  const type = own(raw, 'type');
  if (typeof type !== 'string' || !NODE_TYPES.includes(type)) {
    if (typeof type === 'string' && RESERVED_TYPES.includes(type)) {
      c.fail(`${path}.type`, `"${type}" is reserved for later and not available in v1; use one of ${NODE_TYPES.join(', ')}`);
    } else {
      c.fail(`${path}.type`, `must be one of ${NODE_TYPES.join(', ')}, got ${show(type)}`);
    }
    return undefined;
  }
  const props = NODE_PROPS[type];
  const control = type === 'button' || type === 'toggle' || type === 'slider';
  c.known(raw, path, ['type', ...props, ...COMMON], article(type));
  /** @type {UiNode} */
  const out = { type };

  if (control) {
    const id = own(raw, 'id');
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
      c.fail(`${path}.id`, `${id === undefined ? `missing; ${article(type)} needs an id` : `got ${show(id)}`}: a lower-case letter, then up to 31 of a-z, 0-9, _ and -, such as "start"`);
    } else if (c.ids.has(id)) {
      c.fail(`${path}.id`, `"${id}" is used twice in this widget; every control needs its own id`);
    } else {
      c.ids.add(id);
      out.id = id;
    }
  }

  const hasText = props.includes('text') && own(raw, 'text') !== undefined;
  const hasBind = props.includes('bind') && own(raw, 'bind') !== undefined;
  if (type === 'text' || type === 'value' || type === 'badge') {
    if (hasText && hasBind) c.fail(path, 'has both "text" and "bind"; give one: "text" for fixed words, "bind" for a state value');
    else if (!hasText && !hasBind) c.fail(path, `${article(type)} needs "text" (fixed words) or "bind" (a state key)`);
  }

  if (type === 'column' || type === 'row') {
    const children = own(raw, 'children');
    if (!Array.isArray(children)) {
      c.fail(`${path}.children`, `${children === undefined ? 'missing' : `got ${show(children)}`}; give a list of at most ${LIMITS.children} nodes (it may be empty)`);
      out.children = [];
    } else if (children.length > LIMITS.children) {
      c.fail(`${path}.children`, `has ${children.length} nodes; at most ${LIMITS.children} are allowed: group some in a row or column`);
      out.children = [];
    } else if (children.length > 0 && depth >= LIMITS.widget_depth) {
      c.fail(`${path}.children`, `is nested more than ${LIMITS.widget_depth} deep; flatten the widget`);
      out.children = [];
    } else {
      /** @type {UiNode[]} */
      const list = [];
      for (let i = 0; i < children.length; i++) {
        const child = checkNode(c, children[i], `${path}.children[${i}]`, depth + 1);
        if (child) list.push(child);
        if (c.tooMany) break;
      }
      out.children = list;
    }
    put(out, 'gap', c.number(raw, 'gap', path, 0, 64));
    put(out, 'padding', c.number(raw, 'padding', path, 0, 64));
    put(out, 'justify', c.choice(raw, 'justify', path, ['start', 'center', 'between', 'end']));
    put(out, 'align', c.choice(raw, 'align', path, ['start', 'center', 'end', 'stretch']));
  } else if (type === 'spacer') {
    put(out, 'size', c.number(raw, 'size', path, 0, 256));
  } else if (type === 'label') {
    put(out, 'text', c.string(raw, 'text', path, LIMITS.text_chars, { required: true }));
  } else if (type === 'text' || type === 'value' || type === 'badge') {
    if (hasText) put(out, 'text', c.string(raw, 'text', path, LIMITS.text_chars, { newlines: type === 'text' }));
    if (hasBind) put(out, 'bind', c.stateKey(raw, 'bind', path, false));
    put(out, 'format', c.choice(raw, 'format', path, FORMATS));
    if (type === 'text') put(out, 'style', c.choice(raw, 'style', path, ['body', 'title', 'label', 'display']));
    if (type === 'value') put(out, 'style', c.choice(raw, 'style', path, ['display', 'title']));
    put(out, 'tone', c.choice(raw, 'tone', path, TONES));
    if (type !== 'badge') put(out, 'align', c.choice(raw, 'align', path, ['start', 'center', 'end']));
    if (type === 'text') put(out, 'lines', c.number(raw, 'lines', path, 1, 8, { integer: true }));
  } else if (type === 'status') {
    put(out, 'bind', c.stateKey(raw, 'bind', path, true));
    put(out, 'on', c.choice(raw, 'on', path, TONES));
    put(out, 'off', c.choice(raw, 'off', path, TONES));
    put(out, 'on_text', c.string(raw, 'on_text', path, LIMITS.text_chars));
    put(out, 'off_text', c.string(raw, 'off_text', path, LIMITS.text_chars));
  } else if (type === 'progress') {
    put(out, 'bind', c.stateKey(raw, 'bind', path, true));
    const max = own(raw, 'max');
    if (isObject(max)) {
      c.known(max, `${path}.max`, ['bind'], 'a bound max');
      const key = c.stateKey(max, 'bind', `${path}.max`, true);
      if (key) out.max = { bind: key };
    } else if (max !== undefined) {
      if (typeof max === 'number' && Number.isFinite(max) && max > 0) out.max = max;
      else c.fail(`${path}.max`, `must be a number above 0 or { "bind": state key }, got ${show(max)}`);
    }
    put(out, 'tone', c.choice(raw, 'tone', path, TONES));
  } else if (type === 'button') {
    put(out, 'label', c.string(raw, 'label', path, LIMITS.button_label_chars, { required: true }));
    put(out, 'tone', c.choice(raw, 'tone', path, ['default', 'primary', 'danger']));
    if (own(raw, 'action') === undefined) c.fail(`${path}.action`, `missing; a button needs an action: an object with "kind", one of ${ACTION_KINDS.join(', ')}`);
  } else if (type === 'toggle') {
    put(out, 'bind', c.stateKey(raw, 'bind', path, true));
    put(out, 'label', c.string(raw, 'label', path, LIMITS.control_label_chars));
  } else if (type === 'slider') {
    put(out, 'bind', c.stateKey(raw, 'bind', path, true));
    const min = c.number(raw, 'min', path, -1e9, 1e9, { required: true });
    const max = c.number(raw, 'max', path, -1e9, 1e9, { required: true });
    const step = own(raw, 'step');
    put(out, 'min', min);
    put(out, 'max', max);
    if (min !== undefined && max !== undefined && min >= max) c.fail(`${path}.min`, `is ${min}, not below max ${max}; min must be less than max`);
    if (typeof step === 'number' && Number.isFinite(step) && step > 0 && step <= 2e9) out.step = step;
    else c.fail(`${path}.step`, `${step === undefined ? 'missing' : `got ${show(step)}`}; give a number above 0, such as 1`);
    put(out, 'label', c.string(raw, 'label', path, LIMITS.control_label_chars));
    put(out, 'format', c.choice(raw, 'format', path, FORMATS));
  }

  if (control && own(raw, 'action') !== undefined) {
    const action = checkAction(c, own(raw, 'action'), `${path}.action`);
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

/** @param {unknown} json @returns {number}  Bytes as compact JSON; -1 if it cannot be written. */
function jsonBytes(json) {
  try {
    return utf8Bytes(JSON.stringify(json) ?? '');
  } catch {
    return -1;
  }
}

/**
 * Checks one widget file.
 * @param {string} id  The file name without `.json`.
 * @param {unknown} json  The parsed file.
 * @returns {ValidWidget | Invalid}
 */
export function validateWidget(id, json) {
  const file = `widgets/${typeof id === 'string' ? sanitizeText(id).slice(0, 64) : '?'}.json`;
  const c = new Check(file);
  try {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
      c.fail('', 'the file name must be <id>.json, where id is a lower-case letter and then up to 31 of a-z, 0-9, _ and -, such as timer.json');
      return { ok: false, errors: c.result() };
    }
    if (!isObject(json)) {
      c.fail('', `must be an object such as { "title": "…", "root": { "type": "column", "children": [] } }; got ${show(json)}`);
      return { ok: false, errors: c.result() };
    }
    const bytes = jsonBytes(json);
    if (bytes < 0 || bytes > LIMITS.file_bytes) {
      c.fail('', bytes < 0 ? 'is nested too deeply' : `is ${bytes} bytes; a widget file may be at most ${LIMITS.file_bytes}`);
      return { ok: false, errors: c.result() };
    }
    c.known(json, '', ['title', 'defaults', 'root'], 'a widget file');
    const title = c.string(json, 'title', '', LIMITS.title_chars, { count: false });

    /** @type {Record<string, Scalar>} */
    const defaults = {};
    const rawDefaults = own(json, 'defaults');
    if (rawDefaults !== undefined) {
      if (!isObject(rawDefaults)) {
        c.fail('defaults', `must be an object from state keys to values, such as { "score": 0 }; got ${show(rawDefaults)}`);
      } else if (Object.keys(rawDefaults).length > LIMITS.state_keys) {
        c.fail('defaults', `has ${Object.keys(rawDefaults).length} keys; the state holds at most ${LIMITS.state_keys}`);
      } else {
        for (const key of Object.keys(rawDefaults)) {
          const value = rawDefaults[key];
          if (!isStateKey(key)) {
            c.fail('defaults', `${show(key)} is not a state key: lower-case words of a-z, 0-9 and _ joined by dots, at most 4 words and ${LIMITS.key_chars} characters`);
          } else if (typeof value === 'string') {
            const text = sanitizeText(value);
            if (text.length > LIMITS.state_string_chars) c.fail(`defaults.${key}`, `is ${text.length} characters; a state text may be at most ${LIMITS.state_string_chars}`);
            else defaults[key] = text;
          } else if (isScalar(value)) {
            defaults[key] = value;
          } else {
            c.fail(`defaults.${key}`, `must be a number, a text, true or false; got ${show(value)}`);
          }
          c.keys.add(key);
        }
      }
    }

    /** @type {UiNode | undefined} */
    let root;
    if (own(json, 'root') === undefined) c.fail('root', 'missing; give the widget\'s top node, such as { "type": "column", "children": [] }');
    else root = checkNode(c, own(json, 'root'), 'root', 1);

    if (c.errors.length > 0 || !root) return { ok: false, errors: c.result() };
    /** @type {PanelWidget} */
    const widget = title === undefined ? { id, root } : { id, title, root };
    return {
      ok: true,
      widget,
      defaults,
      controls: c.controls,
      nodes: c.nodes,
      actions: c.actions,
      keys: [...c.keys],
      timers: [...c.timers],
      warnings: c.warnings,
    };
  } catch (e) {
    return { ok: false, errors: [`${file}: could not be checked (${e instanceof RangeError ? 'nested too deeply' : 'internal error'})`] };
  }
}

/**
 * Checks the layout file. Whether its ids name widgets is for `compose` to say.
 * @param {unknown} json  The parsed file.
 * @returns {ValidLayout | Invalid}
 */
export function validateLayout(json) {
  const c = new Check('layout.json');
  try {
    if (!isObject(json)) {
      c.fail('', `must be an object such as { "rows": [["timer", "score"]] }; got ${show(json)}`);
      return { ok: false, errors: c.result() };
    }
    const bytes = jsonBytes(json);
    if (bytes < 0 || bytes > LIMITS.file_bytes) {
      c.fail('', bytes < 0 ? 'is nested too deeply' : `is ${bytes} bytes; the layout file may be at most ${LIMITS.file_bytes}`);
      return { ok: false, errors: c.result() };
    }
    c.known(json, '', ['title', 'gap', 'padding', 'rows'], 'the layout file');
    const title = c.string(json, 'title', '', LIMITS.title_chars, { count: false });
    const gap = c.number(json, 'gap', '', 0, 64);
    const padding = c.number(json, 'padding', '', 0, 64);
    /** @type {string[][]} */
    const rows = [];
    const rawRows = own(json, 'rows');
    const shape = `a list of 1 to ${LIMITS.layout_rows} rows, each a list of 1 to ${LIMITS.layout_row_widgets} widget ids, such as [["timer", "score"], ["sounds"]]`;
    if (!Array.isArray(rawRows) || rawRows.length < 1 || rawRows.length > LIMITS.layout_rows) {
      c.fail('rows', `${rawRows === undefined ? 'missing' : Array.isArray(rawRows) ? `has ${rawRows.length} rows` : `got ${show(rawRows)}`}; give ${shape}`);
    } else {
      /** @type {Set<string>} */
      const seen = new Set();
      rawRows.forEach((row, r) => {
        if (!Array.isArray(row) || row.length < 1 || row.length > LIMITS.layout_row_widgets) {
          c.fail(`rows[${r}]`, `${Array.isArray(row) ? `has ${row.length} ids` : `got ${show(row)}`}; a row is a list of 1 to ${LIMITS.layout_row_widgets} widget ids`);
          return;
        }
        /** @type {string[]} */
        const ids = [];
        row.forEach((id, i) => {
          if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
            c.fail(`rows[${r}][${i}]`, `must be a widget id (the name of a file in widgets/ without .json), got ${show(id)}`);
          } else if (seen.has(id)) {
            c.fail(`rows[${r}][${i}]`, `"${id}" is named twice; a widget can be shown once`);
          } else {
            seen.add(id);
            ids.push(id);
          }
        });
        rows.push(ids);
      });
    }
    if (c.errors.length > 0) return { ok: false, errors: c.result() };
    /** @type {ValidLayout['layout']} */
    const layout = { gap: gap ?? 16, padding: padding ?? 24, rows };
    if (title !== undefined) layout.title = title;
    return { ok: true, layout, warnings: [] };
  } catch {
    return { ok: false, errors: ['layout.json: could not be checked (internal error)'] };
  }
}
