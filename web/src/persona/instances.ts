/**
 * Instances of a persona (docs/AGENT-LAYERS.md): what only the page's own persona host (Minimal Bridge)
 * says and takes, on top of the `persona.*` frames. A legacy bridge runs each persona once: it says
 * nothing of the kind, and is sent nothing of it.
 */
import type { BridgeMessage, PageMessage, Persona } from '../world/bridgeV2.ts';

/** What a refreshed instance takes along from the one it replaces. */
export interface Bring {
  memory: boolean;
  history: boolean;
}

/**
 * The default persona every player has, which changes settings for them (minimalBridge/assistant/). It is
 * the owner's alone: never stored with the shared personas, lent or talked to by the other player.
 */
export const ASSISTANT_ID = 'player-assistant';

/** Which instance a `persona.start` asks for. Neither: the one put away last, or else a new one. */
export interface StartWish {
  /** A new one, whatever is put away. */
  fresh?: boolean;
  /** This one, which was put away. */
  instance?: string;
  /**
   * A successor of this one, made from the persona as it is now: it takes its name and place, and this one is
   * put away.
   */
  refresh?: string;
  bring?: Bring;
}

/** One that was put away, to be brought back. */
export interface PutAway {
  instance: string;
  /** As it was spawned, which is what comes back. */
  persona: Persona;
  name: string;
  /** What its conversation is about. */
  title: string;
}

/** The notes one instance keeps, for its owner to read. */
export interface InstanceMemory {
  instance: string;
  name: string;
  notes: ReadonlyArray<{ name: string; about: string; text: string }>;
}

/** What a `persona.state` says besides: its presence is how the page knows of instances. */
export interface InstanceState {
  put_away?: PutAway[];
  /** The default assistant as it would be started now; absent while there is no agent for it. */
  assistant?: Persona;
  memories?: InstanceMemory[];
}

/** On the question about moving another agent's body: whose "always" it would be. */
export interface MoveQuestion {
  moves?: 'persona' | 'guest';
}

/** On a grant for that, in "What I allowed". */
export interface MoveGrant {
  moves?: true;
}

export type StartFrame = Extract<PageMessage, { type: 'persona.start' }> & StartWish;
/** Without `instance`, all of the persona's. */
export type StopFrame = Extract<PageMessage, { type: 'persona.stop' }> & { instance?: string };
export type StateMessage = Extract<BridgeMessage, { type: 'persona.state' }> & InstanceState;
/** The owner deletes a note of one of their instances. */
export interface ForgetFrame {
  type: 'persona.forget';
  instance: string;
  note: string;
}

/** "Scout", "Scout 2": instances of one persona are told apart by their number. */
export const instanceName = (base: string, nth: number): string => (nth > 1 ? `${base} ${nth}` : base);
