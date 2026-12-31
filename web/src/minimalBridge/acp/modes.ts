/**
 * The permission modes of an agent's session, and which of them ask the player.
 *
 * An agent asks for permission because it chooses to, and many have a mode in which they do not. The
 * page keeps the session in the mode its owner chose among those the agent offers, and without a choice
 * in one that asks. It fails closed: a mode that is not known to ask counts as one that may not, and a
 * session found in a mode its owner did not choose is put back.
 *
 * ACP has two ways to say it, and an agent may use both for the same thing: `modes`
 * (`session/set_mode`, `current_mode_update`), and a select among the `configOptions`
 * (`session/set_config_option`, `config_option_update`) whose `category` is `mode`.
 */
import { ASKING, ASKS_EVERY_TIME, permissionChoice, plain, type PermissionChoice } from '../../agentUi/permissionModes.ts';
import { cleanText } from '../../agentUi/types.ts';
import { isObject, type Json } from './client.ts';

export const MAX_MODE_CHARS = 40;
const MAX_ID_CHARS = 200;
const MAX_MODES = 64;

export { plain };

/** Modes in which the agent decides, by id or name. */
const AUTO = new Set([
  'auto',
  'autopilot',
  'autoreview',
  'autoapprove',
  'autorun',
  'autoedit',
  'autoaccept',
  'autoacceptedits',
  'acceptedits',
  'acceptall',
  'approveall',
  'allowall',
  'bypass',
  'bypasspermissions',
  'dontask',
  'neverask',
  'never',
  'yolo',
  'fullaccess',
  'agentfullaccess',
  'dangerfullaccess',
  'fullauto',
  'unrestricted',
]);
/** Levels of thinking, which some agents offer as modes. */
const THINKING = new Set(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
/** Config options that are a permission mode although their category does not say so. */
const MODE_OPTIONS = new Set(['mode', 'sessionmode', 'permissionmode', 'permissions', 'approvalmode', 'approvalpolicy']);

export interface Mode {
  id: string;
  name: string;
  /** What the agent says it does. */
  description?: string;
}

/** One place where the agent keeps a mode. */
export interface ModeSelector {
  /** Of the config option; null: the session's own `modes`. */
  configId: string | null;
  current: string;
  available: Mode[];
  /** The agent has named the current one since [`SessionModes.awaiting`]. */
  said: boolean;
}

export type ModeClass = 'asking' | 'auto' | 'unknown';

const idOf = (v: unknown): string | null => (typeof v === 'string' && v !== '' && v.length <= MAX_ID_CHARS ? v : null);

function readList(list: unknown, key: 'id' | 'value', into: Mode[]): void {
  for (const m of Array.isArray(list) ? list : []) {
    if (into.length >= MAX_MODES) return;
    if (!isObject(m)) continue;
    // Options may come in groups.
    if (key === 'value' && Array.isArray(m.options)) {
      readList(m.options, key, into);
      continue;
    }
    const id = idOf(m[key]);
    if (id === null) continue;
    const description = cleanText(m.description, 200);
    into.push({ id, name: typeof m.name === 'string' ? m.name : '', ...(description ? { description } : {}) });
  }
}

const isAboutThinking = (s: ModeSelector): boolean =>
  s.available.length > 0 && THINKING.has(plain(s.current)) && s.available.every((m) => THINKING.has(plain(m.id)));

const keyOf = (configId: string | null): string => (configId === null ? 'modes' : `option:${configId}`);

/** What the agent last said about its modes. */
export class SessionModes {
  private readonly all = new Map<string, ModeSelector>();

  clear(): void {
    this.all.clear();
  }

  /** Those that are about permissions. */
  selectors(): ModeSelector[] {
    return [...this.all.values()].filter((s) => !isAboutThinking(s));
  }

  /** For a later page to go on with. */
  snapshot(): ModeSelector[] {
    return [...this.all.values()];
  }

  restore(selectors: readonly ModeSelector[]): void {
    this.all.clear();
    for (const s of selectors) this.all.set(keyOf(s.configId), { ...s });
  }

  private said(configId: string | null, current: string, available: Mode[]): void {
    this.all.set(keyOf(configId), { configId, current, available, said: true });
  }

  /**
   * Takes in an answer to `session/new`, `session/load` or `session/set_config_option`, or an update:
   * whatever of it is about modes. True when there was something.
   */
  absorb(said: Json): boolean {
    let found = false;
    const modes = isObject(said.modes) ? said.modes : null;
    const current = modes && idOf(modes.currentModeId);
    if (modes && current) {
      found = true;
      const available: Mode[] = [];
      readList(modes.availableModes, 'id', available);
      this.said(null, current, available);
    }
    const update = said.sessionUpdate === 'current_mode_update' ? idOf(said.currentModeId) : null;
    if (update !== null) {
      found = true;
      const known = this.all.get('modes');
      if (known) Object.assign(known, { current: update, said: true });
      else this.said(null, update, []);
    }
    if (Array.isArray(said.configOptions)) found = this.absorbOptions(said.configOptions) || found;
    return found;
  }

  private absorbOptions(options: unknown[]): boolean {
    let found = false;
    // Always the full set.
    for (const [key, s] of this.all) if (s.configId !== null) this.all.delete(key);
    for (const o of options) {
      if (!isObject(o)) continue;
      const id = idOf(o.id);
      const current = idOf(o.currentValue);
      if (id === null || current === null) continue;
      const isMode = o.category === 'mode' || ((o.category === undefined || o.category === null) && MODE_OPTIONS.has(plain(id)));
      if (!isMode) continue;
      found = true;
      const available: Mode[] = [];
      readList(o.options, 'value', available);
      this.said(id, current, available);
    }
    return found;
  }

  /** The agent is about to be asked for another mode: what it says from here on is news. */
  awaiting(configId: string | null): void {
    const s = this.all.get(keyOf(configId));
    if (s) s.said = false;
  }

  /**
   * It has answered. `session/set_mode` is confirmed by an empty answer, so without word of its own the
   * agent is taken to be in the mode asked for. The answer to `session/set_config_option` holds what is
   * set now; without that nothing is confirmed.
   */
  answered(configId: string | null, asked: string): boolean {
    const now = this.all.get(keyOf(configId));
    if (!now || now.said) return true;
    if (configId !== null) return false;
    now.current = asked;
    return true;
  }
}

/**
 * Agents whose asking mode has a name that is not generic (matching legacy `agents.json`).
 * OpenCode offers only `build` and `plan`; `build` asks through ACP permissions when configured.
 */
export function knownAskMode(agentName: string, providerId: string): string | undefined {
  const base = providerId.split('/').pop() ?? providerId;
  if (plain(agentName) === 'opencode' || plain(base) === 'opencode') return 'build';
  return undefined;
}

/** What a mode does. Its name can only make it worse: it is the agent's own word. */
export function classifyMode(mode: Mode, extraAskMode?: string): ModeClass {
  if (AUTO.has(plain(mode.id)) || AUTO.has(plain(mode.name))) return 'auto';
  const id = plain(mode.id);
  if (ASKING.includes(id) || (extraAskMode !== undefined && id === plain(extraAskMode))) return 'asking';
  return 'unknown';
}

export function currentMode(s: ModeSelector): Mode {
  return s.available.find((m) => m.id === s.current) ?? { id: s.current, name: '' };
}

/** The best mode known that asks, to put a session into. */
export function askingMode(s: ModeSelector, extraAskMode?: string): Mode | null {
  const rank = (m: Mode): number => {
    const idx = ASKING.indexOf(plain(m.id));
    return idx >= 0 ? idx : ASKING.length;
  };
  return s.available.filter((m) => classifyMode(m, extraAskMode) === 'asking').sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

/** The first place where the agent keeps a mode that does not ask. */
export function wrongMode(modes: SessionModes, extraAskMode?: string): ModeSelector | null {
  return modes.selectors().find((s) => classifyMode(currentMode(s), extraAskMode) !== 'asking') ?? null;
}

/**
 * The modes the owner may choose among: those that every place where the agent keeps a permission mode
 * offers, in the agent's order and under its own names. None while the agent has named none.
 */
export function offeredModes(modes: SessionModes, extraAskMode?: string): PermissionChoice[] {
  const [first, ...others] = modes.selectors();
  if (!first) return [];
  return first.available
    .filter((m) => others.every((s) => s.available.some((o) => o.id === m.id)))
    .map((m) => {
      const choice = permissionChoice(m.id, cleanText(m.name, MAX_MODE_CHARS), m.description);
      // An agent whose asking mode has a name of its own.
      return classifyMode(m, extraAskMode) === 'asking' && choice.confirm ? { ...choice, does: ASKS_EVERY_TIME, confirm: false } : choice;
    });
}

/** The first place that is not in mode `id`. */
export function notInMode(modes: SessionModes, id: string): ModeSelector | null {
  return modes.selectors().find((s) => s.current !== id) ?? null;
}

/** For the player: the name the agent gives it, or its id. */
export function modeLabel(s: ModeSelector): string {
  return cleanText(currentMode(s).name, MAX_MODE_CHARS) || cleanText(s.current, MAX_MODE_CHARS);
}

/** Why the agent is not used, and what to do. */
export function modeProblem(s: ModeSelector, why: string): string {
  const is =
    classifyMode(currentMode(s)) === 'auto' ? 'in which it decides about permissions itself' : 'which is not known to ask you for permission';
  const ids = cleanText(s.available.map((m) => m.id).join(', '), 80) || 'none named';
  return `The agent is in mode "${cleanText(s.current, 30)}", ${is}; ${cleanText(why, 90)}. It is not used (it has: ${ids}).`;
}
