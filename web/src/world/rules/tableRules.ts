/**
 * Table rules: `{ when, if?, do }` as plain data. The whole table is checked when it is loaded,
 * with messages an agent can act on, and running it can fail only for reasons in the world (an
 * entity that is gone). Text in a rule is only ever text: `{name}` is replaced, nothing is evaluated.
 */
import { show } from '../../protocol/parts.ts';
import { utf8Length, validateEntitySpec, validateEvent, validatePatch, validatePhysicsConfig } from '../messages.ts';
import { WORLD_ID_PATTERN, WORLD_PARAM_KEY_PATTERN, WorldError, type WorldEvent } from '../types.ts';
import {
  RULES_EVENT,
  RULES_MAX_ACTIONS,
  RULES_MAX_CONDITIONS,
  RULES_MAX_RULES,
  RULES_MAX_SOURCE_BYTES,
  RULES_MAX_TIMER_S,
  RULES_MAX_VARS,
  RULES_MAX_VAR_CHARS,
  RULES_MIN_TIMER_S,
  type Scalar,
  type Vars,
} from './types.ts';

type Obj = Record<string, unknown>;

/** Names with a fixed meaning. A rule set must not make them up: the friend's side acts on some. */
const BUILT_IN_EVENTS = ['contact', 'enter', 'leave', 'grab', 'release', 'audio_zone_enter', 'audio_zone_leave', 'start', 'timer', 'tick', 'play', 'stop', RULES_EVENT];
const SINGLE_PLAYER_EVENTS = new Set(['grab', 'release', 'audio_zone_enter', 'audio_zone_leave']);

export const RULE_OPERATORS = ['==', '!=', '<', '<=', '>', '>='] as const;
type Op = (typeof RULE_OPERATORS)[number];

export interface When {
  event: string;
  id?: string;
  tag?: string;
  other?: string;
  other_tag?: string;
  peer_id?: number;
  every_s?: number;
}

export interface Condition {
  var: string;
  op: Op;
  value: Scalar;
}

/** The ops that change something outside the set, by the names its calls are logged under. */
export type RuleOp = 'spawn' | 'update' | 'remove' | 'reset' | 'physics' | 'say' | 'emit' | 'play' | 'stop';
type Action = { kind: 'set'; values: Array<[string, Scalar]> } | { kind: 'add'; values: Array<[string, number]> } | { kind: RuleOp; args: unknown; templated: boolean };

export interface Rule {
  when: When;
  conditions: Condition[];
  actions: Action[];
}

/** An event as rules see it: with the tags its entities had when it happened. */
export interface RuleEvent {
  event: WorldEvent;
  tags: readonly string[];
  otherTags: readonly string[];
}

export interface TableContext {
  vars: Vars;
  /** Carries out an action. Never throws. */
  act(op: RuleOp, args: unknown, where: string): void;
  log(line: string): void;
}

// --- Checking ---

function fail(path: string, problem: string): never {
  throw new WorldError('invalid', `${path}: ${problem}`);
}

function asObject(v: unknown, path: string, keys?: readonly string[]): Obj {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(path, `must be an object, got ${show(v)}`);
  if (keys) {
    for (const key of Object.keys(v)) {
      if (!keys.includes(key)) fail(path, `unknown field ${show(key)}; allowed: ${keys.join(', ')}`);
    }
  }
  return v as Obj;
}

function asList(v: unknown, path: string, max: number, what: string): unknown[] {
  if (!Array.isArray(v)) fail(path, `must be a list of ${what}, got ${show(v)}`);
  if (v.length > max) fail(path, `has ${v.length} ${what}, at most ${max} are allowed`);
  return v;
}

function asId(v: unknown, path: string): string {
  if (typeof v !== 'string' || !WORLD_ID_PATTERN.test(v)) {
    fail(path, `must be 1-48 characters of a-z, 0-9, "-" and "_", starting with a letter or digit, got ${show(v)}`);
  }
  return v;
}

export function checkSetName(v: unknown): string {
  return asId(v, 'name');
}

export function asScalar(v: unknown, path: string): Scalar {
  if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return v;
  if (typeof v === 'string' && [...v].length <= RULES_MAX_VAR_CHARS) return v;
  return fail(path, `must be a number, true/false or text of at most ${RULES_MAX_VAR_CHARS} characters, got ${show(v)}`);
}

export function parseVars(v: unknown, path = 'vars'): Vars {
  const vars: Vars = new Map();
  if (v === undefined) return vars;
  const o = asObject(v, path);
  const names = Object.keys(o);
  if (names.length > RULES_MAX_VARS) fail(path, `has ${names.length} variables, at most ${RULES_MAX_VARS} are allowed`);
  for (const name of names) {
    if (!WORLD_PARAM_KEY_PATTERN.test(name)) {
      fail(path, `${show(name)} is not a valid name; use up to 48 letters, digits and "_", starting with a letter`);
    }
    if (name === 'id' || name === 'other') fail(path, `"${name}" is taken: {${name}} is the event's entity`);
    vars.set(name, asScalar(o[name], `${path}.${name}`));
  }
  return vars;
}

export function checkEmit(v: unknown): WorldEvent {
  const event = validateEvent(v);
  if (BUILT_IN_EVENTS.includes(event.name)) {
    fail('event.name', `"${event.name}" is a built-in event; choose a name of your own`);
  }
  return event;
}

function parseWhen(v: unknown, path: string): When {
  const o = asObject(v, path, ['event', 'id', 'tag', 'other', 'other_tag', 'peer_id', 'every_s']);
  const when: When = { event: asId(o.event, `${path}.event`) };
  if (when.event === 'tick') fail(`${path}.event`, '"tick" is for scripts; use { "event": "timer", "every_s": 0.1 }, or a script');
  if (when.event === RULES_EVENT) fail(`${path}.event`, `"${RULES_EVENT}" events are not passed to rule sets`);
  if (when.event === 'timer') {
    if (typeof o.every_s !== 'number' || !(o.every_s >= RULES_MIN_TIMER_S && o.every_s <= RULES_MAX_TIMER_S)) {
      fail(`${path}.every_s`, `must be a number of seconds from ${RULES_MIN_TIMER_S} to ${RULES_MAX_TIMER_S}, got ${show(o.every_s)}`);
    }
    when.every_s = o.every_s;
  } else if (o.every_s !== undefined) {
    fail(`${path}.every_s`, 'only goes with { "event": "timer" }');
  }
  for (const key of ['id', 'tag', 'other', 'other_tag'] as const) {
    if (o[key] === undefined) continue;
    if (when.event === 'start' || when.event === 'timer') fail(`${path}.${key}`, `a "${when.event}" event has no entity`);
    if (key.startsWith('other') && SINGLE_PLAYER_EVENTS.has(when.event)) {
      fail(`${path}.${key}`, `a "${when.event}" event has no other entity; use id or tag`);
    }
    when[key] = asId(o[key], `${path}.${key}`);
  }
  if (o.peer_id !== undefined) {
    if (o.peer_id !== 0 && o.peer_id !== 1) fail(`${path}.peer_id`, `must be 0 (the host) or 1 (the guest), got ${show(o.peer_id)}`);
    if (!SINGLE_PLAYER_EVENTS.has(when.event) && BUILT_IN_EVENTS.includes(when.event)) {
      fail(`${path}.peer_id`, `a "${when.event}" event has no player; only "grab", "release", "audio_zone_enter", "audio_zone_leave" and your own events can`);
    }
    when.peer_id = o.peer_id;
  }
  return when;
}

function parseCondition(v: unknown, path: string, vars: Vars): Condition {
  const o = asObject(v, path, ['var', 'op', 'value']);
  const name = declared(o.var, `${path}.var`, vars);
  if (!RULE_OPERATORS.includes(o.op as Op)) fail(`${path}.op`, `must be one of ${RULE_OPERATORS.join(' ')}, got ${show(o.op)}`);
  const value = asScalar(o.value, `${path}.value`);
  if (o.op !== '==' && o.op !== '!=' && typeof value !== 'number') {
    fail(`${path}.value`, `must be a number for "${o.op as string}", got ${show(value)}`);
  }
  return { var: name, op: o.op as Op, value };
}

function declared(name: unknown, path: string, vars: Vars): string {
  if (typeof name === 'string' && vars.has(name)) return name;
  const known = vars.size > 0 ? `there are ${[...vars.keys()].join(', ')}` : 'there are none';
  return fail(path, `no variable ${show(name)}; declare it with its first value in "vars" (${known})`);
}

const TEMPLATE = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;

/** Every text in `value`, with its path. */
function* textsIn(value: unknown, path: string): Generator<[path: string, text: string]> {
  if (typeof value === 'string') yield [path, value];
  else if (Array.isArray(value)) for (const [i, item] of value.entries()) yield* textsIn(item, `${path}[${i}]`);
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) yield* textsIn(item, `${path}.${key}`);
  }
}

function mapTexts(value: unknown, path: string, fn: (text: string, path: string) => string): unknown {
  if (typeof value === 'string') return fn(value, path);
  if (Array.isArray(value)) return value.map((item, i) => mapTexts(item, `${path}[${i}]`, fn));
  if (value && typeof value === 'object') {
    // Keys come from JSON and may be "__proto__": `fromEntries` defines, where assigning would not.
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapTexts(item, `${path}.${key}`, fn)]));
  }
  return value;
}

/** Checks the names in `{…}`. True if there are any. */
function checkTemplates(value: unknown, path: string, when: When, vars: Vars): boolean {
  let found = false;
  for (const [at, text] of textsIn(value, path)) {
    for (const [, name] of text.matchAll(TEMPLATE)) {
      found = true;
      if (name === 'id' || name === 'other') {
        const none = when.event === 'start' || when.event === 'timer';
        if (none || (name === 'other' && SINGLE_PLAYER_EVENTS.has(when.event))) {
          fail(at, `{${name}} is not there in a "${when.event}" event`);
        }
      } else if (!vars.has(name)) {
        declared(name, at, vars);
      }
    }
  }
  return found;
}

/**
 * Checks a value that has templates in it as well as can be done before they are filled in: with
 * the variables' first values, and where those do not fit, with others that might.
 */
function checkFilled(value: unknown, root: string, vars: Vars, check: (filled: unknown) => unknown): void {
  const tries = new Map<string, number>();
  const fillers = (text: string): string[] => [
    fillText(text, vars, 'x', 'x'),
    ...['a', '0', '#000000'].map((sample) => text.replace(TEMPLATE, sample)),
  ];
  for (;;) {
    const filled = mapTexts(value, root, (text, path) => fillers(text)[tries.get(path) ?? 0]);
    try {
      check(filled);
      return;
    } catch (err) {
      if (!(err instanceof WorldError)) throw err;
      const blamed = [...textsIn(value, root)].find(([path, text]) => err.message.startsWith(`${path}:`) && text.search(TEMPLATE) >= 0);
      const next = blamed ? (tries.get(blamed[0]) ?? 0) + 1 : Infinity;
      if (!blamed || next >= fillers(blamed[1]).length) throw err;
      tries.set(blamed[0], next);
    }
  }
}

export const RULE_ACTIONS = ['set', 'add', 'update', 'spawn', 'remove', 'reset', 'physics', 'say', 'emit', 'play', 'stop'];
export const SAY_MAX_CHARS = 500;

function parseAction(v: unknown, path: string, when: When, vars: Vars): Action {
  const o = asObject(v, path);
  const keys = Object.keys(o);
  if (keys.length !== 1 || !RULE_ACTIONS.includes(keys[0])) {
    fail(path, `must have exactly one of ${RULE_ACTIONS.join(', ')}, as in { "add": { "score": 1 } }; got ${keys.length > 0 ? keys.map(show).join(', ') : 'none'}`);
  }
  const kind = keys[0];
  const args = o[kind];
  const at = `${path}.${kind}`;
  if (kind === 'set' || kind === 'add') {
    const entries = Object.entries(asObject(args, at));
    if (entries.length === 0) fail(at, `must name a variable, as in { "${kind}": { "score": 1 } }`);
    for (const [name, value] of entries) {
      declared(name, at, vars);
      asScalar(value, `${at}.${name}`);
      if (kind === 'set') checkTemplates(value, `${at}.${name}`, when, vars);
      else if (typeof value !== 'number') fail(`${at}.${name}`, `must be a number to add, got ${show(value)}`);
      else if (typeof vars.get(name) !== 'number') fail(`${at}.${name}`, `"${name}" is not a number: it starts as ${show(vars.get(name))}`);
    }
    return { kind, values: entries } as Action;
  }
  const templated = checkTemplates(args, at, when, vars);
  // The validators name the path from the entity, patch and so on: put the rule's in front.
  const within = (root: string, value: unknown, check: (filled: unknown) => unknown): void => {
    try {
      checkFilled(value, root, vars, check);
    } catch (err) {
      if (err instanceof WorldError) throw new WorldError(err.code, `${at}: ${err.message}`);
      throw err;
    }
  };
  switch (kind) {
    case 'update': {
      const { id, patch } = asObject(args, at, ['id', 'patch']);
      within('id', id, (filled) => asId(filled, 'id'));
      within('patch', patch, validatePatch);
      break;
    }
    case 'spawn':
      within('entity', args, validateEntitySpec);
      break;
    case 'physics':
      within('physics', args, validatePhysicsConfig);
      break;
    case 'emit':
      within('event', args, checkEmit);
      break;
    case 'say':
      if (typeof args !== 'string' || args.trim() === '' || args.length > SAY_MAX_CHARS) {
        fail(at, `must be text of 1 to ${SAY_MAX_CHARS} characters, got ${show(args)}`);
      }
      break;
    default: // remove, reset, play, stop
      if (typeof args !== 'string') fail(at, `must be the id of an entity, as in { "${kind}": "ball" }, got ${show(args)}`);
      within('id', args, (filled) => asId(filled, 'id'));
  }
  return { kind: kind as RuleOp, args, templated };
}

export function parseRules(v: unknown, vars: Vars): Rule[] {
  const list = asList(v, 'rules', RULES_MAX_RULES, 'rules');
  if (list.length === 0) fail('rules', 'is empty; give at least one { "when": …, "do": [ … ] }');
  const bytes = utf8Length(JSON.stringify(v));
  if (bytes > RULES_MAX_SOURCE_BYTES) {
    throw new WorldError('limit', `rules are ${bytes} bytes of JSON; at most ${RULES_MAX_SOURCE_BYTES} are allowed`);
  }
  return list.map((entry, i) => {
    const path = `rules[${i}]`;
    const o = asObject(entry, path, ['when', 'if', 'do']);
    const when = parseWhen(o.when, `${path}.when`);
    const conditions = o.if === undefined ? [] : asList(o.if, `${path}.if`, RULES_MAX_CONDITIONS, 'conditions');
    const actions = asList(o.do, `${path}.do`, RULES_MAX_ACTIONS, 'actions');
    if (actions.length === 0) fail(`${path}.do`, 'is empty; give at least one action');
    return {
      when,
      conditions: conditions.map((c, k) => parseCondition(c, `${path}.if[${k}]`, vars)),
      actions: actions.map((a, k) => parseAction(a, `${path}.do[${k}]`, when, vars)),
    };
  });
}

// --- Running ---

function showScalar(v: Scalar): string {
  // Adding 0.1 ten times is meant to read as 1.
  return typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : String(v);
}

/** One pass: what a variable's text contains is not looked at again. */
function fillText(text: string, vars: Vars, id: string, other: string): string {
  return text.replace(TEMPLATE, (_, name: string) => {
    if (name === 'id') return id;
    if (name === 'other') return other;
    const value = vars.get(name);
    return value === undefined ? '' : showScalar(value);
  });
}

function fits(when: When, { event, tags, otherTags }: RuleEvent): boolean {
  return (
    (when.id === undefined || when.id === event.id) &&
    (when.other === undefined || when.other === event.other) &&
    (when.tag === undefined || tags.includes(when.tag)) &&
    (when.other_tag === undefined || otherTags.includes(when.other_tag)) &&
    (when.peer_id === undefined || when.peer_id === event.peer_id)
  );
}

/**
 * The event as the rule sees it, or null if the rule is about something else. Of two loose bodies
 * that touch, either can be the event's `id`, so a `contact` is also tried the other way round.
 */
export function matchEvent(when: When, e: RuleEvent): RuleEvent | null {
  if (when.event !== e.event.name) return null;
  if (fits(when, e)) return e;
  if (when.event !== 'contact') return null;
  const { id, other, ...rest } = e.event;
  const swapped: WorldEvent = {
    ...rest,
    ...(other !== undefined ? { id: other } : {}),
    ...(id !== undefined ? { other: id } : {}),
  };
  const turned: RuleEvent = { event: swapped, tags: e.otherTags, otherTags: e.tags };
  return fits(when, turned) ? turned : null;
}

function holds({ op, value, ...c }: Condition, vars: Vars): boolean {
  const have = vars.get(c.var);
  if (op === '==') return have === value;
  if (op === '!=') return have !== value;
  if (typeof have !== 'number' || typeof value !== 'number') return false;
  if (op === '<') return have < value;
  if (op === '<=') return have <= value;
  return op === '>' ? have > value : have >= value;
}

/** Checks the rule's conditions as the variables are now and carries out its actions in order. */
export function runRule(rule: Rule, index: number, event: WorldEvent | null, ctx: TableContext): void {
  const { vars } = ctx;
  if (!rule.conditions.every((c) => holds(c, vars))) return;
  const fill = (text: string): string => fillText(text, vars, event?.id ?? '', event?.other ?? '');
  rule.actions.forEach((action, k) => {
    const where = `rules[${index}].do[${k}].${action.kind}`;
    if (action.kind === 'set') {
      for (const [name, value] of action.values) {
        const next = typeof value === 'string' ? fill(value) : value;
        if (typeof next === 'string' && [...next].length > RULES_MAX_VAR_CHARS) {
          ctx.log(`${where}: "${name}" would be longer than ${RULES_MAX_VAR_CHARS} characters; left as it was`);
        } else {
          vars.set(name, next);
        }
      }
    } else if (action.kind === 'add') {
      for (const [name, value] of action.values) {
        const have = vars.get(name);
        const sum = typeof have === 'number' ? have + value : NaN;
        if (Number.isFinite(sum)) vars.set(name, sum);
        else ctx.log(`${where}: "${name}" is ${show(have)}, which cannot be added to`);
      }
    } else {
      ctx.act(action.kind, action.templated ? mapTexts(action.args, '', fill) : action.args, where);
    }
  });
}
