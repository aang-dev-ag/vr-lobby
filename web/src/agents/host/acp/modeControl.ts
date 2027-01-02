/**
 * The permission modes of the agents that are open: which one each runs in, what the player chooses or confirms, and
 * that those that run follow. What is kept of a choice, and what it means, is in modeChoice.ts.
 */
import type { PermissionWish } from '../../../agentUi/hostedView.ts';
import { CLASSIFIER_MODE, confirmWords, type PermissionChoice } from '../../../agentUi/permissionModes.ts';
import type { AgentConfigSelector, HostedAgent } from '../../../agentUi/types.ts';
import type { MinimalBridgePrefs } from '../../../minimalBridge/contracts.ts';
import { anyUnasked, chosenMode, ModeConfirm, modesOf, optionOf, pickerOf, withAllAsking, withChoice, withModes } from './modeChoice.ts';
import { viewOf, type Slot } from './slot.ts';

export interface ModeControlDeps {
  slots: readonly Slot[];
  connected: () => boolean;
  /** Whether the agent is among those offered now. */
  reachable: (source: string) => boolean;
  frontSlot: () => Slot | undefined;
  getPrefs: () => MinimalBridgePrefs;
  savePrefs: (change: (prefs: MinimalBridgePrefs) => MinimalBridgePrefs) => void;
  publish: () => void;
}

export class ModeControl {
  private readonly confirm: ModeConfirm;

  constructor(
    private readonly deps: ModeControlDeps,
    confirmMs: number,
  ) {
    this.confirm = new ModeConfirm(confirmMs, () => deps.publish());
  }

  /** Puts on the agent in front what its window shows of the modes: the picker, and the confirmation that is up. */
  show(agent: HostedAgent, source: string): void {
    // Before the agent has said which modes it has: what it had last, with the one chosen.
    agent.permissions ??= pickerOf(this.deps.getPrefs(), source);
    const { pending } = this.confirm;
    if (pending) agent.confirm = { id: pending.id, kind: 'permission_mode', title: confirmWords(pending.choice, pending.source === source ? agent.name : pending.source) };
  }

  /** What an agent offers is kept, to be chosen among before it has started the next time. */
  keepOffered(slot: Slot): void {
    const offered = slot.session?.permissionModes() ?? [];
    if (withModes(this.deps.getPrefs(), slot.source, offered)) this.deps.savePrefs((prefs) => withModes(prefs, slot.source, offered) ?? prefs);
  }

  /** The mode a conversation is to run in, asked anew whenever it counts. */
  modeFor(slot: Slot): () => string | null {
    const friends = (): boolean => this.deps.slots.find((s) => s.key === slot.key)?.player === 'friend';
    // The owner's choice for this agent (Bridge, Configure): everything that runs on it, but never in a turn of
    // the friend's, which is asked about.
    const ofAgent = (): string | null => (friends() ? null : chosenMode(this.deps.getPrefs(), slot.source));
    // A persona runs in a mode of its own where its owner allowed it one.
    if (!slot.persona) return ofAgent;
    const raw = slot.persona.mode;
    // A function asks the approvals itself; a plain mode is the owner's own, so it does not reach a friend's turn.
    const own = typeof raw === 'function' ? raw : () => (friends() ? null : raw);
    return () => own() ?? ofAgent();
  }

  get anyUnasked(): boolean {
    return anyUnasked(this.deps.getPrefs());
  }

  of(source: string): PermissionChoice[] {
    const live = this.deps.slots.find((s) => s.source === source && s.session)?.session?.permissionModes();
    return modesOf(this.deps.getPrefs(), source, live);
  }

  picker(source: string): AgentConfigSelector | null {
    if (!this.deps.reachable(source)) return null;
    const options = this.of(source);
    const chosen = chosenMode(this.deps.getPrefs(), source);
    const current = options.find((o) => o.id === chosen) ?? options.find((o) => !o.confirm) ?? options[0];
    return current ? { current: current.id, options: options.map(optionOf) } : null;
  }

  sync(): void {
    for (const slot of this.deps.slots) slot.session?.syncMode();
  }

  /**
   * The owner chooses a permission mode for the agent in front (`mode`), answers the confirmation of one
   * (`id`), or has every agent ask again (`on: false`). A mode that does not ask about everything goes on
   * only with the confirmation, which is shown on the agent's window.
   */
  set({ on, id, permissionId, mode }: PermissionWish): boolean {
    if (!this.deps.connected()) return false;
    const front = this.deps.frontSlot();
    if (!on) {
      // A no to the confirmation changes nothing else.
      if (this.confirm.pending) this.confirm.drop();
      else this.deps.savePrefs(withAllAsking);
    } else if (id !== undefined) {
      const taken = this.confirm.take(id);
      if (!taken) return false;
      this.deps.savePrefs((prefs) => withChoice(prefs, taken.source, taken.choice));
      if (permissionId !== undefined) front?.session?.allowWaiting(permissionId);
    } else {
      // Without a mode: the agent's own `auto` one, which the old switch stands for.
      return front !== undefined && this.choose(front.source, mode ?? CLASSIFIER_MODE);
    }
    // Every agent that runs follows it now, not at its next start.
    this.sync();
    this.deps.publish();
    return true;
  }

  /** As `MinimalAcpHost.choosePermission`. */
  choose(source: string, mode: string): boolean {
    const choice = this.deps.connected() ? this.of(source).find((m) => m.id === mode) : undefined;
    if (!choice) return false;
    if (!choice.confirm) {
      this.confirm.drop();
      this.deps.savePrefs((prefs) => withChoice(prefs, source, choice));
      this.sync();
    } else {
      // The question is shown on the window of the agent in front, which has to be one that could ask something.
      const front = this.deps.frontSlot();
      const status = front ? viewOf(front).status : 'stopped';
      if (status !== 'idle' && status !== 'working' && status !== 'waiting-permission') return false;
      this.confirm.ask(source, choice);
    }
    this.deps.publish();
    return true;
  }

  dispose(): void {
    this.confirm.drop();
  }
}
