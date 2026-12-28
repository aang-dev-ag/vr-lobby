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
 * The decision is taken from the tool call's `kind`, `locations`, `rawInput` and `content`, never from
 * its title or from what the options are called: those are the agent's own words. It fails closed:
 * whatever is not understood in full is asked.
 *
 * @typedef {import('./host.js').Permission} Permission
 * @typedef {{ auto: string } | { ask: Omit<Permission, 'id'>, optionIds: Map<string, string> }} Decision
 *   `auto`: the agent's option id to answer with. `optionIds`: our option id → the agent's.
 */

export const MAX_DETAIL_LINES = 8;
export const MAX_DETAIL_CHARS = 200;
const MAX_OPTIONS = 8;
/** A command longer than this is not shown whole: about three lines. */
const LONG_VALUE = 520;
/** More files than this in one call are not looked at one by one: the player is asked. */
const MAX_PATHS = 64;
const MAX_DEPTH = 6;
const OPTION_KINDS = ['allow_once', 'allow_always', 'reject_once', 'reject_always'];

/*
 * What `rawInput` may hold for a call to be allowed without asking. This fails closed: ONE field that is
 * not listed here, or not of the type given here, and the player is asked. The names are those of the
 * read, search and edit tools of common coding agents (`file_path`, `old_string`, `new_string`,
 * `replace_all`; `filePath`, `oldString`; `path`, `oldText`; `old_str`, `file_text`; `edits: [{…}]`),
 * compared without case, `_` and `-`. A `diff` or `patch` is not listed, as its text names files of its
 * own; nor are `cwd` and the like, as they change what a relative path means.
 */

/** @param {string[]} list */
const names = (...list) => new Set(list);
/** The file or directory a tool works on: a string, which has to be inside the allowed tree. */
const PATH_KEYS = names(
  'path', 'filepath', 'file', 'filename', 'abspath', 'absolutepath', 'notebookpath', 'targetfile', 'target', 'destination', 'oldpath', 'newpath',
  'directory', 'dir',
);
/** Also paths, but as lists; shown to the player, never allowed without asking. */
const PATH_LIST_KEYS = names('paths', 'files', 'filepaths', 'filenames');
/** What an edit takes away and puts there: any text. For edits only. */
const TEXT_KEYS = names(
  'content', 'contents', 'text', 'filetext', 'oldstring', 'newstring', 'oldstr', 'newstr', 'oldtext', 'newtext', 'newsource',
);
/** What a search looks for. It may be a file pattern, so it must not lead out of the tree either. */
const PATTERN_KEYS = names('pattern', 'glob', 'include', 'query', 'regex');
/** Numbers, switches and short words that only say how. `a`, `b`, `c`, `i`, `n` are Grep's `-A` and so on. */
const SETTING_KEYS = names(
  'replaceall', 'expectedreplacements', 'offset', 'limit', 'line', 'startline', 'endline', 'headlimit', 'multiline', 'outputmode', 'type',
  'celltype', 'editmode', 'cellid', 'a', 'b', 'c', 'i', 'n',
);
/** Fields that mean the tool runs something or reaches out, whatever it calls its kind. Shown first. */
const COMMAND_KEYS = names('command', 'cmd', 'commandline', 'script', 'shell');
const ADDRESS_KEYS = names('url', 'uri');
const ARGUMENT_KEYS = names('args', 'arguments', 'argv');
const PLACE_KEYS = names('cwd', 'workdir', 'workingdirectory');

/** @param {string} key */
const plainKey = (key) => key.toLowerCase().replace(/[_-]/g, '');

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {unknown} value */
function asJson(value) {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return '(cannot be shown)';
  }
}

/** A command or its arguments as one would type them. @param {unknown} value */
function asWords(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value.join(' ');
  return asJson(value);
}

/**
 * Whether a path means what `resolve()` makes of it. A tool may expand `~`, `$HOME`, `%USERPROFILE%`,
 * patterns and `file:` addresses, which here would pass for odd names inside the workspace.
 * @param {string} path @param {string} cwd
 */
function isPlainPath(path, cwd) {
  if (path !== path.trim() || /[\u0000-\u001F\u007F]/.test(path)) return false;
  // The workspace's own path is the host's, whatever characters are in it.
  const below = path.startsWith(cwd) ? path.slice(cwd.length) : path;
  if (/[$%`*?{}]/.test(below) || /^[~@]/.test(below)) return false;
  if (process.platform === 'win32') return isAbsolute(path) || !/^[a-z][a-z0-9+.-]*:/i.test(path);
  return !below.includes('\\') && !/^[a-z][a-z0-9+.-]*:/i.test(path);
}

/** A search pattern in which no alternative starts elsewhere or climbs out. @param {string} pattern */
const isPlainPattern = (pattern) => !pattern.includes('..') && !/(^|[{,(|!])\s*([/\\~$%]|[a-z][a-z0-9+.-]*:)/i.test(pattern);

/**
 * Whether every field is on the lists above. The paths are checked by the caller.
 * @param {unknown} rawInput @param {string} kind  `read`, `search` or `edit`. @param {boolean} [nested]
 * @returns {boolean}
 */
function isHarmless(rawInput, kind, nested = false) {
  if (rawInput == null) return !nested;
  if (!isObject(rawInput)) return false;
  return Object.entries(rawInput).every(([name, value]) => {
    const key = plainKey(name);
    // A "read" that brings text along is no read.
    if (key === 'edits') return kind === 'edit' && !nested && Array.isArray(value) && value.every((v) => isHarmless(v, kind, true));
    if (PATH_KEYS.has(key)) return value === null || (typeof value === 'string' && value !== '');
    if (TEXT_KEYS.has(key)) return kind === 'edit' && (value === null || typeof value === 'string');
    if (PATTERN_KEYS.has(key)) return kind !== 'edit' && (value === null || (typeof value === 'string' && isPlainPattern(value)));
    if (SETTING_KEYS.has(key)) {
      return value === null || typeof value === 'number' || typeof value === 'boolean' || (typeof value === 'string' && /^[\w.-]{0,64}$/.test(value));
    }
    return false;
  });
}

/** Every path named in `rawInput`, at any depth. @param {unknown} rawInput @returns {string[]} */
function pathsIn(rawInput) {
  /** @type {string[]} */
  const found = [];
  /** @param {unknown} value @param {boolean} isPath @param {number} depth */
  const walk = (value, isPath, depth) => {
    if (depth > MAX_DEPTH || found.length > MAX_PATHS) return;
    if (typeof value === 'string') {
      if (isPath && value) found.push(value);
    } else if (Array.isArray(value)) {
      for (const v of value) walk(v, isPath, depth + 1);
    } else if (isObject(value)) {
      for (const [name, v] of Object.entries(value)) {
        const key = plainKey(name);
        walk(v, PATH_KEYS.has(key) || PATH_LIST_KEYS.has(key), depth + 1);
      }
    }
  };
  walk(rawInput, false, 0);
  return found;
}

/**
 * The last line when not everything fits: what is not shown, by name.
 * @param {string[]} fields  Their labels. @param {number} files  How many are left out. @param {boolean} more  Others are shown.
 */
function notShown(fields, files, more) {
  // The names are the agent's own: an odd one is quoted, so that it cannot pass for the words around it.
  const names = [...new Set(fields.map((f) => (/^[\w.-]+$/.test(f) ? f : asJson(f))))];
  const rest = files > 0 ? `${files}${more ? ' more' : ''} file${files === 1 ? '' : 's'}` : '';
  if (names.length === 0) return `not shown: ${rest}`;
  const count = `(${fields.length} field${fields.length === 1 ? '' : 's'})${rest ? `, ${rest}` : ''}`;
  for (let n = names.length; ; n--) {
    const list = names.slice(0, n).join(', ');
    const line = `not shown: ${n === names.length ? list : `${list}${n > 0 ? ', ' : ''}…`} ${count}`;
    if (line.length <= MAX_DETAIL_CHARS || n === 0) return line;
  }
}

/** @param {string} cwd @param {string} path */
function shown(cwd, path) {
  if (!isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : path;
}

/**
 * A field as lines. What is too long loses its middle, and says so: never its end, where `; rm -rf ~`
 * would hide.
 * @param {string} label @param {string} value @param {number} [max]  Default: what fits in one line.
 */
function fieldLines(label, value, max) {
  // No limit here: cutting the end off is what must not happen.
  let rest = cleanLine(value, value.length + 1);
  const limit = max ?? MAX_DETAIL_CHARS - label.length - 2;
  if (rest.length > limit) {
    // In a single line the words about it have to fit, too.
    const keep = max === undefined ? limit - 40 : limit;
    const head = Math.floor(keep * 0.6);
    const tail = keep - head;
    rest = `${rest.slice(0, head)} …(${rest.length - keep} characters not shown)… ${rest.slice(-tail)}`;
  }
  /** @type {string[]} */
  const lines = [];
  while (rest) {
    let room = MAX_DETAIL_CHARS - (lines.length === 0 ? label.length + 2 : 2);
    const last = rest.charCodeAt(room - 1);
    if (last >= 0xd800 && last <= 0xdbff) room--; // Not through the middle of a character.
    lines.push(`${lines.length === 0 ? `${label}: ` : '  '}${rest.slice(0, room)}`);
    rest = rest.slice(room);
  }
  return lines;
}

/**
 * The lines under a permission's title: what would run, on which files, where, and whatever else the agent
 * said, in this order. What does not fit is named in the last line, so that nothing it asks for goes unmentioned.
 * @param {Record<string, unknown>} toolCall @param {string[]} paths  All that are named anywhere in it. @param {string} cwd
 */
function detailLines(toolCall, paths, cwd) {
  const { rawInput } = toolCall;
  const fields = isObject(rawInput) ? Object.entries(rawInput).map(([name, value]) => ({ name, key: plainKey(name), value })) : [];
  const label = (/** @type {string} */ name) => cleanLine(name, 40) || '(no name)';

  /** One thing that is shown whole or not at all. @typedef {{ name: string, lines: string[] }} Item */
  /** What runs, or is reached. @type {Item[]} */
  const main = [];
  /** @type {Item[]} */
  const place = [];
  /** @type {Item[]} */
  const others = [];
  /** Text and settings of a known kind: last, as they matter least. @type {Item[]} */
  const known = [];

  const commands = fields.filter((f) => COMMAND_KEYS.has(f.key) && f.value != null);
  const args = fields.filter((f) => ARGUMENT_KEYS.has(f.key) && f.value != null);
  /** Told in lines of their own already. */
  const told = new Set(commands.length > 0 ? [...commands, ...args] : commands);
  const long = commands.length > 1 ? undefined : LONG_VALUE;
  commands.forEach((f, i) => {
    const words = [f.value, ...(i === 0 ? args.map((a) => a.value) : [])].map(asWords).join(' ');
    main.push({ name: label(f.name), lines: fieldLines('command', words, long) });
  });
  if (rawInput != null && !isObject(rawInput)) main.push({ name: 'input', lines: fieldLines('input', asWords(rawInput), LONG_VALUE) });
  for (const f of fields) {
    if (typeof f.value !== 'string' || !f.value) continue;
    if (ADDRESS_KEYS.has(f.key)) main.push({ name: label(f.name), lines: fieldLines('address', f.value) });
    else if (PLACE_KEYS.has(f.key)) place.push({ name: label(f.name), lines: fieldLines('in', shown(cwd, f.value)) });
    else if (!PATH_KEYS.has(f.key)) continue;
    told.add(f);
  }
  /** @type {Item[]} */
  const files = [...new Set(paths)].map((p) => ({ name: 'file', lines: fieldLines('file', shown(cwd, p)) }));
  for (const f of fields) {
    if (told.has(f)) continue;
    const list = TEXT_KEYS.has(f.key) || PATTERN_KEYS.has(f.key) || SETTING_KEYS.has(f.key) || f.key === 'edits' ? known : others;
    list.push({ name: label(f.name), lines: fieldLines(label(f.name), asJson(f.value)) });
  }
  if (toolCall.locations != null && !(Array.isArray(toolCall.locations) && toolCall.locations.every((l) => isObject(l) && typeof l.path === 'string'))) {
    others.push({ name: 'locations', lines: fieldLines('locations', asJson(toolCall.locations)) });
  }
  for (const c of Array.isArray(toolCall.content) ? toolCall.content : toolCall.content == null ? [] : [toolCall.content]) {
    if (isObject(c) && c.type === 'diff' && typeof c.path === 'string' && c.path) continue; // Among the files.
    if (isObject(c) && isObject(c.content) && typeof c.content.text === 'string') others.push({ name: 'text', lines: fieldLines('text', c.content.text) });
    else others.push({ name: 'content', lines: fieldLines('content', asJson(c)) });
  }

  const rest = [...place, ...others, ...known];
  /** @param {Item[]} items */
  const linesOf = (items) => items.flatMap((i) => i.lines);
  const all = linesOf([...main, ...files, ...rest]);
  if (all.length === 0) return ['The agent gave no details of what it would do.'];
  if (all.length <= MAX_DETAIL_LINES) return all;

  // Not everything fits, and the last line says what is missing. The first command always does: it has at most four lines.
  let room = MAX_DETAIL_LINES - 1;
  /** @type {string[]} */
  const missing = [];
  /** @param {Item[]} items @param {number} most  Lines. @returns {Item[]}  Those that fit; the others are noted. */
  const fit = (items, most) => items.filter((item) => {
    const fits = item.lines.length > 0 && item.lines.length <= most;
    if (fits) {
      most -= item.lines.length;
      room -= item.lines.length;
    } else if (item.lines.length > 0) missing.push(item.name);
    return fits;
  });
  const runs = fit(main, room);
  // A long list of files must not push out the rest, nor the other way round.
  const shownFiles = files.slice(0, Math.max(0, room - Math.min(linesOf(rest).length, Math.ceil(room / 2))));
  room -= shownFiles.length;
  const shownRest = fit(rest, room);
  return [...linesOf([...runs, ...shownFiles, ...shownRest]), notShown(missing, files.length - shownFiles.length, shownFiles.length > 0)];
}

/**
 * The tool of the bridge's own MCP server that a call is for, if the agent's program says so in a form that is known.
 *
 * Not from the title, which for a command is the command, so the model's own words. What is read here the agent's
 * program writes itself, from the tool that is really called: the model can choose the tool, not what is said of it.
 * Known so far is the Claude adapter (seen 2026-12-27, `claude-agent-acp` as `npx` installed it):
 * `_meta.claudeCode = { toolName: 'mcp__<server>__<tool>', mcpServer: { name: '<server>', source: 'dynamic' } }`.
 * `dynamic` is a server the session was given, as the bridge gives its own; one of the same name from the player's
 * settings has another source and is asked about. Every other agent: undefined, and the player is asked.
 * @param {Record<string, unknown>} toolCall @param {string} server
 * @returns {string | undefined}
 */
function ownToolOf(toolCall, server) {
  const meta = isObject(toolCall._meta) ? toolCall._meta.claudeCode : undefined;
  if (!isObject(meta) || !isObject(meta.mcpServer) || typeof meta.toolName !== 'string') return undefined;
  if (meta.mcpServer.name !== server || meta.mcpServer.source !== 'dynamic') return undefined;
  const prefix = `mcp__${server}__`;
  if (!meta.toolName.startsWith(prefix)) return undefined;
  // Where the call names its tool a second time, the two have to agree.
  if (toolCall.name !== undefined && toolCall.name !== meta.toolName) return undefined;
  return meta.toolName.slice(prefix.length);
}

/**
 * @param {unknown} params  The request, as the agent sent it. Checked here.
 * @param {object} policy
 * @param {string} policy.cwd  The workspace: reads and searches inside it need no question.
 * @param {string} [policy.uiDir]  The tree whose edits need no question.
 * @param {boolean} [policy.autoAllowEdits]  False: ask for every edit.
 * @param {{ server: string, allow: readonly string[] }} [policy.ownTools]  The bridge's own MCP server, as the agent was
 *   given it, and those of its tools that need no question. The bridge checks their arguments itself.
 * @param {string[]} [policy.readDirs]  Folders of the player's, absolute: reads and searches inside them need no question either.
 * @returns {Promise<Decision>}
 */
export async function decidePermission(params, { cwd, uiDir, autoAllowEdits = true, ownTools, readDirs = [] }) {
  const request = isObject(params) ? params : {};
  const toolCall = isObject(request.toolCall) ? request.toolCall : {};
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind : 'other';
  const { rawInput } = toolCall;
  const ownTool = ownTools ? ownToolOf(toolCall, ownTools.server) : undefined;

  /** @type {string[]} */
  const paths = [];
  // Only what is understood in full is ever allowed without asking.
  let understood = isHarmless(rawInput, kind);
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (isObject(loc) && typeof loc.path === 'string' && loc.path) paths.push(loc.path);
      else understood = false;
    }
  }
  // Without a place it is not known what the call is about.
  if (paths.length === 0) understood = false;
  paths.push(...pathsIn(rawInput));
  if (Array.isArray(toolCall.content)) {
    for (const c of toolCall.content) {
      if (isObject(c) && c.type === 'diff' && typeof c.path === 'string' && c.path) {
        paths.push(c.path);
        if (kind !== 'edit') understood = false;
      } else understood = false;
    }
  } else if (toolCall.content != null) understood = false;
  if (paths.length > MAX_PATHS) understood = false;

  /** @type {Array<{ optionId: string, name: string, kind: string }>} */
  const offered = [];
  if (Array.isArray(request.options)) {
    for (const o of request.options) {
      if (isObject(o) && typeof o.optionId === 'string' && typeof o.kind === 'string' && OPTION_KINDS.includes(o.kind)) {
        offered.push({ optionId: o.optionId, name: typeof o.name === 'string' ? o.name : '', kind: o.kind });
      }
    }
  }

  const reading = kind === 'read' || kind === 'search';
  const root = reading ? cwd : kind === 'edit' && autoAllowEdits ? uiDir : undefined;
  // The player's project folders are read like the workspace. A change in one of them is always asked.
  const roots = root ? [root, ...(reading ? readDirs : [])] : [];
  const once = offered.find((o) => o.kind === 'allow_once');
  if (once && ownTool !== undefined && ownTools?.allow.includes(ownTool)) return { auto: once.optionId };
  if (root && once && understood) {
    let inside = true;
    for (const p of paths) {
      let found = false;
      if (isPlainPath(p, cwd)) for (const dir of roots) if ((found = (await locateInside(dir, p, cwd)) !== null)) break;
      if (!found) {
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
      detail: detailLines(toolCall, paths, cwd),
      options,
    },
    optionIds,
  };
}
