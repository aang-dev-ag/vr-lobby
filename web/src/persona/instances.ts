/**
 * Instances of a persona (docs/AGENT-LAYERS.md): what only the page's own persona host (Minimal Bridge)
 * says and takes, on top of the `persona.*` frames. A legacy bridge runs each persona once: it says
 * nothing of the kind, and is sent nothing of it.
 */
import type { BridgeMessage, PageMessage, Persona } from '../world/bridgeV2.ts';

/** Which instance a `persona.start` asks for. Neither: the one put away last, or else a new one. */
export interface StartWish {
  /** A new one, whatever is put away. */
  fresh?: boolean;
  /** This one, which was put away. */
  instance?: string;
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

/** What a `persona.state` says besides: its presence is how the page knows of instances. */
export interface InstanceState {
  put_away?: PutAway[];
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

/** "Scout", "Scout 2": instances of one persona are told apart by their number. */
export const instanceName = (base: string, nth: number): string => (nth > 1 ? `${base} ${nth}` : base);
