/**
 * What to do with a `session/request_permission`.
 *
 * ACP permissions are advisory: an agent asks because it chooses to. So this is not what keeps an agent
 * in its workspace; it is what keeps the player from being asked about every file the agent reads there
 * and every use of the room's tools, and makes sure they are asked about everything else.
 *
 * The decision is taken from the tool call's `kind`, `locations`, `rawInput` and `content`, never from
 * its title or from what the options are called: those are the agent's own words. It fails closed:
 * whatever is not understood in full is asked. No change of a file is ever allowed without asking.
 *
 * A page cannot follow symbolic links, so "inside the workspace" is a matter of the path alone.
 */
import {
  cleanText,
  MAX_DETAIL_CHARS,
  MAX_DETAIL_LINES,
  MAX_PERMISSION_OPTIONS,
  type Permission,
  type PermissionOptionKind,
} from '../../agentUi/types.ts';
import { isObject, type Json } from './client.ts';

/** A command longer than this is not shown whole: about three lines. */
const LONG_VALUE = 520;
/** More files than this in one call are not looked at one by one: the player is asked. */
const MAX_PATHS = 64;
const MAX_DEPTH = 6;

/**
 * The room's tools that the hosted agent uses without the player being asked: they change the room and
 * the panel, which is what the agent is there for, and the page checks every argument. Not among them is
 * `world_upload_asset`, which reads a file of the player's and can show it to their friend,
 * `behavior_save` and `behavior_remove`, which change what other agents load later, or the `puppet_*`
 * tools that act, which a woken agent could use on the players. A new tool is asked about until it is
 * listed here.
 */
export const UNASKED_ROOM_TOOLS: readonly string[] = [
  'world_spawn',
  'world_update',
  'world_remove',
  'world_clear',
  'world_get',
  'world_set_physics',
  'world_events',
  'world_assets',
  'world_play_sound',
  'lobby_next_request',
  'lobby_say',
  'lobby_screenshot',
  'lobby_get_picture',
  'rules_load',
  'rules_unload',
  'rules_list',
  'window_help',
  'window_show',
  'window_patch',
  'window_close',
  'window_list',
  'world_build',
  'puppet_list',
  'puppet_sense',
  'behavior_list',
  'ui_get',
  'ui_set',
  'ui_patch',
  'ui_state_get',
  'ui_state_set',
  'ui_clear',
  'ui_recipes',
  'ui_screenshot',
];

/** The name of the room's MCP server, as an agent is given it. */
export const ROOM_SERVER = 'vr-lobby';

/*
 * What `rawInput` may hold for a call to be allowed without asking. ONE field that is not listed here,
 * or not of the type given here, and the player is asked. The names are those of the read and search
 * tools of common coding agents, compared without case, `_` and `-`. A `diff` or `patch` is not listed,
 * as its text names files of its own; nor are `cwd` and the like, as they change what a relative path
 * means.
 */
const PATH_KEYS = new Set([
  'path',
  'filepath',
  'file',
  'filename',
  'abspath',
  'absolutepath',
  'notebookpath',
  'targetfile',
  'target',
  'destination',
  'oldpath',
  'newpath',
  'directory',
  'dir',
]);
/** Also paths, but as lists; shown to the player, never allowed without asking. */
const PATH_LIST_KEYS = new Set(['paths', 'files', 'filepaths', 'filenames']);
/** What an edit takes away and puts there: shown last. */
const TEXT_KEYS = new Set([
  'content',
  'contents',
  'text',
  'filetext',
  'oldstring',
  'newstring',
  'oldstr',
  'newstr',
  'oldtext',
  'newtext',
  'newsource',
]);
/** What a search looks for. It may be a file pattern, so it must not lead out of the folder either. */
const PATTERN_KEYS = new Set(['pattern', 'glob', 'include', 'query', 'regex']);
/** Numbers, switches and short words that only say how. `a`, `b`, `c`, `i`, `n` are Grep's `-A` and so on. */
const SETTING_KEYS = new Set([
  'replaceall',
  'expectedreplacements',
  'offset',
  'limit',
  'line',
  'startline',
  'endline',
  'headlimit',
  'multiline',
  'outputmode',
  'type',
  'a',
  'b',
  'c',
  'i',
  'n',
  'editmode',
  'celltype',
  'cellid',
]);
/** Fields that mean the tool runs something or reaches out, whatever it calls its kind. Shown first. */
const COMMAND_KEYS = new Set(['command', 'cmd', 'commandline', 'script', 'shell']);
const ADDRESS_KEYS = new Set(['url', 'uri']);
const ARGUMENT_KEYS = new Set(['args', 'arguments', 'argv']);
const PLACE_KEYS = new Set(['cwd', 'workdir', 'workingdirectory']);

const plainKey = (key: string): string => key.toLowerCase().replace(/[_-]/g, '');

/**
 * Finds the tool of the room's MCP server that a call is for, in what the Claude adapter says of it:
 * `_meta.claudeCode = { toolName: 'mcp__<server>__<tool>', mcpServer: { name, source: 'dynamic' } }`.
 * Not from the title, which is the model's own words. `dynamic` is a server the session was given; one
 * of the same name from the player's settings has another source. Every other agent: the player is asked.
 */
export function roomTool(toolCall: Json): string | null {
  const meta = isObject(toolCall._meta) && isObject(toolCall._meta.claudeCode) ? toolCall._meta.claudeCode : null;
  if (!meta || typeof meta.toolName !== 'string') return null;
  const server = isObject(meta.mcpServer) ? meta.mcpServer : {};
  if (server.name !== ROOM_SERVER || server.source !== 'dynamic') return null;
  const prefix = `mcp__${ROOM_SERVER}__`;
  // Where the call names its tool a second time, the two have to agree.
  if (!meta.toolName.startsWith(prefix) || (toolCall.name !== undefined && toolCall.name !== meta.toolName)) return null;
  return meta.toolName.slice(prefix.length);
}

const hasScheme = (text: string): boolean => /^[a-z][a-z0-9+.-]*:/i.test(text);
const isWindowsPath = (path: string): boolean => /^[a-z]:[\\/]/i.test(path);

function stripCwdPrefix(cwd: string, path: string, requireSep: boolean): string | null {
  if (!cwd) return null;
  if (isWindowsPath(cwd)) {
    const root = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    const target = path.replace(/\\/g, '/');
    const rootLower = root.toLowerCase();
    const targetLower = target.toLowerCase();
    if (!requireSep && targetLower === rootLower) return '';
    return targetLower.startsWith(`${rootLower}/`) ? path.slice(root.length + (requireSep ? 1 : 0)) : null;
  }
  const root = cwd === '/' ? '/' : cwd.replace(/\/+$/, '');
  if (root === '/') return requireSep ? (path.startsWith('/') ? path.slice(1) : null) : path;
  if (!requireSep && path === root) return '';
  return path.startsWith(`${root}/`) ? path.slice(root.length + (requireSep ? 1 : 0)) : null;
}

/** Whether a path means what it reads as: a tool may expand `~`, `$HOME`, patterns and `file:` addresses. */
function isPlainPath(path: string, cwd: string): boolean {
  if (path !== path.trim() || /\p{Cc}/u.test(path)) return false;
  // The workspace's own path is the bridge's, whatever characters are in it.
  const below = stripCwdPrefix(cwd, path, false) ?? path;
  if (/[$%`*?{}]/.test(below) || below.startsWith('~') || below.startsWith('@')) return false;
  if (isWindowsPath(cwd)) return isWindowsPath(path) || !hasScheme(path);
  return !below.includes('\\') && !hasScheme(below);
}

/** Whether `path`, absolute or relative to `cwd`, is inside `cwd`. One that climbs with `..` never is. */
export function isInside(cwd: string, path: string): boolean {
  if (!cwd || !path || !isPlainPath(path, cwd)) return false;
  const windows = isWindowsPath(cwd);
  const parts = (p: string): string[] => (windows ? p.toLowerCase().split(/[\\/]/) : p.split('/')).filter((s) => s !== '' && s !== '.');
  const root = parts(cwd);
  // A filesystem root as the workspace would hold everything.
  if (root.length < (windows ? 2 : 1)) return false;
  const absolute = windows ? isWindowsPath(path) : path.startsWith('/');
  if (windows && !absolute && /^[\\/]/.test(path)) return false;
  const asked = parts(path);
  if (asked.includes('..')) return false;
  return !absolute || root.every((part, i) => asked[i] === part);
}

/** A search pattern in which no alternative starts elsewhere or climbs out. */
function isPlainPattern(pattern: string): boolean {
  if (pattern.includes('..')) return false;
  return pattern.split(/[{,(|!]/).every((piece) => {
    const rest = piece.trimStart();
    return !/^[/\\~$%]/.test(rest) && !hasScheme(rest);
  });
}

const isWord = (text: string): boolean => /^[A-Za-z0-9_.-]{0,64}$/.test(text);

function isHarmlessField(key: string, value: unknown): boolean {
  if (value === null) return true;
  if (PATH_KEYS.has(key)) return typeof value === 'string' && value !== '';
  if (PATTERN_KEYS.has(key)) return typeof value === 'string' && isPlainPattern(value);
  // A "read" that brings text along is no read.
  if (!SETTING_KEYS.has(key)) return false;
  return typeof value === 'number' || typeof value === 'boolean' || (typeof value === 'string' && isWord(value));
}

/** Whether every field of a read or a search is on the lists above. The paths are checked by the caller. */
function isHarmless(rawInput: unknown): boolean {
  if (rawInput === undefined || rawInput === null) return true;
  return isObject(rawInput) && Object.entries(rawInput).every(([name, value]) => isHarmlessField(plainKey(name), value));
}

/** Every path named in `rawInput`, at any depth. */
function pathsIn(value: unknown, isPath: boolean, depth: number, found: string[]): string[] {
  if (depth > MAX_DEPTH || found.length > MAX_PATHS) return found;
  if (typeof value === 'string') {
    if (isPath && value !== '') found.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) pathsIn(item, isPath, depth + 1, found);
  } else if (isObject(value)) {
    for (const [name, item] of Object.entries(value)) {
      const key = plainKey(name);
      pathsIn(item, PATH_KEYS.has(key) || PATH_LIST_KEYS.has(key), depth + 1, found);
    }
  }
  return found;
}

/** The paths of a call, and whether everything about where it works was understood. */
function pathsOf(toolCall: Json): { paths: string[]; understood: boolean } {
  const paths: string[] = [];
  let understood = isHarmless(toolCall.rawInput);
  const locations = toolCall.locations;
  if (Array.isArray(locations)) {
    for (const location of locations) {
      const path = isObject(location) && typeof location.path === 'string' ? location.path : '';
      if (path) paths.push(path);
      else understood = false;
    }
  } else if (locations !== undefined && locations !== null) {
    understood = false;
  }
  // Without a place it is not known what the call is about.
  if (paths.length === 0) understood = false;
  pathsIn(toolCall.rawInput, false, 0, paths);
  const content = toolCall.content;
  if (Array.isArray(content)) {
    for (const piece of content) {
      // A diff is a change, whatever the kind says; anything else is not understood.
      understood = false;
      if (isObject(piece) && piece.type === 'diff' && typeof piece.path === 'string' && piece.path) paths.push(piece.path);
    }
  } else if (content !== undefined && content !== null) {
    understood = false;
  }
  return { paths, understood: understood && paths.length <= MAX_PATHS };
}

// --- What the player is shown.

const asJson = (value: unknown): string => JSON.stringify(value) ?? String(value);

/** A command or its arguments as one would type them. */
function asWords(value: unknown): string {
  if (typeof value === 'string') return value;
  return Array.isArray(value) && value.every((v) => typeof v === 'string') ? value.join(' ') : asJson(value);
}

/** Never half a character. */
const headOf = (text: string, max: number): string => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
const tailOf = (text: string, max: number): string => text.slice(Math.max(0, text.length - max)).replace(/^[\uDC00-\uDFFF]/, '');

/**
 * A field as lines. What is too long loses its middle, and says so: never its end, where a second
 * command could hide. Without `max`, what fits in one line.
 */
function fieldLines(label: string, value: string, max?: number): string[] {
  // No limit here: cutting the end off is what must not happen.
  let rest = cleanText(value.replace(/\s+/g, ' '), value.length + 1).trim();
  const limit = max ?? MAX_DETAIL_CHARS - label.length - 2;
  if (rest.length > limit) {
    // In a single line the words about it have to fit, too.
    const keep = max ?? limit - 40;
    const head = headOf(rest, Math.floor((keep * 3) / 5));
    const tail = tailOf(rest, keep - Math.floor((keep * 3) / 5));
    rest = `${head} …(${rest.length - head.length - tail.length} characters not shown)… ${tail}`;
  }
  const lines: string[] = [];
  while (rest.length > 0) {
    const prefix = lines.length === 0 ? `${label}: ` : '  ';
    const part = headOf(rest, Math.max(2, MAX_DETAIL_CHARS - prefix.length));
    lines.push(prefix + part);
    rest = rest.slice(part.length);
  }
  return lines;
}

/** One thing that is shown whole or not at all. */
interface Item {
  name: string;
  lines: string[];
}

const labelOf = (name: string): string => cleanText(name, 40) || '(no name)';
const item = (name: string, label: string, value: string, max?: number): Item => ({ name, lines: fieldLines(label, value, max) });

function shownPath(cwd: string, path: string): string {
  const below = stripCwdPrefix(cwd, path, true);
  return below && !below.split(/[\\/]/).includes('..') ? below : path;
}

/** The last line when not everything fits: what is not shown, by name. */
function notShown(fields: string[], files: number, more: boolean): string {
  // The names are the agent's own: an odd one is quoted, so that it cannot pass for the words around it.
  const names = [...new Set(fields.map((f) => (/^[A-Za-z0-9_.-]+$/.test(f) ? f : asJson(f))))];
  const rest = files > 0 ? `${files}${more ? ' more' : ''} file${files === 1 ? '' : 's'}` : '';
  if (names.length === 0) return `not shown: ${rest}`;
  const count = `(${fields.length} field${fields.length === 1 ? '' : 's'})${rest ? ', ' : ''}${rest}`;
  for (let n = names.length; ; n--) {
    const list = [...names.slice(0, n), ...(n < names.length ? ['…'] : [])].join(', ');
    const line = `not shown: ${list} ${count}`;
    if (line.length <= MAX_DETAIL_CHARS || n === 0) return line.slice(0, MAX_DETAIL_CHARS);
  }
}

interface Parts {
  /** What runs, or is reached. */
  main: Item[];
  files: Item[];
  rest: Item[];
}

function partsOf(toolCall: Json, paths: readonly string[], cwd: string): Parts {
  const rawInput = toolCall.rawInput;
  const fields = isObject(rawInput) ? Object.entries(rawInput).map(([name, value]) => ({ name, key: plainKey(name), value })) : [];
  const main: Item[] = [];
  const place: Item[] = [];
  const others: Item[] = [];
  // Text and settings of a known kind: last, as they matter least.
  const known: Item[] = [];
  const present = (keys: Set<string>) => fields.filter((f) => keys.has(f.key) && f.value !== null);
  const commands = present(COMMAND_KEYS);
  const args = present(ARGUMENT_KEYS);
  // Told in lines of their own already.
  const told = new Set<string>([...commands, ...(commands.length ? args : [])].map((f) => f.name));
  commands.forEach((f, i) => {
    const words = [asWords(f.value), ...(i === 0 ? args.map((a) => asWords(a.value)) : [])].join(' ');
    main.push(item(labelOf(f.name), 'command', words, commands.length <= 1 ? LONG_VALUE : undefined));
  });
  if (rawInput !== undefined && rawInput !== null && !isObject(rawInput)) main.push(item('input', 'input', asWords(rawInput), LONG_VALUE));
  for (const { name, key, value } of fields) {
    if (typeof value !== 'string' || value === '') continue;
    if (ADDRESS_KEYS.has(key)) main.push(item(labelOf(name), 'address', value));
    else if (PLACE_KEYS.has(key)) place.push(item(labelOf(name), 'in', shownPath(cwd, value)));
    else if (!PATH_KEYS.has(key)) continue;
    told.add(name);
  }
  for (const { name, key, value } of fields) {
    if (told.has(name)) continue;
    const list = TEXT_KEYS.has(key) || PATTERN_KEYS.has(key) || SETTING_KEYS.has(key) || key === 'edits' ? known : others;
    list.push(item(labelOf(name), labelOf(name), asJson(value)));
  }
  others.push(...unreadParts(toolCall));
  const files = [...new Set(paths)].map((p) => item('file', 'file', shownPath(cwd, p)));
  return { main, files, rest: [...place, ...others, ...known] };
}

/** Locations that could not be read, and what came as content. */
function unreadParts(toolCall: Json): Item[] {
  const out: Item[] = [];
  const locations = toolCall.locations;
  const read =
    locations === undefined ||
    locations === null ||
    (Array.isArray(locations) && locations.every((l) => isObject(l) && typeof l.path === 'string'));
  if (!read) out.push(item('locations', 'locations', asJson(locations)));
  const content = toolCall.content;
  const pieces: unknown[] = Array.isArray(content) ? content : content === undefined || content === null ? [] : [content];
  for (const piece of pieces) {
    // A diff is among the files.
    if (isObject(piece) && piece.type === 'diff' && typeof piece.path === 'string' && piece.path) continue;
    const inner = isObject(piece) && isObject(piece.content) ? piece.content.text : undefined;
    out.push(typeof inner === 'string' ? item('text', 'text', inner) : item('content', 'content', asJson(piece)));
  }
  return out;
}

const linesIn = (items: readonly Item[]): number => items.reduce((n, i) => n + i.lines.length, 0);

/**
 * The lines under a permission's title: what would run, on which files, where, and whatever else the
 * agent said, in this order. What does not fit is named in the last line, so that nothing it asks for
 * goes unmentioned.
 */
function detailLines(toolCall: Json, paths: readonly string[], cwd: string): string[] {
  const { main, files, rest } = partsOf(toolCall, paths, cwd);
  const total = linesIn(main) + linesIn(files) + linesIn(rest);
  if (total === 0) return ['The agent gave no details of what it would do.'];
  if (total <= MAX_DETAIL_LINES) return [...main, ...files, ...rest].flatMap((i) => i.lines);
  // Not everything fits, and the last line says what is missing.
  let room = MAX_DETAIL_LINES - 1;
  const missing: string[] = [];
  const fit = (items: readonly Item[]): string[] =>
    items.flatMap((i) => {
      if (i.lines.length <= room) {
        room -= i.lines.length;
        return i.lines;
      }
      missing.push(i.name);
      return [];
    });
  const runs = fit(main);
  // A long list of files must not push out the rest, nor the other way round.
  const keep = Math.max(0, room - Math.min(linesIn(rest), Math.ceil(room / 2)));
  const shownFiles = files.slice(0, keep);
  room -= shownFiles.length;
  const others = fit(rest);
  return [...runs, ...shownFiles.flatMap((i) => i.lines), ...others, notShown(missing, files.length - shownFiles.length, shownFiles.length > 0)];
}

// --- The decision.

const OPTION_KINDS: readonly string[] = ['allow_once', 'allow_always', 'reject_once', 'reject_always'];

/** A question as the player is to see it, without its id. */
export interface Ask {
  view: Omit<Permission, 'id'>;
  /** Ours → the agent's. */
  optionIds: Record<string, string>;
  /** The agent's id of the option that allows this one call and no other. */
  allowOnce: string | null;
}

export type Decision = { auto: string } | { ask: Ask };

export interface Policy {
  /** The workspace: reads and searches inside it need no question. Empty where it is not known. */
  cwd: string;
  /** The room's tools that need no question. */
  ownTools: readonly string[];
}

/** `params`: the request, as the agent sent it. */
export function decide(params: Json, policy: Policy): Decision {
  const toolCall = isObject(params.toolCall) ? params.toolCall : {};
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind : 'other';
  const offered: Array<{ agentId: string; name: string; kind: PermissionOptionKind }> = [];
  for (const o of Array.isArray(params.options) ? params.options : []) {
    if (!isObject(o) || typeof o.optionId !== 'string' || typeof o.kind !== 'string' || !OPTION_KINDS.includes(o.kind)) continue;
    offered.push({ agentId: o.optionId, name: typeof o.name === 'string' ? o.name : '', kind: o.kind as PermissionOptionKind });
  }
  const once = offered.find((o) => o.kind === 'allow_once')?.agentId ?? null;
  const { paths, understood } = pathsOf(toolCall);
  if (once !== null) {
    const tool = roomTool(toolCall);
    if (tool !== null && policy.ownTools.includes(tool)) return { auto: once };
    if ((kind === 'read' || kind === 'search') && understood && paths.every((p) => isInside(policy.cwd, p))) return { auto: once };
  }
  const optionIds: Record<string, string> = {};
  const options = offered.slice(0, MAX_PERMISSION_OPTIONS).map((o, i) => {
    const id = `o${i + 1}`;
    optionIds[id] = o.agentId;
    return { id, name: cleanText(o.name, 60) || o.kind.replace('_', ' '), kind: o.kind };
  });
  const shownKind = cleanText(kind, 40) || 'other';
  const title = cleanText(toolCall.title, MAX_DETAIL_CHARS) || `The agent wants to use a tool (${shownKind})`;
  return {
    ask: {
      view: { title, kind: shownKind, detail: detailLines(toolCall, paths, policy.cwd), options },
      optionIds,
      allowOnce: once,
    },
  };
}

/** The player's switch for auto-approve, and the confirmation before it goes on. */
export class AutoApprove {
  on = false;
  confirm: string | null = null;
  private serial = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly confirmMs: number,
    private readonly changed: () => void,
  ) {}

  /**
   * The page's wish. True when it was just switched on by the confirmation: then the question the player
   * saw waiting may be allowed with it.
   */
  wish(wish: { on: boolean; id?: string }): boolean {
    let confirmed = false;
    if (!wish.on) {
      this.drop();
      this.on = false;
    } else if (wish.id !== undefined) {
      if (wish.id === this.confirm) {
        this.drop();
        this.on = true;
        confirmed = true;
      }
    } else if (!this.on && this.confirm === null) {
      this.confirm = `c${Date.now().toString(36)}-${++this.serial}`;
      this.timer = setTimeout(() => {
        this.confirm = null;
        this.changed();
      }, this.confirmMs);
    }
    this.changed();
    return confirmed;
  }

  drop(): void {
    clearTimeout(this.timer);
    this.confirm = null;
  }
}
