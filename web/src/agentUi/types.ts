/**
 * The agent panel as the bridge sends it: `protocol/agent-ui.md` (normative). The bridge checks a
 * document strictly before it sends it; the readers here check again, tolerantly, so that a bad frame
 * can never make the page throw or allocate without bound. The same limits exist in
 * `bridge/crates/agent-ui/`; `protocol/agent-ui-vectors.json` compares the two.
 */

export const PANEL_VERSION = 1;
/** Logical pixels across the panel. */
export const PANEL_WIDTH = 1024;

export const MAX_WIDGETS = 8;
export const MAX_NODES = 64;
export const MAX_DEPTH = 12;
export const MAX_CHILDREN = 16;
export const MAX_WIDGET_TEXT = 2000;
export const MAX_TEXT = 500;
export const MAX_TITLE = 60;
export const MAX_ROWS = 8;
export const MAX_ROW_WIDGETS = 4;
export const MAX_STATE_KEYS = 256;
export const MAX_ERRORS = 16;
export const MAX_PERMISSION_OPTIONS = 8;
export const MAX_DETAIL_LINES = 8;
export const MAX_DETAIL_CHARS = 200;
export const MAX_ACTIVITY = 120;
export const MAX_CHANGES = 32;
export const MAX_PROVIDERS = 32;
export const MAX_MODEL_OPTIONS = 256;
export const MAX_EFFORT_OPTIONS = 16;
export const MAX_CONFIG_VALUE_CHARS = 160;
export const MAX_CONFIG_NAME_CHARS = 80;

export type Tone = 'ink' | 'muted' | 'live' | 'warn' | 'danger';
export type Format = 'text' | 'integer' | 'decimal1' | 'percent' | 'duration';
export type Scalar = number | string | boolean;
export type PanelState = Readonly<Record<string, Scalar>>;
export type Justify = 'start' | 'center' | 'between' | 'end';
export type CrossAlign = 'start' | 'center' | 'end' | 'stretch';
export type TextAlign = 'start' | 'center' | 'end';
export type TextStyleName = 'body' | 'title' | 'label' | 'display';
export type ButtonTone = 'default' | 'primary' | 'danger';

export type ActionKind =
  | 'timer.start'
  | 'timer.pause'
  | 'timer.reset'
  | 'state.set'
  | 'state.add'
  | 'state.toggle'
  | 'prompt'
  | 'world.invoke'
  | 'agent.cancel';

/** What a control does. The client never runs it and never sends it, so it keeps the kind alone. */
export interface PanelAction {
  kind: ActionKind;
}

interface Sizing {
  /** 0–8: share of the spare room along the parent's direction. */
  grow?: number;
  /** 8–1000 logical pixels. */
  width?: number;
  height?: number;
}

export interface ContainerNode extends Sizing {
  type: 'column' | 'row';
  children: PanelNode[];
  gap: number;
  padding: number;
  justify: Justify;
  align: CrossAlign;
}
export interface SpacerNode extends Sizing {
  type: 'spacer';
  /** Without it the spacer takes the spare room. */
  size?: number;
}
export interface DividerNode extends Sizing {
  type: 'divider';
}
export interface LabelNode extends Sizing {
  type: 'label';
  text: string;
}
export interface TextNode extends Sizing {
  type: 'text';
  text?: string;
  bind?: string;
  format: Format;
  style: TextStyleName;
  tone: Tone;
  align: TextAlign;
  lines: number;
}
export interface ValueNode extends Sizing {
  type: 'value';
  text?: string;
  bind?: string;
  format: Format;
  style: 'display' | 'title';
  tone: Tone;
  align: TextAlign;
}
export interface StatusNode extends Sizing {
  type: 'status';
  bind: string;
  on: Tone;
  off: Tone;
  on_text: string;
  off_text: string;
}
export interface BadgeNode extends Sizing {
  type: 'badge';
  text?: string;
  bind?: string;
  format: Format;
  tone: Tone;
}
export interface ProgressNode extends Sizing {
  type: 'progress';
  bind: string;
  max: number | { bind: string };
  tone: Tone;
}
export interface ButtonNode extends Sizing {
  type: 'button';
  id: string;
  label: string;
  tone: ButtonTone;
  action?: PanelAction;
}
export interface ToggleNode extends Sizing {
  type: 'toggle';
  id: string;
  bind: string;
  label: string;
  action?: PanelAction;
}
export interface SliderNode extends Sizing {
  type: 'slider';
  id: string;
  bind: string;
  min: number;
  max: number;
  step: number;
  label: string;
  format: Format;
  action?: PanelAction;
}

export type ControlNode = ButtonNode | ToggleNode | SliderNode;
export type PanelNode =
  | ContainerNode
  | SpacerNode
  | DividerNode
  | LabelNode
  | TextNode
  | ValueNode
  | StatusNode
  | BadgeNode
  | ProgressNode
  | ControlNode;

export interface PanelWidget {
  id: string;
  title?: string;
  root: PanelNode;
}

export interface PanelDoc {
  version: 1;
  revision: number;
  title: string;
  layout: { gap: number; padding: number; rows: string[][] };
  widgets: PanelWidget[];
}

export type AgentStatus = 'starting' | 'idle' | 'working' | 'waiting-permission' | 'error' | 'stopped';
export type PermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface Permission {
  id: string;
  title: string;
  kind: string;
  detail: string[];
  options: Array<{ id: string; name: string; kind: PermissionOptionKind }>;
}

export type ProviderTransport = 'stdio' | 'relay' | 'ws' | 'http';

export interface ProviderInfo {
  id: string;
  name: string;
  transport: ProviderTransport;
}

export interface ProvidersState {
  active: string | null;
  providers: ProviderInfo[];
}

export interface ConfigChoice {
  value: string;
  name: string;
  /** What choosing it does, in a few words. */
  note?: string;
}

export interface AgentConfigSelector {
  current: string;
  options: ConfigChoice[];
}

export interface HostedAgent {
  name: string;
  status: AgentStatus;
  /** Configured provider id, when hosted via `config.json` providers. */
  provider_id?: string;
  activity?: string;
  error?: { code: string; message: string };
  permission?: Permission;
  /** The agent's own permission mode, as it calls it. */
  mode?: string;
  /** Selectable ACP model options, when exposed by the agent. */
  model?: AgentConfigSelector;
  /** Selectable ACP effort / thought level options, when exposed by the agent. */
  effort?: AgentConfigSelector;
  /**
   * The agent's permission modes, by its own ids and names, and the one its owner chose for it. Where this is
   * there, it is what the player chooses among, and `auto_approve` is not used.
   */
  permissions?: AgentConfigSelector;
  /** Why the agent is not in the mode chosen for it, and asks every time: it has no such mode, or did not take it. */
  permission_note?: string;
  /** Of a bridge without `permissions`: the player has switched auto-approve on, and what the agent asks is allowed without asking them. */
  auto_approve?: true;
  /** The player is to confirm that auto-approve, or the mode of `title`, goes on. `title` is the host's own question. */
  confirm?: { id: string; kind: 'auto_approve'; title?: string };
  /** The player stopped this conversation; queued prompts and wakes wait until it is resumed. */
  paused?: true;
}

export interface Change {
  label: string;
  changes: Array<{ kind: 'added' | 'updated' | 'removed'; what: 'widget' | 'layout' | 'other'; id?: string }>;
}

const ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,3}$/;
const TONES: readonly Tone[] = ['ink', 'muted', 'live', 'warn', 'danger'];
const FORMATS: readonly Format[] = ['text', 'integer', 'decimal1', 'percent', 'duration'];
const ACTIONS: readonly ActionKind[] = [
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
const STATUSES: readonly AgentStatus[] = ['starting', 'idle', 'working', 'waiting-permission', 'error', 'stopped'];
const OPTION_KINDS: readonly PermissionOptionKind[] = ['allow_once', 'allow_always', 'reject_once', 'reject_always'];
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PROVIDER_TRANSPORTS: readonly ProviderTransport[] = ['stdio', 'relay', 'ws', 'http'];

// The characters §3 has the bridge remove: controls, zero-width and bidirectional controls.
const STRIP_KEEP_NEWLINE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const STRIP = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Plain text of at most `max` characters, without the characters that could hide or reorder it. */
export function cleanText(raw: unknown, max = MAX_TEXT, keepNewlines = false): string {
  if (typeof raw !== 'string') return '';
  // Cut first: a huge string is not scanned whole.
  const cut = raw.length > max * 4 ? raw.slice(0, max * 4) : raw;
  return cut.replace(keepNewlines ? STRIP_KEEP_NEWLINE : STRIP, '').slice(0, max);
}

function num(v: unknown, lo: number, hi: number, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
}

function optNum(v: unknown, lo: number, hi: number): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function key(v: unknown): string | undefined {
  return typeof v === 'string' && v.length <= 64 && KEY_RE.test(v) ? v : undefined;
}

function action(v: unknown): PanelAction | undefined {
  if (!isObj(v) || typeof v.kind !== 'string' || !(ACTIONS as readonly string[]).includes(v.kind)) return undefined;
  return { kind: v.kind as ActionKind };
}

/** What one widget may still use up. */
interface Budget {
  nodes: number;
  text: number;
  ids: Set<string>;
}

function text(budget: Budget, raw: unknown, max = MAX_TEXT, keepNewlines = false): string {
  const s = cleanText(raw, Math.min(max, budget.text), keepNewlines);
  budget.text -= s.length;
  return s;
}

function controlId(budget: Budget, raw: unknown): string | null {
  if (typeof raw !== 'string' || !ID_RE.test(raw) || budget.ids.has(raw)) return null;
  budget.ids.add(raw);
  return raw;
}

function sizing<T extends Sizing>(node: T, raw: Obj): T {
  const grow = optNum(raw.grow, 0, 8);
  const width = optNum(raw.width, 8, 1000);
  const height = optNum(raw.height, 8, 1000);
  if (grow !== undefined) node.grow = grow;
  if (width !== undefined) node.width = width;
  if (height !== undefined) node.height = height;
  return node;
}

/** Either the node's own words or the state key it shows; with neither, empty words. */
function textOrBind(budget: Budget, raw: Obj, keepNewlines: boolean): { text?: string; bind?: string } {
  const bind = key(raw.bind);
  if (bind !== undefined && typeof raw.text !== 'string') return { bind };
  return { text: text(budget, raw.text, MAX_TEXT, keepNewlines) };
}

function readNode(raw: unknown, depth: number, budget: Budget): PanelNode | null {
  if (!isObj(raw) || depth > MAX_DEPTH || budget.nodes <= 0) return null;
  const type = raw.type;
  if (typeof type !== 'string') return null;
  budget.nodes -= 1;
  switch (type) {
    case 'column':
    case 'row': {
      const children: PanelNode[] = [];
      const list = Array.isArray(raw.children) ? raw.children : [];
      const count = Math.min(list.length, MAX_CHILDREN);
      for (let i = 0; i < count; i++) {
        const child = readNode(list[i], depth + 1, budget);
        if (child) children.push(child);
      }
      return sizing<ContainerNode>(
        {
          type,
          children,
          gap: num(raw.gap, 0, 64, 12),
          padding: num(raw.padding, 0, 64, 0),
          justify: oneOf<Justify>(raw.justify, ['start', 'center', 'between', 'end'], 'start'),
          align: oneOf<CrossAlign>(raw.align, ['start', 'center', 'end', 'stretch'], type === 'column' ? 'stretch' : 'center'),
        },
        raw,
      );
    }
    case 'spacer': {
      const node = sizing<SpacerNode>({ type }, raw);
      const size = optNum(raw.size, 0, 256);
      if (size !== undefined) node.size = size;
      return node;
    }
    case 'divider':
      return sizing<DividerNode>({ type }, raw);
    case 'label':
      return sizing<LabelNode>({ type, text: text(budget, raw.text) }, raw);
    case 'text':
      return sizing<TextNode>(
        {
          type,
          ...textOrBind(budget, raw, true),
          format: oneOf(raw.format, FORMATS, 'text'),
          style: oneOf<TextStyleName>(raw.style, ['body', 'title', 'label', 'display'], 'body'),
          tone: oneOf(raw.tone, TONES, 'ink'),
          align: oneOf<TextAlign>(raw.align, ['start', 'center', 'end'], 'start'),
          lines: Math.round(num(raw.lines, 1, 8, 3)),
        },
        raw,
      );
    case 'value':
      return sizing<ValueNode>(
        {
          type,
          ...textOrBind(budget, raw, false),
          format: oneOf(raw.format, FORMATS, 'text'),
          style: oneOf<'display' | 'title'>(raw.style, ['display', 'title'], 'display'),
          tone: oneOf(raw.tone, TONES, 'ink'),
          align: oneOf<TextAlign>(raw.align, ['start', 'center', 'end'], 'start'),
        },
        raw,
      );
    case 'status': {
      const bind = key(raw.bind);
      if (bind === undefined) return null;
      return sizing<StatusNode>(
        {
          type,
          bind,
          on: oneOf(raw.on, TONES, 'live'),
          off: oneOf(raw.off, TONES, 'muted'),
          on_text: typeof raw.on_text === 'string' ? text(budget, raw.on_text) : 'on',
          off_text: typeof raw.off_text === 'string' ? text(budget, raw.off_text) : 'off',
        },
        raw,
      );
    }
    case 'badge':
      return sizing<BadgeNode>(
        { type, ...textOrBind(budget, raw, false), format: oneOf(raw.format, FORMATS, 'text'), tone: oneOf(raw.tone, TONES, 'ink') },
        raw,
      );
    case 'progress': {
      const bind = key(raw.bind);
      if (bind === undefined) return null;
      const maxKey = isObj(raw.max) ? key(raw.max.bind) : undefined;
      const max = maxKey !== undefined ? { bind: maxKey } : typeof raw.max === 'number' && Number.isFinite(raw.max) ? raw.max : 1;
      return sizing<ProgressNode>({ type, bind, max, tone: oneOf(raw.tone, TONES, 'ink') }, raw);
    }
    case 'button': {
      const id = controlId(budget, raw.id);
      if (id === null) return null;
      const node = sizing<ButtonNode>(
        { type, id, label: text(budget, raw.label, 40), tone: oneOf<ButtonTone>(raw.tone, ['default', 'primary', 'danger'], 'default') },
        raw,
      );
      const act = action(raw.action);
      if (act) node.action = act;
      return node;
    }
    case 'toggle': {
      const bind = key(raw.bind);
      if (bind === undefined) return null;
      const id = controlId(budget, raw.id);
      if (id === null) return null;
      const node = sizing<ToggleNode>({ type, id, bind, label: text(budget, raw.label, 60) }, raw);
      const act = action(raw.action);
      if (act) node.action = act;
      return node;
    }
    case 'slider': {
      const bind = key(raw.bind);
      const { min, max, step } = raw;
      if (bind === undefined) return null;
      if (typeof min !== 'number' || typeof max !== 'number' || typeof step !== 'number') return null;
      if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(step) || !(min < max) || !(step > 0)) return null;
      const id = controlId(budget, raw.id);
      if (id === null) return null;
      const node = sizing<SliderNode>(
        { type, id, bind, min, max, step, label: text(budget, raw.label, 60), format: oneOf(raw.format, FORMATS, 'text') },
        raw,
      );
      const act = action(raw.action);
      if (act) node.action = act;
      return node;
    }
    default:
      // `table`, `list`, `image`, `icon` and whatever a later version adds: left out.
      return null;
  }
}

/**
 * The panel document of a `ui` frame, or null for none (also for one this version cannot show).
 * Never throws. A node it does not know, or one that breaks a rule, is dropped and the rest is kept.
 */
export function readPanel(raw: unknown): PanelDoc | null {
  try {
    if (!isObj(raw) || raw.version !== PANEL_VERSION || !Array.isArray(raw.widgets)) return null;
    const widgets: PanelWidget[] = [];
    const seen = new Set<string>();
    const count = Math.min(raw.widgets.length, MAX_WIDGETS * 4);
    for (let i = 0; i < count && widgets.length < MAX_WIDGETS; i++) {
      const w: unknown = raw.widgets[i];
      if (!isObj(w) || typeof w.id !== 'string' || !ID_RE.test(w.id) || seen.has(w.id)) continue;
      const budget: Budget = { nodes: MAX_NODES, text: MAX_WIDGET_TEXT, ids: new Set() };
      const title = cleanText(w.title, MAX_TITLE);
      const root = readNode(w.root, 1, budget);
      if (!root) continue;
      seen.add(w.id);
      widgets.push(title ? { id: w.id, title, root } : { id: w.id, root });
    }
    if (widgets.length === 0) return null;

    const layout = isObj(raw.layout) ? raw.layout : {};
    const rows: string[][] = [];
    const placed = new Set<string>();
    const rawRows = Array.isArray(layout.rows) ? layout.rows : [];
    for (let i = 0; i < rawRows.length && i < MAX_ROWS * 4 && rows.length < MAX_ROWS; i++) {
      const rawRow: unknown = rawRows[i];
      if (!Array.isArray(rawRow)) continue;
      const row: string[] = [];
      for (let j = 0; j < rawRow.length && j < MAX_ROW_WIDGETS * 4 && row.length < MAX_ROW_WIDGETS; j++) {
        const id: unknown = rawRow[j];
        if (typeof id !== 'string' || !seen.has(id) || placed.has(id)) continue;
        placed.add(id);
        row.push(id);
      }
      if (row.length > 0) rows.push(row);
    }
    // A widget no row names still shows, one per row, as the bridge composes it.
    for (const w of widgets) if (!placed.has(w.id)) rows.push([w.id]);

    return {
      version: PANEL_VERSION,
      revision: Math.floor(num(raw.revision, 0, Number.MAX_SAFE_INTEGER, 0)),
      title: cleanText(raw.title, MAX_TITLE) || 'agent panel',
      layout: { gap: num(layout.gap, 0, 64, 16), padding: num(layout.padding, 0, 64, 24), rows },
      widgets,
    };
  } catch {
    // Only something like a throwing getter gets here; a panel is not worth an exception.
    return null;
  }
}

/** The state of a `ui` frame: scalars under well-formed keys; everything else is left out. Never throws. */
export function readState(raw: unknown): PanelState {
  const out: Record<string, Scalar> = {};
  try {
    if (!isObj(raw)) return out;
    let kept = 0;
    let looked = 0;
    for (const k in raw) {
      if (++looked > MAX_STATE_KEYS * 4 || kept >= MAX_STATE_KEYS) break;
      if (!Object.prototype.hasOwnProperty.call(raw, k) || k.length > 64 || !KEY_RE.test(k)) continue;
      const v = raw[k];
      if (typeof v === 'number') {
        if (!Number.isFinite(v)) continue;
        out[k] = v;
      } else if (typeof v === 'boolean') out[k] = v;
      else if (typeof v === 'string') out[k] = cleanText(v, MAX_TEXT, true);
      else continue;
      kept += 1;
    }
  } catch {
    // As in readPanel.
  }
  return out;
}

/** The `errors` of a `ui` frame as lines to show. Never throws. */
export function readErrors(raw: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(raw)) return out;
  for (let i = 0; i < raw.length && out.length < MAX_ERRORS; i++) {
    const line = cleanText(raw[i], MAX_TEXT);
    if (line) out.push(line);
  }
  return out;
}

function readPermission(raw: unknown): Permission | undefined {
  if (!isObj(raw) || typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 200) return undefined;
  const detail: string[] = [];
  if (Array.isArray(raw.detail)) {
    for (let i = 0; i < raw.detail.length && detail.length < MAX_DETAIL_LINES; i++) {
      if (typeof raw.detail[i] === 'string') detail.push(cleanText(raw.detail[i], MAX_DETAIL_CHARS));
    }
  }
  const options: Permission['options'] = [];
  if (Array.isArray(raw.options)) {
    for (let i = 0; i < raw.options.length && options.length < MAX_PERMISSION_OPTIONS; i++) {
      const o: unknown = raw.options[i];
      if (!isObj(o) || typeof o.id !== 'string' || o.id.length === 0 || o.id.length > 200) continue;
      if (typeof o.kind !== 'string' || !(OPTION_KINDS as readonly string[]).includes(o.kind)) continue;
      options.push({ id: o.id, name: cleanText(o.name, 80) || o.kind.replace('_', ' '), kind: o.kind as PermissionOptionKind });
    }
  }
  return { id: raw.id, title: cleanText(raw.title, MAX_DETAIL_CHARS), kind: cleanText(raw.kind, 40), detail, options };
}

function readConfigSelector(raw: unknown, maxOptions: number): AgentConfigSelector | undefined {
  if (!isObj(raw) || typeof raw.current !== 'string' || !raw.current || raw.current.length > MAX_CONFIG_VALUE_CHARS) return undefined;
  if (!Array.isArray(raw.options)) return undefined;
  const options: ConfigChoice[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.options.length && options.length < maxOptions; i++) {
    const item: unknown = raw.options[i];
    if (!isObj(item) || typeof item.value !== 'string' || !item.value || item.value.length > MAX_CONFIG_VALUE_CHARS) continue;
    if (seen.has(item.value)) continue;
    seen.add(item.value);
    const name = cleanText(item.name, MAX_CONFIG_NAME_CHARS) || cleanText(item.value, MAX_CONFIG_NAME_CHARS);
    const note = cleanText(item.note, MAX_CONFIG_NAME_CHARS);
    options.push({ value: item.value, name, ...(note ? { note } : {}) });
  }
  if (options.length === 0) return undefined;
  return { current: raw.current, options };
}

/** Reads the `providers` event safely. Never throws. */
export function readProviders(raw: unknown): ProvidersState {
  const empty: ProvidersState = { active: null, providers: [] };
  try {
    if (!isObj(raw) || !Array.isArray(raw.providers)) return empty;
    const providers: ProviderInfo[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < raw.providers.length && providers.length < MAX_PROVIDERS; i++) {
      const p: unknown = raw.providers[i];
      if (!isObj(p) || typeof p.id !== 'string' || !PROVIDER_ID_RE.test(p.id) || seen.has(p.id)) continue;
      const transport = typeof p.transport === 'string' && (PROVIDER_TRANSPORTS as readonly string[]).includes(p.transport)
        ? (p.transport as ProviderTransport)
        : 'stdio';
      seen.add(p.id);
      providers.push({ id: p.id, name: cleanText(p.name, 24) || p.id, transport });
    }
    const active = typeof raw.active === 'string' && seen.has(raw.active) ? raw.active : null;
    return { active, providers };
  } catch {
    return empty;
  }
}

/** The agent of an `agent` frame, or null. Never throws. */
export function readAgent(raw: unknown): HostedAgent | null {
  try {
    if (!isObj(raw) || typeof raw.status !== 'string' || !(STATUSES as readonly string[]).includes(raw.status)) return null;
    const agent: HostedAgent = { name: cleanText(raw.name, MAX_TITLE) || 'Agent', status: raw.status as AgentStatus };
    if (typeof raw.provider_id === 'string' && PROVIDER_ID_RE.test(raw.provider_id)) agent.provider_id = raw.provider_id;
    const activity = cleanText(raw.activity, MAX_ACTIVITY);
    if (activity) agent.activity = activity;
    if (isObj(raw.error)) agent.error = { code: cleanText(raw.error.code, 60), message: cleanText(raw.error.message, MAX_TEXT) };
    const permission = readPermission(raw.permission);
    if (permission && agent.status === 'waiting-permission') agent.permission = permission;
    const mode = cleanText(raw.mode, 40);
    if (mode) agent.mode = mode;
    const model = readConfigSelector(raw.model, MAX_MODEL_OPTIONS);
    if (model) agent.model = model;
    const effort = readConfigSelector(raw.effort, MAX_EFFORT_OPTIONS);
    if (effort) agent.effort = effort;
    if (raw.auto_approve === true) agent.auto_approve = true;
    else if (isObj(raw.confirm) && raw.confirm.kind === 'auto_approve' && typeof raw.confirm.id === 'string' && raw.confirm.id !== '' && raw.confirm.id.length <= 200) {
      const title = cleanText(raw.confirm.title, MAX_TEXT);
      agent.confirm = { id: raw.confirm.id, kind: 'auto_approve', ...(title ? { title } : {}) };
    }
    const permissions = readConfigSelector(raw.permissions, MAX_EFFORT_OPTIONS);
    if (permissions) agent.permissions = permissions;
    const note = cleanText(raw.permission_note, 240);
    if (note) agent.permission_note = note;
    if (raw.paused === true) agent.paused = true;
    return agent;
  } catch {
    return null;
  }
}

/** The pending change of an `agent_change` frame, or null. Never throws. */
export function readChange(raw: unknown): Change | null {
  try {
    if (!isObj(raw)) return null;
    const changes: Change['changes'] = [];
    if (Array.isArray(raw.changes)) {
      for (let i = 0; i < raw.changes.length && changes.length < MAX_CHANGES; i++) {
        const c: unknown = raw.changes[i];
        if (!isObj(c)) continue;
        const kind = oneOf(c.kind, ['added', 'updated', 'removed'] as const, 'updated');
        const what = oneOf(c.what, ['widget', 'layout', 'other'] as const, 'other');
        changes.push(typeof c.id === 'string' ? { kind, what, id: cleanText(c.id, 64) } : { kind, what });
      }
    }
    return { label: cleanText(raw.label, MAX_DETAIL_CHARS) || 'The agent changed the panel', changes };
  } catch {
    return null;
  }
}

/** What stands for a value that is missing, or is not a number under a numeric format. */
export const NO_VALUE = '—';

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** A state value as the panel shows it, by §3 `format`. The bridge has the same function; the vectors compare them. */
export function formatValue(value: unknown, format: Format | (string & {}) = 'text'): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return NO_VALUE;
    // `+ 0` turns a negative zero into zero.
    switch (format) {
      case 'integer':
        return String(Math.round(value) + 0);
      case 'decimal1': {
        const text = value.toFixed(1);
        return text === '-0.0' ? '0.0' : text;
      }
      case 'percent':
        return `${Math.round(value * 100) + 0}%`;
      case 'duration': {
        const total = Math.max(0, Math.ceil(value));
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
      }
      default:
        // `text`, and a format this version does not know: at most 3 decimals.
        return String(Math.round(value * 1000) / 1000 + 0);
    }
  }
  if (format === 'integer' || format === 'decimal1' || format === 'percent' || format === 'duration') return NO_VALUE;
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return NO_VALUE;
}
