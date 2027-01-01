/**
 * Checks a widget file and a layout file that an agent wrote (`protocol/agent-ui.md`) with their schemas
 * (agentUi/panelSchema.ts), and what goes for the nodes of a widget together. Nothing here throws on what it is
 * given. Every refusal says which file and path, what is wrong and what is allowed.
 */
import type * as z from 'zod/mini';
import {
  ID_IS,
  ID_PATTERN,
  layoutFile,
  LIMITS,
  STATE_KEY_PATTERN,
  TIMER_KEY_PATTERN,
  widgetFile,
  type ControlNode,
  type Layout,
  type PanelNode,
  type PanelWidget,
  type Scalar,
} from '../../agentUi/panelSchema.ts';
import { cleanText } from '../../agentUi/types.ts';

/** The state keys a timer owns, as suffixes of its key. */
export const TIMER_FIELDS = ['running', 'remaining', 'total', 'done'] as const;

const MAX_ERRORS = 24;
/** Deeper nesting than this is refused, so that nothing here can overflow the stack. */
const MAX_JSON_DEPTH = 128;

export type Json = Record<string, unknown>;

/** A widget that passed. */
export interface ValidWidget {
  /** As it goes into the panel document. */
  widget: PanelWidget;
  defaults: Record<string, Scalar>;
  /** The buttons, toggles and sliders, in document order. */
  controls: ControlNode[];
  nodes: number;
  /** How many nodes declare an action. */
  actions: number;
  /** Every state key the widget reads or writes, a timer's four included. */
  keys: Set<string>;
  /** The timer keys its actions name. */
  timers: Set<string>;
}

export type Checked<T> = { ok: true; value: T } | { ok: false; errors: string[] };

export function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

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

export const isId = (id: string): boolean => ID_PATTERN.test(id);
export const isStateKey = (key: string): boolean => STATE_KEY_PATTERN.test(key);
export const isTimerKey = (key: string): boolean => TIMER_KEY_PATTERN.test(key);
export const isScalar = (v: unknown): v is Scalar => typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v);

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

/** `root.children[2].text` */
function pathText(path: readonly PropertyKey[]): string {
  return path.map((step, i) => (typeof step === 'number' ? `[${step}]` : `${i > 0 ? '.' : ''}${prefix(String(step), 64)}`)).join('');
}

/** Refuses `file` for each of these: where, and what is wrong there. */
function refused(file: string, problems: ReadonlyArray<readonly [path: string, message: string]>): { ok: false; errors: string[] } {
  const errors = problems.slice(0, MAX_ERRORS).map(([path, message]) => sanitizeText(path ? `${file}: ${path}: ${message}` : `${file}: ${message}`));
  if (problems.length > MAX_ERRORS) errors.push(`${file}: and ${problems.length - MAX_ERRORS} more`);
  return { ok: false, errors };
}

function check<T extends z.ZodMiniType>(file: string, schema: T, json: unknown): Checked<z.infer<T>> {
  const bytes = jsonBytes(json);
  if (bytes === null) return refused(file, [['', 'is nested too deeply']]);
  if (bytes > LIMITS.file_bytes) return refused(file, [['', `is ${bytes} bytes; a file may be at most ${LIMITS.file_bytes}`]]);
  const result = schema.safeParse(json);
  if (result.success) return { ok: true, value: result.data };
  return refused(file, result.error.issues.map((issue) => [pathText(issue.path), issue.message]));
}

function wordsOf(node: PanelNode): Array<string | undefined> {
  if ('text' in node) return [node.text];
  if ('label' in node) return [node.label];
  return node.type === 'status' ? [node.on_text, node.off_text] : [];
}

/** What the nodes of a widget add up to, and what is wrong with them together. */
class Sum {
  readonly controls: ControlNode[] = [];
  readonly keys = new Set<string>();
  readonly timers = new Set<string>();
  readonly problems: Array<[string, string]> = [];
  nodes = 0;
  actions = 0;
  private readonly ids = new Set<string>();
  private text = 0;

  constructor(root: PanelNode) {
    this.add(root, 'root', 1);
    if (this.nodes > LIMITS.widget_nodes) this.problems.push(['root', `has ${this.nodes} nodes, more than ${LIMITS.widget_nodes}; split the widget into two`]);
    if (this.text > LIMITS.widget_text_chars) {
      this.problems.push(['root', `the widget's text adds up to ${this.text} characters, more than ${LIMITS.widget_text_chars}; shorten it`]);
    }
  }

  private add(node: PanelNode, path: string, depth: number): void {
    this.nodes += 1;
    for (const words of wordsOf(node)) this.text += words?.length ?? 0;
    if ('bind' in node && node.bind !== undefined) this.keys.add(node.bind);
    if ('max' in node && typeof node.max === 'object') this.keys.add(node.max.bind);
    if ('id' in node) this.control(node, path);
    if (!('children' in node)) return;
    if (node.children.length > 0 && depth >= LIMITS.widget_depth) this.problems.push([path, `is nested more than ${LIMITS.widget_depth} deep; flatten the widget`]);
    else node.children.forEach((child, i) => this.add(child, `${path}.children[${i}]`, depth + 1));
  }

  private control(node: ControlNode, path: string): void {
    if (this.ids.has(node.id)) this.problems.push([`${path}.id`, `"${node.id}" is used twice in this widget; every control needs its own id`]);
    this.ids.add(node.id);
    this.controls.push(node);
    const action = node.action;
    if (!action) return;
    this.actions += 1;
    if (!('key' in action)) return;
    if (action.kind.startsWith('state.')) this.keys.add(action.key);
    else {
      this.timers.add(action.key);
      for (const field of TIMER_FIELDS) this.keys.add(`${action.key}.${field}`);
    }
  }
}

/** Checks one widget file. `id` is its name without `.json`. */
export function validateWidget(id: string, json: unknown): Checked<ValidWidget> {
  const file = `widgets/${prefix(id, 64)}.json`;
  if (!isId(id)) return refused(file, [['', `the file name must be <id>.json, where id is ${ID_IS}`]]);
  const checked = check(file, widgetFile, json);
  if (!checked.ok) return checked;
  const { root, defaults, ...title } = checked.value;
  const { problems, controls, nodes, actions, keys, timers } = new Sum(root);
  if (problems.length > 0) return refused(file, problems);
  for (const key of Object.keys(defaults)) keys.add(key);
  return { ok: true, value: { widget: { id, ...title, root }, defaults, controls, nodes, actions, keys, timers } };
}

/** Checks the layout file. Whether its ids name widgets is for the composer to say. */
export function validateLayout(json: unknown): Checked<Layout> {
  return check('layout.json', layoutFile, json);
}
