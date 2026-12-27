import { isAbsolute, relative, sep } from 'node:path';
import { locateInside } from './workspaceFs.js';
import { cleanLine } from './text.js';

/**
 * What to do with a `session/request_permission`.
 *
 * ACP permissions are advisory: an agent asks because it chooses to. So this is not what keeps an
 * agent in its workspace; it is what keeps the player from being asked about every edit of the
 * panel, and makes sure they are asked about everything else.
 *
 * The decision is taken from the tool call's `kind`, `locations` and `rawInput`, never from its
 * title or from what the options are called: those are the agent's own words.
 *
 * @typedef {import('./host.js').Permission} Permission
 * @typedef {{ auto: string } | { ask: Omit<Permission, 'id'>, optionIds: Map<string, string> }} Decision
 *   `auto`: the agent's option id to answer with. `optionIds`: our option id → the agent's.
 */

export const MAX_DETAIL_LINES = 8;
export const MAX_DETAIL_CHARS = 200;
const MAX_OPTIONS = 8;
/** A command or path longer than this is not shown whole: about three lines. */
const LONG_VALUE = 520;
const OPTION_KINDS = ['allow_once', 'allow_always', 'reject_once', 'reject_always'];

/** Fields of `rawInput` in which agents put the file a tool works on. */
const PATH_KEYS = ['path', 'file_path', 'filePath', 'filepath', 'file', 'abs_path', 'absPath', 'notebook_path', 'target', 'destination', 'old_path', 'new_path'];
/** Fields that mean the tool runs something or reaches out, whatever it calls its kind. */
const ACTION_KEYS = ['command', 'cmd', 'script', 'shell', 'url', 'uri'];

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {unknown} value @returns {string | undefined} */
function asCommand(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value.join(' ');
  return undefined;
}

/** @param {string} cwd @param {string} path */
function shown(cwd, path) {
  if (!isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : path;
}

/**
 * The lines under a permission's title: what would run, and on which files.
 * @param {unknown} rawInput @param {string[]} paths @param {string} cwd
 */
function detailLines(rawInput, paths, cwd) {
  /** @type {string[]} */
  const lines = [];
  /** @param {string} label @param {string} value */
  const add = (label, value) => {
    // What is too long loses its middle, and says so: never its end, where `; rm -rf ~` would hide.
    let rest = cleanLine(value, 1_000_000);
    if (rest.length > LONG_VALUE) {
      const head = Math.floor(LONG_VALUE * 0.6);
      const tail = LONG_VALUE - head;
      rest = `${rest.slice(0, head)} …(${rest.length - LONG_VALUE} characters not shown)… ${rest.slice(-tail)}`;
    }
    let first = true;
    while (rest) {
      let room = MAX_DETAIL_CHARS - (first ? label.length + 2 : 2);
      const last = rest.charCodeAt(room - 1);
      if (last >= 0xd800 && last <= 0xdbff) room--; // Not through the middle of a character.
      const line = `${first ? `${label}: ` : '  '}${rest.slice(0, room)}`;
      if (!lines.includes(line)) lines.push(line);
      rest = rest.slice(room);
      first = false;
    }
  };
  if (typeof rawInput === 'string') add('input', rawInput);
  if (isObject(rawInput)) {
    for (const k of ACTION_KEYS) {
      const command = asCommand(rawInput[k]);
      if (command) add(k === 'url' || k === 'uri' ? 'address' : 'command', command);
    }
    for (const k of ['cwd', 'workdir']) if (typeof rawInput[k] === 'string') add('in', shown(cwd, /** @type {string} */ (rawInput[k])));
  }
  for (const p of paths) add('file', shown(cwd, p));
  if (lines.length <= MAX_DETAIL_LINES) return lines;
  return [...lines.slice(0, MAX_DETAIL_LINES - 1), `… and ${lines.length - MAX_DETAIL_LINES + 1} more lines`];
}

/**
 * @param {unknown} params  The request, as the agent sent it. Checked here.
 * @param {object} policy
 * @param {string} policy.cwd  The workspace: reads and searches inside it need no question.
 * @param {string} [policy.uiDir]  The tree whose edits need no question.
 * @param {boolean} [policy.autoAllowEdits]  False: ask for every edit.
 * @returns {Promise<Decision>}
 */
export async function decidePermission(params, { cwd, uiDir, autoAllowEdits = true }) {
  const request = isObject(params) ? params : {};
  const toolCall = isObject(request.toolCall) ? request.toolCall : {};
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind : 'other';
  const rawInput = toolCall.rawInput;

  /** @type {string[]} */
  const paths = [];
  let unreadable = false;
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (isObject(loc) && typeof loc.path === 'string' && loc.path) paths.push(loc.path);
      else unreadable = true;
    }
  } else if (toolCall.locations != null) unreadable = true;
  const located = paths.length;
  let acts = false;
  if (isObject(rawInput)) {
    for (const k of PATH_KEYS) {
      const v = rawInput[k];
      if (typeof v === 'string' && v && !paths.includes(v)) paths.push(v);
    }
    acts = ACTION_KEYS.some((k) => rawInput[k] != null);
  }

  /** @type {Array<{ optionId: string, name: string, kind: string }>} */
  const offered = [];
  if (Array.isArray(request.options)) {
    for (const o of request.options) {
      if (isObject(o) && typeof o.optionId === 'string' && typeof o.kind === 'string' && OPTION_KINDS.includes(o.kind)) {
        offered.push({ optionId: o.optionId, name: typeof o.name === 'string' ? o.name : '', kind: o.kind });
      }
    }
  }

  const root = kind === 'read' || kind === 'search' ? cwd : kind === 'edit' && autoAllowEdits ? uiDir : undefined;
  const once = offered.find((o) => o.kind === 'allow_once');
  if (root && once && located > 0 && !unreadable && !acts) {
    let inside = true;
    for (const p of paths) {
      if (!(await locateInside(root, p, cwd))) {
        inside = false;
        break;
      }
    }
    if (inside) return { auto: once.optionId };
  }

  /** @type {Map<string, string>} */
  const optionIds = new Map();
  const options = offered.slice(0, MAX_OPTIONS).map((o, i) => {
    const id = `o${i + 1}`;
    optionIds.set(id, o.optionId);
    return { id, name: cleanLine(o.name, 60) || o.kind.replace('_', ' '), kind: /** @type {Permission['options'][number]['kind']} */ (o.kind) };
  });
  return {
    ask: {
      title: cleanLine(toolCall.title, MAX_DETAIL_CHARS) || `The agent wants to use a tool (${cleanLine(kind, 40)})`,
      kind: cleanLine(kind, 40) || 'other',
      detail: detailLines(rawInput, paths, cwd),
      options,
    },
    optionIds,
  };
}
