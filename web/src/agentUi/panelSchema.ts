/**
 * The panel an agent writes for its player (protocol/agent-ui.md): the widget file and the layout file, each
 * described once. What was checked is complete: what a file leaves out has its default in it. The host checks with
 * these (minimalBridge/agentUi/validator.ts); the view uses the types alone.
 *
 * An agent reads what is refused, so each part says what it must be. Lengths are UTF-16 code units.
 */
import * as z from 'zod/mini';
import { exactly, listOf, matching, maybe, must, oneOf, tooLong, wholeWithin, within } from '../protocol/parts.ts';
import { cleanText, MAX_TEXT, MAX_TITLE } from './types.ts';

export const LIMITS = {
  widgets: 8,
  widget_nodes: 64,
  widget_depth: 12,
  widget_text_chars: 2000,
  children: 16,
  panel_actions: 16,
  file_bytes: 64 * 1024,
  state_bytes: 16 * 1024,
  state_keys: 256,
  state_string_chars: 500,
  timers: 8,
  timer_seconds: 86_400,
  text_chars: MAX_TEXT,
  title_chars: MAX_TITLE,
  button_label_chars: 40,
  control_label_chars: 60,
  prompt_chars: 1000,
  /** The `wake` text of `timer.start`. */
  wake_chars: 500,
  invoke_args_bytes: 8 * 1024,
  layout_rows: 8,
  layout_row_widgets: 4,
} as const;

export const ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
export const STATE_KEY_PATTERN = /^(?=.{1,64}$)[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,3}$/;
/** So short that `<key>.remaining` is a state key. */
export const TIMER_KEY_PATTERN = /^(?=.{1,54}$)[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,2}$/;

export const ID_IS = 'a lower-case letter and then up to 31 of a-z, 0-9, _ and -, such as "start"';
export const STATE_KEY_IS = 'a state key: lower-case words of a-z, 0-9 and _ joined by dots, at most 4 words and 64 characters, such as "score.red"';
const TIMER_KEY_IS = 'a timer key: lower-case words of a-z, 0-9 and _ joined by dots, at most 3 words and 54 characters, such as "timer"';

/** A page op that a control may ask for. */
export const worldOp = oneOf(['play_sound', 'spawn', 'update', 'remove', 'say', 'rules_load', 'rules_unload']);

const id = matching(ID_PATTERN, ID_IS);
const stateKey = matching(STATE_KEY_PATTERN, STATE_KEY_IS);
const timerKey = matching(TIMER_KEY_PATTERN, TIMER_KEY_IS);
const number = z.number(must('a number'));
const aboveZero = z.number(must('a number above 0')).check(z.positive(must('a number above 0')));

/** Words the panel shows, without the characters that could hide or reorder them. */
function words(max: number, keepNewlines = false) {
  return z.string(must(`a text of at most ${max} characters`)).check(
    z.overwrite((text) => cleanText(text, text.length, keepNewlines)),
    z.maxLength(max, tooLong(max)),
  );
}

const filled = z.refine<string>((text) => text.trim() !== '', 'must not be empty');

/** One of `options`, told apart by their `key`; `what` names such an object. */
function kindOf<const K extends string, const T extends readonly [z.core.$ZodTypeDiscriminable, ...z.core.$ZodTypeDiscriminable[]]>(key: K, what: string, options: T) {
  const names = options.flatMap((option) => [...(option._zod.propValues?.[key] ?? [])]).join(', ');
  const object = must(`${what}: an object with "${key}", one of ${names}`);
  return z.discriminatedUnion(key, options, {
    error: (issue) => (issue.code === 'invalid_union' ? must(`one of ${names}`).error({ input: (issue.input as Record<string, unknown>)[key] }) : object.error(issue)),
  });
}

const scalar = z.union([z.number(), z.boolean(), words(LIMITS.state_string_chars)], must(`a number, a text of at most ${LIMITS.state_string_chars} characters, true or false`));

// ------------------------------------------------------------------------------------------- what a control does

const seconds = maybe(wholeWithin(1, LIMITS.timer_seconds));
const jsonSize = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

export const action = kindOf('kind', 'an action', [
  exactly({ kind: z.literal('timer.start'), key: timerKey, seconds, wake: maybe(words(LIMITS.wake_chars).check(filled)) }),
  exactly({ kind: z.literal('timer.pause'), key: timerKey }),
  exactly({ kind: z.literal('timer.reset'), key: timerKey, seconds }),
  exactly({ kind: z.literal('state.set'), key: stateKey, value: scalar }),
  exactly({ kind: z.literal('state.add'), key: stateKey, value: number, min: maybe(number), max: maybe(number) }).check(
    z.refine(({ min, max }) => min === undefined || max === undefined || min <= max, { path: ['min'], error: 'min must not be greater than max' }),
  ),
  exactly({ kind: z.literal('state.toggle'), key: stateKey }),
  exactly({ kind: z.literal('prompt'), text: words(LIMITS.prompt_chars, true).check(filled) }),
  exactly({
    kind: z.literal('world.invoke'),
    op: worldOp,
    args: z.record(z.string(), z.unknown(), must('an object: the arguments of the op, as the world_* tool takes them')).check(
      z.refine((args) => jsonSize(args) <= LIMITS.invoke_args_bytes, { error: ({ input }) => `is ${jsonSize(input)} bytes as JSON; at most ${LIMITS.invoke_args_bytes} are allowed` }),
    ),
  }),
  exactly({ kind: z.literal('agent.cancel') }),
]);

// ------------------------------------------------------------------------------------------------------- nodes

const tones = oneOf(['ink', 'muted', 'live', 'warn', 'danger']);
const tone = z._default(tones, 'ink');
const format = z._default(oneOf(['text', 'integer', 'decimal1', 'percent', 'duration']), 'text');
const textAlign = z._default(oneOf(['start', 'center', 'end']), 'start');
const text = words(LIMITS.text_chars);
const length = maybe(within(8, 1000));
const sizes = { grow: maybe(within(0, 8)), width: length, height: length };

/** Fixed words, or the state key whose value is shown. */
const textOrBind = { text: maybe(text), bind: maybe(stateKey) };
const oneOfThem = z.refine<{ text?: string; bind?: string }>((node) => (node.text === undefined) !== (node.bind === undefined), {
  error: ({ input }) =>
    (input as { text?: string }).text === undefined ? 'needs "text" (fixed words) or "bind" (a state key)' : 'has both "text" and "bind"; give one: "text" for fixed words, "bind" for a state value',
});

const controlLabel = z._default(words(LIMITS.control_label_chars), '');

const button = exactly({
  type: z.literal('button'),
  id,
  label: words(LIMITS.button_label_chars),
  tone: z._default(oneOf(['default', 'primary', 'danger']), 'default'),
  action,
  ...sizes,
});
const toggle = exactly({ type: z.literal('toggle'), id, bind: stateKey, label: controlLabel, action: maybe(action), ...sizes });
const slider = exactly({
  type: z.literal('slider'),
  id,
  bind: stateKey,
  min: within(-1e9, 1e9),
  max: within(-1e9, 1e9),
  step: aboveZero.check(z.lte(2e9, 'may be at most 2000000000')),
  label: controlLabel,
  format,
  action: maybe(action),
  ...sizes,
}).check(z.refine(({ min, max }) => min < max, { path: ['min'], error: 'min must be less than max' }));

const leaves = [
  /** Without `size` it takes the spare room. */
  exactly({ type: z.literal('spacer'), size: maybe(within(0, 256)), ...sizes }),
  exactly({ type: z.literal('divider'), ...sizes }),
  exactly({ type: z.literal('label'), text, ...sizes }),
  exactly({
    type: z.literal('text'),
    text: maybe(words(LIMITS.text_chars, true)),
    bind: maybe(stateKey),
    format,
    style: z._default(oneOf(['body', 'title', 'label', 'display']), 'body'),
    tone,
    align: textAlign,
    lines: z._default(wholeWithin(1, 8), 3),
    ...sizes,
  }).check(oneOfThem),
  exactly({ type: z.literal('value'), ...textOrBind, format, style: z._default(oneOf(['display', 'title']), 'display'), tone, align: textAlign, ...sizes }).check(oneOfThem),
  exactly({
    type: z.literal('status'),
    bind: stateKey,
    on: z._default(tones, 'live'),
    off: z._default(tones, 'muted'),
    // "on" and "off" where they are left out; not filled in, for the words of a widget are counted.
    on_text: maybe(text),
    off_text: maybe(text),
    ...sizes,
  }),
  exactly({ type: z.literal('badge'), ...textOrBind, format, tone, ...sizes }).check(oneOfThem),
  exactly({
    type: z.literal('progress'),
    bind: stateKey,
    max: z._default(z.union([aboveZero, exactly({ bind: stateKey })], must('a number above 0 or { "bind": state key }')), 1),
    tone,
    ...sizes,
  }),
  button,
  toggle,
  slider,
] as const;

const space = within(0, 64);
const children = listOf(z.lazy((): z.ZodMiniType<PanelNode> => node), LIMITS.children, 'nodes');
const spacing = {
  gap: z._default(space, 12),
  padding: z._default(space, 0),
  justify: z._default(oneOf(['start', 'center', 'between', 'end']), 'start'),
  ...sizes,
};
const crossAlign = oneOf(['start', 'center', 'end', 'stretch']);
const column = exactly({ type: z.literal('column'), children, ...spacing, align: z._default(crossAlign, 'stretch') });
const row = exactly({ type: z.literal('row'), children, ...spacing, align: z._default(crossAlign, 'center') });

export const node: z.ZodMiniType<PanelNode> = kindOf('type', 'a node', [column, row, ...leaves]);

// ------------------------------------------------------------------------------------------------------- files

const title = maybe(words(LIMITS.title_chars));

/** `widgets/<id>.json`. What goes for all its nodes together is checked beside it (validator.ts). */
export const widgetFile = exactly({
  title,
  /** Values for state keys that have none yet. */
  defaults: z._default(
    z
      .record(stateKey, scalar, {
        error: (issue) => (issue.code === 'invalid_key' ? `is not ${STATE_KEY_IS}` : must('an object from state keys to values, such as { "score": 0 }').error(issue)),
      })
      .check(z.refine((values) => Object.keys(values).length <= LIMITS.state_keys, `the state holds at most ${LIMITS.state_keys} keys`)),
    {},
  ),
  root: node,
});

const layoutRow = z
  .array(id, must(`a list of 1 to ${LIMITS.layout_row_widgets} widget ids`))
  .check(z.minLength(1, 'has no ids'), z.maxLength(LIMITS.layout_row_widgets, `may have at most ${LIMITS.layout_row_widgets} ids`));

/** `layout.json`. Whether its ids name widgets is for the composer to say. */
export const layoutFile = exactly({
  title,
  gap: z._default(space, 16),
  padding: z._default(space, 24),
  rows: z
    .array(layoutRow, must(`a list of 1 to ${LIMITS.layout_rows} rows, each a list of widget ids, such as [["timer", "score"], ["sounds"]]`))
    .check(
      z.minLength(1, 'has no rows'),
      z.maxLength(LIMITS.layout_rows, `may have at most ${LIMITS.layout_rows} rows`),
      z.refine((rows) => new Set(rows.flat()).size === rows.flat().length, {
        error: ({ input }) => `"${(input as string[][]).flat().find((name, i, all) => all.indexOf(name) < i)}" is named twice; a widget can be shown once`,
      }),
    ),
});

export type Scalar = z.infer<typeof scalar>;
export type PanelState = Readonly<Record<string, Scalar>>;
export type WorldOp = z.infer<typeof worldOp>;
export type PanelAction = z.infer<typeof action>;
export type Tone = z.infer<typeof tones>;
export type Format = z.infer<typeof format>;
export type Layout = z.infer<typeof layoutFile>;

export type ControlNode = z.infer<typeof button> | z.infer<typeof toggle> | z.infer<typeof slider>;
type LeafNode = z.infer<(typeof leaves)[number]>;
/** Written out, for it holds itself. */
export interface ContainerNode extends z.infer<z.ZodMiniObject<typeof spacing>> {
  type: 'column' | 'row';
  children: PanelNode[];
  align: z.infer<typeof crossAlign>;
}
export type PanelNode = ContainerNode | LeafNode;

export interface PanelWidget {
  id: string;
  title?: string;
  root: PanelNode;
}

/** What the host composed of the files, for the view. */
export interface PanelDoc {
  /** Goes up whenever the document changes. */
  revision: number;
  title: string;
  layout: { gap: number; padding: number; rows: string[][] };
  widgets: PanelWidget[];
}
