import {
  DEFAULT_PANEL_TITLE, ID_PATTERN, LIMITS, TIMER_FIELDS, sanitizeText, utf8Bytes, validateLayout, validateWidget,
} from './schema.js';

/**
 * From the files of `ui/` to one panel document (contract §1, §2, §6). Pure: the same files and
 * the same cache give the same result.
 *
 * A file that is invalid now but was valid before keeps being shown in its last valid version.
 * The caller keeps that memory: it passes the `valid` map of the previous result as `lastValid`.
 * A file that is gone is forgotten.
 */

/**
 * @typedef {import('./schema.js').PanelDoc} PanelDoc
 * @typedef {import('./schema.js').UiNode} UiNode
 * @typedef {import('./schema.js').UiAction} UiAction
 * @typedef {import('./schema.js').Scalar} Scalar
 * @typedef {import('./schema.js').ValidWidget} ValidWidget
 * @typedef {import('./schema.js').ValidLayout} ValidLayout
 *
 * @typedef {{ json: unknown } | { error: string }} UiFile
 *   A file of `ui/` as read: parsed, or why it could not be (too large, not JSON, not a file).
 * @typedef {Map<string, UiFile>} UiFiles
 *   By path under `ui/`: `layout.json` and `widgets/<name>.json`. Other paths are ignored.
 * @typedef {Map<string, ValidWidget | ValidLayout>} ValidCache
 *
 * @typedef {{ node: UiNode, action: UiAction | undefined }} Control
 *   A button, toggle or slider of the current document and the action it declares, if any.
 *
 * @typedef {object} Composed
 * @property {PanelDoc | null} panel  Without `revision`. Null when there is no valid widget.
 * @property {string[]} errors  Each starts with the file it is about.
 * @property {string[]} warnings
 * @property {Map<string, Control>} actions  By `"<widget>/<node>"`.
 * @property {Record<string, Scalar>} defaults  Of the widgets shown, the first in id order winning.
 * @property {Set<string>} keys  Every state key the panel reads or writes.
 * @property {Set<string>} timers  Every timer key its actions name.
 * @property {Array<{ id: string, title: string, nodes: number }>} widgets  Those shown.
 * @property {number} node_count
 * @property {ValidCache} valid  Pass it as `lastValid` the next time.
 */

const WIDGET_PATH = /^widgets\/([^/]+)\.json$/;
const byId = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * @param {UiFiles} files
 * @param {ValidCache} [lastValid]
 * @returns {Composed}
 */
export function compose(files, lastValid = new Map()) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {ValidCache} */
  const valid = new Map();

  /** @type {ValidWidget[]} */
  let shown = [];
  const paths = [...files.keys()].filter((p) => WIDGET_PATH.test(p)).sort(byId);
  for (const path of paths) {
    const id = /** @type {RegExpExecArray} */ (WIDGET_PATH.exec(path))[1];
    if (!ID_PATTERN.test(id)) {
      errors.push(`widgets/${sanitizeText(id).slice(0, 40)}.json: left out because of its name; a widget file is <id>.json, where id is a lower-case letter and then up to 31 of a-z, 0-9, _ and -, such as timer.json`);
      continue;
    }
    const file = /** @type {UiFile} */ (files.get(path));
    const result = 'error' in file ? { ok: /** @type {const} */ (false), errors: [`${path}: ${file.error}`] } : validateWidget(id, file.json);
    if (result.ok) {
      valid.set(path, result);
      shown.push(result);
      for (const w of result.warnings) warnings.push(w);
      continue;
    }
    errors.push(...result.errors);
    const before = lastValid.get(path);
    if (before && 'widget' in before) {
      valid.set(path, before);
      shown.push(before);
      warnings.push(`${path}: is invalid; its last valid version is shown until it is fixed`);
    }
  }

  // The whole-panel limits. What does not fit is left out, later ids first.
  if (shown.length > LIMITS.widgets) {
    for (const w of shown.slice(LIMITS.widgets)) {
      errors.push(`widgets/${w.widget.id}.json: left out: the panel has ${shown.length} widgets and at most ${LIMITS.widgets} are allowed; remove or merge some`);
    }
    shown = shown.slice(0, LIMITS.widgets);
  }
  let actionCount = 0;
  shown = shown.filter((w) => {
    if (actionCount + w.actions > LIMITS.panel_actions) {
      errors.push(`widgets/${w.widget.id}.json: left out: with its ${w.actions} actions the panel would have more than ${LIMITS.panel_actions}; remove some controls`);
      return false;
    }
    actionCount += w.actions;
    return true;
  });

  // The layout.
  /** @type {ValidLayout['layout'] | null} */
  let layout = null;
  const layoutFile = files.get('layout.json');
  if (layoutFile) {
    const result = 'error' in layoutFile ? { ok: /** @type {const} */ (false), errors: [`layout.json: ${layoutFile.error}`] } : validateLayout(layoutFile.json);
    if (result.ok) {
      valid.set('layout.json', result);
      layout = result.layout;
    } else {
      errors.push(...result.errors);
      const before = lastValid.get('layout.json');
      if (before && 'layout' in before) {
        valid.set('layout.json', before);
        layout = before.layout;
        warnings.push('layout.json: is invalid; its last valid version is used until it is fixed');
      } else {
        warnings.push('layout.json: is invalid; every widget is shown in id order, one per row');
      }
    }
  }

  /** @param {ValidWidget[]} list @returns {PanelDoc} */
  const build = (list) => {
    const ids = new Set(list.map((w) => w.widget.id));
    /** @type {string[][]} */
    const rows = [];
    /** @type {Set<string>} */
    const placed = new Set();
    for (const row of layout?.rows ?? []) {
      const kept = row.filter((id) => ids.has(id));
      for (const id of kept) placed.add(id);
      if (kept.length > 0) rows.push(kept);
    }
    for (const w of list) if (!placed.has(w.widget.id)) rows.push([w.widget.id]);
    return {
      version: 1,
      title: layout?.title ?? DEFAULT_PANEL_TITLE,
      layout: { gap: layout?.gap ?? 16, padding: layout?.padding ?? 24, rows },
      widgets: list.map((w) => w.widget),
    };
  };

  /** @type {PanelDoc | null} */
  let panel = shown.length > 0 ? build(shown) : null;
  // Room for `"revision":<number>,` which the workspace adds.
  const room = LIMITS.document_bytes - 32;
  while (panel && utf8Bytes(JSON.stringify(panel)) > room) {
    const last = /** @type {ValidWidget} */ (shown.pop());
    errors.push(`widgets/${last.widget.id}.json: left out: the panel as JSON would be more than ${LIMITS.document_bytes} bytes; make the widgets smaller`);
    panel = shown.length > 0 ? build(shown) : null;
  }

  if (layout) {
    const ids = new Set(shown.map((w) => w.widget.id));
    for (const id of layout.rows.flat()) {
      if (!ids.has(id)) warnings.push(`layout.json: rows names "${id}", which is not a valid widget (widgets/${id}.json); it is left out`);
    }
  }

  /** @type {Map<string, Control>} */
  const actions = new Map();
  /** @type {Record<string, Scalar>} */
  const defaults = {};
  /** @type {Set<string>} */
  const keys = new Set();
  /** @type {Set<string>} */
  const timers = new Set();
  let nodeCount = 0;
  for (const w of shown) {
    nodeCount += w.nodes;
    for (const node of w.controls) actions.set(`${w.widget.id}/${node.id}`, { node, action: node.action });
    for (const key of w.keys) keys.add(key);
    for (const key of w.timers) timers.add(key);
    for (const [key, value] of Object.entries(w.defaults)) {
      if (!Object.hasOwn(defaults, key)) defaults[key] = value;
      else if (defaults[key] !== value) warnings.push(`widgets/${w.widget.id}.json: defaults.${key}: another widget already gives this key a different default; that one is used`);
    }
  }
  // What a timer owns only a timer may write: say so before a press is refused.
  /** @type {Set<string>} */
  const owned = new Set();
  for (const key of timers) for (const field of TIMER_FIELDS) owned.add(`${key}.${field}`);
  for (const w of shown) {
    for (const node of w.controls) {
      const where = `widgets/${w.widget.id}.json: control "${node.id}"`;
      if (node.type !== 'button' && owned.has(node.bind)) {
        warnings.push(`${where}: bind "${node.bind}" belongs to a timer, so this ${node.type} will be refused; bind another key or use timer actions`);
      }
      const action = node.action;
      if (action && action.kind.startsWith('state.') && owned.has(action.key)) {
        warnings.push(`${where}: ${action.kind} on "${action.key}" will be refused: that key belongs to a timer; use timer.start, timer.pause or timer.reset`);
      }
    }
    for (const key of Object.keys(w.defaults)) {
      if (owned.has(key) && !/\.(total|remaining)$/.test(key)) {
        warnings.push(`widgets/${w.widget.id}.json: defaults.${key}: belongs to a timer and is not set; only <timer>.total and <timer>.remaining can have defaults`);
      }
    }
  }

  return {
    panel,
    errors,
    warnings,
    actions,
    defaults,
    keys,
    timers,
    widgets: shown.map((w) => ({ id: w.widget.id, title: w.widget.title ?? w.widget.id, nodes: w.nodes })),
    node_count: nodeCount,
    valid,
  };
}

/**
 * The files as the test vectors give them: `{ "layout.json": {...}, "widgets/timer.json": {...} }`.
 * @param {Record<string, unknown>} record
 * @returns {UiFiles}
 */
export function filesFromJson(record) {
  /** @type {UiFiles} */
  const files = new Map();
  for (const [path, json] of Object.entries(record)) files.set(path, { json });
  return files;
}
