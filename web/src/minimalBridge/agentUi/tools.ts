/** The `ui_*` MCP tools, which only the hosted agent's session has (`protocol/agent-ui.md` §7). */
import { CAPTURE_MAX_WIDTH, CAPTURE_MIN_WIDTH } from '../../scene/captureTypes.ts';
import type { UiScreenshot } from '../../world/agentLink.ts';
import type { McpToolDefinition, McpToolResult } from '../contracts.ts';
import { PanelError, type Panel } from './panel.ts';
import { AGENT_UI_GUIDE, RECIPE_INDEX, RECIPES } from './recipes.ts';
import { isObject, jsonBytes, LIMITS, prefix, type Json } from './validator.ts';

const MAX_STATE_CHARS = 2000;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

const object = (properties: Json, required: string[] = []): Json => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});

const ID = { type: 'string', description: 'The id of a widget: a lower-case letter and then up to 31 of a-z, 0-9, _ and -.' };
const LAYOUT = { type: 'boolean', description: 'true for the layout instead of a widget.' };

export const UI_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'ui_get',
    description:
      'Your panel as it is: { ok, errors, warnings, widgets, node_count, limits, refused_actions, panel, documents, state }. Call it after every change. ui_recipes with name "guide" explains the panel.',
    inputSchema: object({}),
  },
  {
    name: 'ui_set',
    description:
      'Writes one whole widget ({ id, doc }) or the layout ({ layout: true, doc }) of your panel. It is checked and shown to the player at once; an invalid document is refused and nothing changes. Read ui_recipes (name "guide") before the first one.',
    inputSchema: object({ id: ID, layout: LAYOUT, doc: { type: 'object', description: 'The widget file or the layout file.' } }, ['doc']),
  },
  {
    name: 'ui_patch',
    description:
      'Changes part of a widget ({ id, patch }) or of the layout ({ layout: true, patch }) as a JSON merge patch: objects are merged, null removes a property, lists are replaced whole. The result is checked like ui_set.',
    inputSchema: object({ id: ID, layout: LAYOUT, patch: { type: 'object' } }, ['patch']),
  },
  {
    name: 'ui_state_get',
    description: 'The values of the panel state, all of them or those of keys.',
    inputSchema: object({ keys: { type: 'array', items: { type: 'string' } } }),
  },
  {
    name: 'ui_state_set',
    description:
      'Sets state values that widgets bind to: { values: { "score.red": 3 } }. Numbers, texts, true and false. The keys of a timer change only through its timer actions.',
    inputSchema: object({ values: { type: 'object', additionalProperties: { type: ['number', 'string', 'boolean'] } } }, ['values']),
  },
  {
    name: 'ui_clear',
    description: 'Takes something off your panel: one widget ({ id }), the layout ({ layout: true }) or everything ({ all: true }). State is kept.',
    inputSchema: object({ id: ID, layout: LAYOUT, all: { type: 'boolean' } }),
  },
  {
    name: 'ui_recipes',
    description: 'Without a name the list of worked examples; with one that recipe; with "guide" the whole guide to the panel.',
    inputSchema: object({ name: { type: 'string' } }),
  },
  {
    name: 'ui_screenshot',
    description: 'A picture of your panel as your player sees it.',
    inputSchema: object({ width: { type: 'integer', minimum: CAPTURE_MIN_WIDTH, maximum: CAPTURE_MAX_WIDTH } }),
  },
];

export interface UiToolContext {
  panel: Panel;
  screenshot: (width: number | undefined) => UiScreenshot;
}

const text = (value: string): McpToolResult => ({ content: [{ type: 'text', text: value }] });
const json = (value: unknown): McpToolResult => text(JSON.stringify(value));

export const toolError = (code: string, message: string): McpToolResult => ({ ...text(`${code}: ${message}`), isError: true });

/** Which of a widget and the layout the call is about: a widget's id, or null for the layout. */
function target(args: Json): string | null {
  const id = args.id;
  if (typeof id === 'string' && args.layout !== true) return id;
  if (id === undefined && args.layout === true) return null;
  throw new PanelError('invalid', 'give either "id" (a widget) or "layout": true');
}

/** RFC 7386. The depth of both was checked before. */
function merge(before: unknown, patch: unknown): unknown {
  if (!isObject(patch)) return patch;
  const out = new Map(Object.entries(isObject(before) ? before : {}));
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) out.delete(key);
    else out.set(key, merge(out.get(key), value));
  }
  return Object.fromEntries(out);
}

function set({ panel }: UiToolContext, args: Json): McpToolResult {
  const id = target(args);
  return json(id === null ? panel.putLayout(args.doc) : panel.putWidget(id, args.doc));
}

function patch({ panel }: UiToolContext, args: Json): McpToolResult {
  const id = target(args);
  if (!isObject(args.patch)) throw new PanelError('invalid', '"patch" must be an object');
  if (jsonBytes(args.patch) === null) throw new PanelError('limit', '"patch" is nested too deeply');
  const before = panel.storedDocument(id);
  if (before === undefined && id !== null) throw new PanelError('not_found', 'the panel has no widget of that id; ui_get lists them');
  const doc = merge(before ?? {}, args.patch);
  return json(id === null ? panel.putLayout(doc) : panel.putWidget(id, doc));
}

function stateGet({ panel }: UiToolContext, args: Json): McpToolResult {
  const state = panel.state;
  if (args.keys === undefined) return json({ state });
  if (!Array.isArray(args.keys)) throw new PanelError('invalid', '"keys" must be a list of state keys');
  const wanted = new Set(args.keys);
  return json({ state: Object.fromEntries(Object.entries(state).filter(([key]) => wanted.has(key))) });
}

function stateSet({ panel }: UiToolContext, args: Json): McpToolResult {
  if (!isObject(args.values)) throw new PanelError('invalid', '"values" must be an object from state keys to values');
  if (Object.keys(args.values).length > LIMITS.state_keys) throw new PanelError('limit', `at most ${LIMITS.state_keys} keys`);
  panel.setState(args.values);
  return json({ ok: true });
}

function clear({ panel }: UiToolContext, args: Json): McpToolResult {
  if (args.all === true && args.id === undefined && args.layout === undefined) return json(panel.clear());
  if (args.all !== undefined) throw new PanelError('invalid', 'give one of "id", "layout": true and "all": true');
  const id = target(args);
  return json(id === null ? panel.deleteLayout() : panel.deleteWidget(id));
}

function recipes(_: UiToolContext, args: Json): McpToolResult {
  const name = args.name;
  if (name === undefined) return text(RECIPE_INDEX);
  if (name === 'guide') return text(AGENT_UI_GUIDE);
  const recipe = typeof name === 'string' ? RECIPES.get(name) : undefined;
  if (recipe === undefined) throw new PanelError('not_found', `no recipe of that name; there are guide, ${[...RECIPES.keys()].join(', ')}`);
  return text(recipe);
}

function screenshot({ panel, screenshot: take }: UiToolContext, args: Json): McpToolResult {
  const width = args.width;
  if (width !== undefined && !(typeof width === 'number' && Number.isInteger(width) && width >= CAPTURE_MIN_WIDTH && width <= CAPTURE_MAX_WIDTH)) {
    throw new PanelError('invalid', `width must be a whole number from ${CAPTURE_MIN_WIDTH} to ${CAPTURE_MAX_WIDTH}`);
  }
  const shot = take(width);
  if (!IMAGE_TYPES.includes(shot.mime)) throw new PanelError('unavailable', 'the page gave something that is not a picture');
  const { widgets, errors, state, panel: document } = panel.report();
  const summary = [
    `The panel as your player sees it, ${shot.width} x ${shot.height}, revision ${typeof document?.revision === 'number' ? document.revision : 0}.`,
    `Widgets: ${widgets.map((w) => w.id).join(', ') || 'none'}.`,
    errors.length === 0 ? 'No errors.' : `${errors.length} error(s): call ui_get.`,
    `State: ${prefix(JSON.stringify(state), MAX_STATE_CHARS)}`,
  ].join(' ');
  return { content: [{ type: 'image', data: shot.data_b64, mimeType: shot.mime }, { type: 'text', text: summary }] };
}

const HANDLERS = new Map<string, (context: UiToolContext, args: Json) => McpToolResult>([
  ['ui_get', ({ panel }) => json(panel.report())],
  ['ui_set', set],
  ['ui_patch', patch],
  ['ui_state_get', stateGet],
  ['ui_state_set', stateSet],
  ['ui_clear', clear],
  ['ui_recipes', recipes],
  ['ui_screenshot', screenshot],
]);

/** Runs one of [`UI_TOOLS`]. A refusal is a result with `isError`. */
export function callUiTool(context: UiToolContext, name: string, args: Record<string, unknown>): McpToolResult {
  const handler = HANDLERS.get(name);
  if (!handler) return toolError('unknown_op', `no tool ${name}`);
  try {
    return handler(context, args);
  } catch (error) {
    if (error instanceof PanelError) return toolError(error.code, error.message);
    throw error;
  }
}
