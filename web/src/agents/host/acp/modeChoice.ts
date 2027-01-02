/**
 * The owner's choice of a permission mode for each agent: what is kept of it, what the picker lists, and
 * the confirmation before a mode that does not ask about everything goes on.
 *
 * The page answers no question in the player's place in any mode: a choice only says which of its own
 * modes the agent runs in (session.ts `keepMode`).
 */
import { ASK_EVERY_TIME, CLASSIFIER_MODE, permissionChoice, permissionKind, type PermissionChoice } from '../../../agentUi/permissionModes.ts';
import type { AgentConfigSelector, ConfigChoice } from '../../../agentUi/types.ts';
import type { MinimalBridgePrefs } from '../../../minimalBridge/contracts.ts';

/** Kept for "one that asks", so that it is told from no choice at all. */
const ASKS = '';

/**
 * The mode chosen for an agent; null: one that asks. Before there were modes to choose there was one
 * switch for all: where it was on and nothing was chosen since, that is the agent's `auto` mode, which
 * an agent without one does not get (session.ts `target`). Never a mode that allows more.
 */
export function chosenMode(prefs: MinimalBridgePrefs, source: string): string | null {
  const kept = prefs.permission_modes?.[source];
  if (kept !== undefined) return kept === ASKS ? null : kept;
  return prefs.auto_approve ? CLASSIFIER_MODE : null;
}

/** Whether any agent is to run in a mode that does not ask about everything. */
export function anyUnasked(prefs: MinimalBridgePrefs): boolean {
  const kept = Object.values(prefs.permission_modes ?? {});
  return prefs.auto_approve || kept.some((mode) => mode !== ASKS && permissionChoice(mode).confirm);
}

export function withChoice(prefs: MinimalBridgePrefs, source: string, choice: PermissionChoice): MinimalBridgePrefs {
  // Every mode that needs no confirmation asks, but for the one that only plans.
  const mode = !choice.confirm && permissionKind(choice.id) !== 'plans' ? ASKS : choice.id;
  return { ...prefs, permission_modes: { ...prefs.permission_modes, [source]: mode } };
}

/** Every agent asks again. */
export function withAllAsking(prefs: MinimalBridgePrefs): MinimalBridgePrefs {
  const { permission_modes: _modes, ...rest } = prefs;
  return { ...rest, auto_approve: false };
}

/** The modes an agent last offered, kept so that they can be chosen before it has started. */
export function withModes(prefs: MinimalBridgePrefs, source: string, modes: readonly PermissionChoice[]): MinimalBridgePrefs | null {
  if (modes.length === 0 || JSON.stringify(prefs.agent_modes?.[source]) === JSON.stringify(modes)) return null;
  return { ...prefs, agent_modes: { ...prefs.agent_modes, [source]: [...modes] } };
}

/**
 * What can be chosen for an agent: what it offers now, else what it offered last, else the choice kept
 * and "ask every time".
 */
export function modesOf(prefs: MinimalBridgePrefs, source: string, live: readonly PermissionChoice[] = []): PermissionChoice[] {
  if (live.length > 0) return [...live];
  const last = prefs.agent_modes?.[source];
  if (last && last.length > 0) return last;
  const chosen = chosenMode(prefs, source);
  const ask: PermissionChoice = { ...permissionChoice(ASK_EVERY_TIME), name: 'Ask every time' };
  return chosen === null || chosen === ask.id ? [ask] : [ask, permissionChoice(chosen)];
}

/** The picker of an agent that has not said which modes it has. */
export function pickerOf(prefs: MinimalBridgePrefs, source: string): AgentConfigSelector {
  const options = modesOf(prefs, source);
  const chosen = chosenMode(prefs, source);
  const current = options.find((o) => o.id === chosen) ?? options.find((o) => permissionKind(o.id) === 'asks') ?? options[0]!;
  return { current: current.id, options: options.map(optionOf) };
}

export const optionOf = (o: PermissionChoice): ConfigChoice => ({ value: o.id, name: o.name, ...(o.does ? { note: o.does } : {}) });

/** The confirmation that is up: one at a time, and gone by itself when nobody answers. */
export class ModeConfirm {
  pending: { id: string; source: string; choice: PermissionChoice } | null = null;
  private serial = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly confirmMs: number,
    private readonly changed: () => void,
  ) {}

  ask(source: string, choice: PermissionChoice): void {
    this.drop();
    this.pending = { id: `c${Date.now().toString(36)}-${++this.serial}`, source, choice };
    this.timer = setTimeout(() => {
      this.pending = null;
      this.changed();
    }, this.confirmMs);
  }

  /** The player's yes to the confirmation `id`: what was asked, or null when it is not the one that is up. */
  take(id: string): { source: string; choice: PermissionChoice } | null {
    const { pending } = this;
    if (pending?.id !== id) return null;
    this.drop();
    return pending;
  }

  drop(): void {
    clearTimeout(this.timer);
    this.pending = null;
  }
}
