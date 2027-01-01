/**
 * From the documents of a panel to one panel document (`protocol/agent-ui.md` §1, §2, §6). Pure: the
 * same files and the same cache give the same result.
 *
 * A file that is invalid now but was valid before keeps being shown in its last valid version. The
 * caller keeps that memory: it passes the `valid` map of the previous result as `lastValid`. A file
 * that is gone is forgotten.
 */
import { ID_IS, LIMITS, type ControlNode, type Layout, type PanelDoc, type Scalar } from '../../agentUi/panelSchema.ts';
import { isId, prefix, sanitizeText, TIMER_FIELDS, validateLayout, validateWidget, type ValidWidget } from './validator.ts';

export const LAYOUT_PATH = 'layout.json';
export const DEFAULT_PANEL_TITLE = 'agent panel';

export const widgetPath = (id: string): string => `widgets/${id}.json`;

/** A panel's documents by path: `layout.json` and `widgets/<id>.json`. Other paths are ignored. */
export type Files = ReadonlyMap<string, unknown>;

export type Valid = { widget: ValidWidget } | { layout: Layout };
export type ValidCache = ReadonlyMap<string, Valid>;

export interface WidgetSummary {
  id: string;
  title: string;
  nodes: number;
}

export interface Composed {
  /** Null when there is no valid widget. */
  panel: Omit<PanelDoc, 'revision'> | null;
  /** Each starts with the file it is about. */
  errors: string[];
  warnings: string[];
  /** The controls of the panel, by `"<widget>/<node>"`. */
  actions: Map<string, ControlNode>;
  /** Of the widgets shown, the first in id order winning. */
  defaults: Map<string, Scalar>;
  /** Every state key the panel reads or writes. */
  keys: Set<string>;
  /** Every timer key its actions name. */
  timers: Set<string>;
  widgets: WidgetSummary[];
  nodeCount: number;
  /** Pass it as `lastValid` the next time. */
  valid: Map<string, Valid>;
}

export function emptyComposed(): Composed {
  return {
    panel: null,
    errors: [],
    warnings: [],
    actions: new Map(),
    defaults: new Map(),
    keys: new Set(),
    timers: new Set(),
    widgets: [],
    nodeCount: 0,
    valid: new Map(),
  };
}

function build(shown: readonly ValidWidget[], layout: Layout | undefined): Omit<PanelDoc, 'revision'> {
  const ids = new Set(shown.map((w) => w.widget.id));
  const placed = new Set<string>();
  const rows: string[][] = [];
  for (const row of layout?.rows ?? []) {
    const kept = row.filter((id) => ids.has(id));
    for (const id of kept) placed.add(id);
    if (kept.length > 0) rows.push(kept);
  }
  for (const { widget } of shown) if (!placed.has(widget.id)) rows.push([widget.id]);
  return {
    title: layout?.title || DEFAULT_PANEL_TITLE,
    layout: { gap: layout?.gap ?? 16, padding: layout?.padding ?? 24, rows },
    widgets: shown.map((w) => w.widget),
  };
}

/** The widgets that are valid, now or as they last were, in id order. */
function readWidgets(files: Files, lastValid: ValidCache, out: Composed): ValidWidget[] {
  const shown: ValidWidget[] = [];
  for (const path of [...files.keys()].sort()) {
    const id = /^widgets\/([^/]+)\.json$/.exec(path)?.[1];
    if (id === undefined) continue;
    if (!isId(id)) {
      out.errors.push(
        `widgets/${prefix(sanitizeText(id), 40)}.json: left out because of its name; a widget file is <id>.json, where id is ${ID_IS}`,
      );
      continue;
    }
    const result = validateWidget(id, files.get(path));
    if (result.ok) {
      out.valid.set(path, { widget: result.value });
      shown.push(result.value);
      continue;
    }
    out.errors.push(...result.errors);
    const before = lastValid.get(path);
    if (before && 'widget' in before) {
      out.valid.set(path, before);
      shown.push(before.widget);
      out.warnings.push(`${path}: is invalid; its last valid version is shown until it is fixed`);
    }
  }
  return shown;
}

/** The whole-panel limits. What does not fit is left out, later ids first. */
function withinLimits(widgets: ValidWidget[], out: Composed): ValidWidget[] {
  for (const w of widgets.slice(LIMITS.widgets)) {
    out.errors.push(
      `widgets/${w.widget.id}.json: left out: the panel has ${widgets.length} widgets and at most ${LIMITS.widgets} are allowed; remove or merge some`,
    );
  }
  let actions = 0;
  return widgets.slice(0, LIMITS.widgets).filter((w) => {
    if (actions + w.actions > LIMITS.panel_actions) {
      out.errors.push(
        `widgets/${w.widget.id}.json: left out: with its ${w.actions} actions the panel would have more than ${LIMITS.panel_actions}; remove some controls`,
      );
      return false;
    }
    actions += w.actions;
    return true;
  });
}

function readLayout(files: Files, lastValid: ValidCache, out: Composed): Layout | undefined {
  if (!files.has(LAYOUT_PATH)) return undefined;
  const result = validateLayout(files.get(LAYOUT_PATH));
  if (result.ok) {
    out.valid.set(LAYOUT_PATH, { layout: result.value });
    return result.value;
  }
  out.errors.push(...result.errors);
  const before = lastValid.get(LAYOUT_PATH);
  if (before && 'layout' in before) {
    out.valid.set(LAYOUT_PATH, before);
    out.warnings.push('layout.json: is invalid; its last valid version is used until it is fixed');
    return before.layout;
  }
  out.warnings.push('layout.json: is invalid; every widget is shown in id order, one per row');
  return undefined;
}

function gather(shown: readonly ValidWidget[], out: Composed): void {
  for (const w of shown) {
    out.nodeCount += w.nodes;
    for (const node of w.controls) out.actions.set(`${w.widget.id}/${node.id}`, node);
    for (const key of w.keys) out.keys.add(key);
    for (const key of w.timers) out.timers.add(key);
    for (const [key, value] of Object.entries(w.defaults)) {
      if (!out.defaults.has(key)) out.defaults.set(key, value);
      else if (out.defaults.get(key) !== value) {
        out.warnings.push(`widgets/${w.widget.id}.json: defaults.${key}: another widget already gives this key a different default; that one is used`);
      }
    }
  }
}

/** What a timer owns only a timer may write: said before a press is refused. */
function warnOwned(shown: readonly ValidWidget[], out: Composed): void {
  const owned = new Set([...out.timers].flatMap((key) => TIMER_FIELDS.map((field) => `${key}.${field}`)));
  for (const w of shown) {
    for (const node of w.controls) {
      const place = `widgets/${w.widget.id}.json: control "${node.id}"`;
      if (node.type !== 'button' && owned.has(node.bind)) {
        out.warnings.push(`${place}: bind "${node.bind}" belongs to a timer, so this ${node.type} will be refused; bind another key or use timer actions`);
      }
      const action = node.action;
      if (action && 'key' in action && action.kind.startsWith('state.') && owned.has(action.key)) {
        out.warnings.push(`${place}: ${action.kind} on "${action.key}" will be refused: that key belongs to a timer; use timer.start, timer.pause or timer.reset`);
      }
    }
    for (const key of Object.keys(w.defaults)) {
      if (owned.has(key) && !key.endsWith('.total') && !key.endsWith('.remaining')) {
        out.warnings.push(`widgets/${w.widget.id}.json: defaults.${key}: belongs to a timer and is not set; only <timer>.total and <timer>.remaining can have defaults`);
      }
    }
  }
}

export function compose(files: Files, lastValid: ValidCache = new Map()): Composed {
  const out = emptyComposed();
  const shown = withinLimits(readWidgets(files, lastValid, out), out);
  const layout = readLayout(files, lastValid, out);

  out.panel = shown.length > 0 ? build(shown, layout) : null;

  for (const id of layout?.rows.flat() ?? []) {
    if (!shown.some((w) => w.widget.id === id)) {
      out.warnings.push(`layout.json: rows names "${id}", which is not a valid widget (widgets/${id}.json); it is left out`);
    }
  }
  gather(shown, out);
  warnOwned(shown, out);
  out.widgets = shown.map(({ widget: { id, title }, nodes }) => ({ id, title: title ?? id, nodes }));
  return out;
}
