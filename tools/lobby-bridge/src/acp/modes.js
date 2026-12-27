import { cleanLine, clip } from './text.js';

/**
 * The permission modes of an agent's session, and which of them ask the player.
 *
 * An agent asks for permission because it chooses to, and many have a mode in which they do not. The bridge
 * keeps the session in one that asks (`host.js`); here is what it goes by. It fails closed: a mode that is not
 * known to ask counts as one that may not.
 *
 * ACP v1 has two ways to say it, and an agent may use both for the same thing: `modes` (`session/set_mode`,
 * `current_mode_update`), and a select among the `configOptions` (`session/set_config_option`,
 * `config_option_update`) whose `category` is `mode`.
 *
 * @typedef {{ id: string, name: string }} Mode
 * @typedef {'asking' | 'auto' | 'unknown'} ModeClass
 *
 * @typedef {object} Selector  One place where the agent keeps a mode.
 * @property {string | null} configId  Of the config option; null: the session's own `modes`.
 * @property {string} current
 * @property {Mode[]} available
 * @property {boolean} said  The agent has named the current one since `awaiting`.
 *
 * @typedef {object} ModeRules
 * @property {string} [mode]  The player's own choice (`--acp-mode`): the only one that will do.
 * @property {string} [askMode]  From the catalog: the mode of this agent that asks.
 * @property {string[]} [autoModes]  From the catalog: modes of this agent that decide by themselves, whatever they are called.
 */

export const MAX_MODE_CHARS = 40;
const MAX_ID_CHARS = 200;
const MAX_MODES = 64;

/** Without case and punctuation: `auto-edit`, `autoEdit` and `auto_edit` are one. @param {string} text */
const plain = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Modes in which the agent decides, by id or name. A mode that is called like one of these never passes for an asking one. */
const AUTO = new Set([
  'auto', 'autopilot', 'autoreview', 'autoapprove', 'autorun', 'autoedit', 'autoaccept', 'autoacceptedits', 'acceptedits', 'acceptall',
  'approveall', 'allowall', 'bypass', 'bypasspermissions', 'dontask', 'neverask', 'never', 'yolo', 'fullaccess', 'agentfullaccess',
  'dangerfullaccess', 'fullauto', 'unrestricted',
]);
/**
 * Modes that ask, by id, the most useful first. Not here on purpose: `plan`, which changes nothing and so cannot build, and
 * `agent`, `build` and `code`, which say nothing about asking.
 */
const ASKING = ['default', 'manual', 'ask', 'alwaysask', 'readonly'];
/** Levels of thinking, which pi-acp offers as modes. A list of nothing else says nothing about permissions. */
const THINKING = new Set(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
/** Ids of a config option that is a permission mode although its category does not say so. */
const MODE_OPTIONS = new Set(['mode', 'sessionmode', 'permissionmode', 'permissions', 'approvalmode', 'approvalpolicy']);

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** @param {unknown} v @returns {v is string} */
const isId = (v) => typeof v === 'string' && v !== '' && v.length <= MAX_ID_CHARS;

/** @param {unknown} list @param {'id' | 'value'} key @returns {Mode[]} */
function readList(list, key) {
  /** @type {Mode[]} */
  const modes = [];
  for (const m of Array.isArray(list) ? list : []) {
    if (modes.length >= MAX_MODES) break;
    if (!isObject(m)) continue;
    // Options may come in groups.
    if (key === 'value' && Array.isArray(m.options)) modes.push(...readList(m.options, key).slice(0, MAX_MODES - modes.length));
    else if (isId(m[key])) modes.push({ id: m[key], name: typeof m.name === 'string' ? m.name : '' });
  }
  return modes;
}

/** @param {Selector} s */
const isAboutThinking = (s) => s.available.length > 0 && THINKING.has(plain(s.current)) && s.available.every((m) => THINKING.has(plain(m.id)));

/** What the agent last said about its modes. */
export class SessionModes {
  /** @type {Map<string, Selector>} */
  #selectors = new Map();

  /** Another session is being opened. */
  clear() {
    this.#selectors.clear();
  }

  /** Those that are about permissions. */
  get selectors() {
    return [...this.#selectors.values()].filter((s) => !isAboutThinking(s));
  }

  /** Whether it offered modes that are none. */
  get onlyThinking() {
    return this.#selectors.size > 0 && this.selectors.length === 0;
  }

  /**
   * Takes in an answer to `session/new`, `session/load` or `session/set_config_option`, or an update: whatever of it is about modes.
   * @param {Record<string, unknown>} said
   * @returns {boolean}  Whether there was something.
   */
  absorb(said) {
    let found = false;
    const { modes } = said;
    if (isObject(modes) && isId(modes.currentModeId)) {
      found = true;
      this.#selectors.set('modes', { configId: null, current: modes.currentModeId, available: readList(modes.availableModes, 'id'), said: true });
    }
    if (said.sessionUpdate === 'current_mode_update' && isId(said.currentModeId)) {
      found = true;
      const known = this.#selectors.get('modes');
      if (known) Object.assign(known, { current: said.currentModeId, said: true });
      else this.#selectors.set('modes', { configId: null, current: said.currentModeId, available: [], said: true });
    }
    if (Array.isArray(said.configOptions)) {
      // Always the full set.
      for (const [key, s] of this.#selectors) if (s.configId !== null) this.#selectors.delete(key);
      for (const o of said.configOptions) {
        if (!isObject(o) || !isId(o.id) || !isId(o.currentValue)) continue;
        if (o.category !== 'mode' && !(o.category == null && MODE_OPTIONS.has(plain(o.id)))) continue;
        found = true;
        this.#selectors.set(`option:${o.id}`, { configId: o.id, current: o.currentValue, available: readList(o.options, 'value'), said: true });
      }
    }
    return found;
  }

  /** @param {Selector} s */
  #keyOf(s) {
    return s.configId === null ? 'modes' : `option:${s.configId}`;
  }

  /** The agent is about to be asked for another mode: what it says from here on is news. @param {Selector} s */
  awaiting(s) {
    s.said = false;
  }

  /**
   * It has answered. `session/set_mode` is confirmed by an answer that is empty, so without word of its own the agent is taken
   * to be in the mode asked for. The answer to `session/set_config_option` holds what is set now; without that nothing is confirmed.
   * @param {Selector} s  @param {string} asked @returns {boolean}  Whether the agent has said, one way or the other, which mode it is in.
   */
  answered(s, asked) {
    const now = this.#selectors.get(this.#keyOf(s));
    if (!now || now.said) return true;
    if (s.configId === null) now.current = asked;
    return s.configId === null;
  }
}

/** @param {string} a @param {string} b */
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/** What a mode does. Its name can only make it worse: it is the agent's own word. @param {Mode} mode @param {ModeRules} [rules] @returns {ModeClass} */
export function classifyMode(mode, { mode: chosen, askMode, autoModes = [] } = {}) {
  if (autoModes.some((id) => same(id, mode.id)) || AUTO.has(plain(mode.id))) return 'auto';
  if (chosen !== undefined) return same(chosen, mode.id) ? 'asking' : 'unknown';
  if (askMode !== undefined && same(askMode, mode.id)) return 'asking';
  if (AUTO.has(plain(mode.name))) return 'auto';
  return ASKING.includes(plain(mode.id)) ? 'asking' : 'unknown';
}

/** Whether a mode given by the player is known to decide by itself: that is `--acp-allow-auto-mode`, not `--acp-mode`. @param {string} id @param {string[]} [autoModes] */
export const isAutoMode = (id, autoModes) => classifyMode({ id, name: '' }, { autoModes }) === 'auto';

/** @param {Selector} s @returns {Mode} */
export const currentMode = (s) => s.available.find((m) => m.id === s.current) ?? { id: s.current, name: '' };

/** The mode to put a session into so that it asks: the player's, the catalog's, or the best one known. @param {Selector} s @param {ModeRules} rules */
export function askingMode(s, rules) {
  const asking = s.available.filter((m) => classifyMode(m, rules) === 'asking');
  const own = asking.find((m) => rules.askMode !== undefined && same(m.id, rules.askMode));
  return own ?? asking.sort((a, b) => ASKING.indexOf(plain(a.id)) - ASKING.indexOf(plain(b.id)))[0];
}

/** For the player: the name the agent gives it, or its id. @param {Selector} s */
export const modeLabel = (s) => cleanLine(currentMode(s).name, MAX_MODE_CHARS) || cleanLine(s.current, MAX_MODE_CHARS);

/** @param {Selector} s */
export const modeIds = (s) => clip(s.available.map((m) => cleanLine(m.id, MAX_ID_CHARS)).join(', '), 1000);

/** Why the agent is not used, and what to do. @param {Selector} s @param {ModeRules} rules @param {string} why */
export function modeProblem(s, rules, why) {
  const kind = classifyMode(currentMode(s), rules);
  const is = kind === 'auto' ? 'in which it decides about permissions itself' : 'which is not known to ask you for permission';
  const ids = clip(modeIds(s), 80) || 'none named';
  return `The agent is in mode "${cleanLine(s.current, 30)}", ${is}; ${clip(why, 90)}. Start the bridge with --acp-mode <id> for one that asks (it has: ${ids}), or with --acp-allow-auto-mode to let it decide.`;
}
