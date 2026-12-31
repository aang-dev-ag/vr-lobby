/**
 * The permission modes an agent offers, as the player chooses among them: what each one does, in a few
 * plain words, and which of them need a confirmation. The modes themselves come from the agent
 * (minimalBridge/acp/modes.ts); only what is said about a known one is written here.
 */

/** Without case and punctuation: `auto-edit`, `autoEdit` and `auto_edit` are one. */
export const plain = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Modes that ask, by id, the most useful first. Not here on purpose: `plan`, which changes nothing and
 * so cannot build, and `agent`, `build` and `code`, which say nothing about asking.
 */
export const ASKING: readonly string[] = ['default', 'manual', 'ask', 'alwaysask', 'readonly'];

/**
 * The mode in which the agent decides routine things with a safety check of its own and asks about the
 * rest. Claude Code calls it so (`@agentclientprotocol/claude-agent-acp` 0.120.1, session-mode.js
 * `buildAvailableModes`: id `auto`, name "Auto"). Compared as it is written, no other spelling.
 */
export const CLASSIFIER_MODE = 'auto';

/** What the picker shows where the agent has not said yet which modes it has. */
export const ASK_EVERY_TIME = 'default';

const EDITS = new Set(['acceptedits', 'autoedit', 'autoacceptedits', 'autoaccept']);
const EVERYTHING = new Set(['bypass', 'bypasspermissions', 'yolo', 'fullaccess', 'agentfullaccess', 'dangerfullaccess', 'fullauto', 'unrestricted', 'acceptall', 'approveall', 'allowall']);

export type PermissionKind = 'asks' | 'plans' | 'edits' | 'checks' | 'everything' | 'other';

/** What a mode is, by its id alone: an agent's name for it is its own word. */
export function permissionKind(id: string): PermissionKind {
  if (id === CLASSIFIER_MODE) return 'checks';
  const word = plain(id);
  if (ASKING.includes(word)) return 'asks';
  if (word === 'plan') return 'plans';
  if (EDITS.has(word)) return 'edits';
  if (EVERYTHING.has(word)) return 'everything';
  return 'other';
}

/** Short, for a list. */
const DOES: Readonly<Record<Exclude<PermissionKind, 'other'>, string>> = {
  asks: 'asks every time',
  plans: 'plans only',
  edits: 'edits files without asking',
  checks: 'decides routine things itself, asks about the rest',
  everything: 'asks about nothing',
};

/** In full, for the question before it goes on. */
const WILL: Readonly<Record<PermissionKind, string>> = {
  asks: 'will ask you every time',
  plans: 'will only plan, and change nothing',
  edits: 'will change files without asking you, and ask about the rest',
  checks: 'will decide routine things itself, using its own safety check, and ask you about the rest',
  everything: 'will run commands and change files without asking you',
  other: 'may then do things without asking you',
};

export const ASKS_EVERY_TIME = DOES.asks;

/** One mode to choose. */
export interface PermissionChoice {
  /** The agent's id of it. */
  id: string;
  /** The agent's name for it, or its id. */
  name: string;
  /** What it does, in a few plain words; of a mode that is not known, the agent's own description or nothing. */
  does: string;
  /** It does not ask about everything: choosing it is confirmed. */
  confirm: boolean;
}

const short = (text: string, max: number): string => text.replace(/\s+/g, ' ').trim().slice(0, max);

export function permissionChoice(id: string, name = '', description = ''): PermissionChoice {
  const kind = permissionKind(id);
  const own = short(description, 100);
  return {
    id,
    name: short(name, 40) || short(id, 40),
    does: kind === 'other' ? own : DOES[kind],
    confirm: kind !== 'asks' && kind !== 'plans',
  };
}

/** What the player is asked before a mode that does not ask about everything goes on. */
export function confirmWords(choice: PermissionChoice, who = 'The agent'): string {
  const kind = permissionKind(choice.id);
  const own = kind === 'other' && choice.does ? ` It describes the mode as: ${choice.does}.` : '';
  return `In the mode "${choice.name}", ${who} ${WILL[kind]}.${own} Turn it on?`;
}
