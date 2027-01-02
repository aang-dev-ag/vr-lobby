import type { WorldActor } from '../types.ts';
import type { Puppets } from './puppets.ts';

/** Whom something of a talk between personas is about: a conversation of this side, or an agent's body of the friend's by its name. */
export interface Who {
  convo?: unknown;
  friend?: unknown;
}

/** The puppet of one that talks; null where it has none in this room. `bodyOf`: the body of this side's conversation. */
export function puppetOfWho({ convo, friend }: Who, puppets: Pick<Puppets, 'get' | 'shown'>, bodyOf: (convo: string) => string | undefined): { actor: WorldActor; own: boolean } | null {
  if (typeof friend === 'string') return puppets.shown().find(({ actor, own }) => !own && actor.agent && actor.name === friend) ?? null;
  const actor = puppets.get((typeof convo === 'string' ? bodyOf(convo) : undefined) ?? '');
  return actor && { actor, own: true };
}
