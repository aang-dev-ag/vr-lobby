/**
 * One agent goes to another to talk (`conversation_start`, agents/host/personaTalk.ts): its body glides up to the
 * other's and the two turn to each other. Before each line of theirs the speaker waits until the other has finished
 * speaking. Of the friend's puppets only theirs turn on their own page, which is told who speaks (`persona_face`).
 */
import { CLEAR_OF_PLAYER_M, CLEAR_OF_PUPPET_M } from '../../agents/body/agentBodies.ts';
import type { PuppetVoice, WorldActor } from '../types.ts';
import type { Puppets } from './puppets.ts';

type Point = readonly number[];

/** So far from each other two that talk stand, between their heads. */
export const TALK_DISTANCE_M = 1.1;
/** Whoever is between these from the other stays where it is. */
export const NEAR_ENOUGH_M = { min: 0.7, max: 1.6 };
/** Longest that one is waited for: to arrive, and for the other to finish speaking. */
export const ARRIVE_WAIT_MS = 13_000;
export const LISTEN_WAIT_MS = 60_000;
const LOOK_MS = 150;
/** Where round the other it stands, as degrees from the straight way: the first that is free. */
const SIDES_DEG = [0, 35, -35, 70, -70, 105, -105, 140, -140, 180];

const flat = (a: Point, b: Point): number => Math.hypot(a[0] - b[0], a[2] - b[2]);

/** Where to stand to talk to one at `to`, coming from `from`: on its near side, clear of other puppets and of players. */
export function besideOf(from: Point, to: Point, puppets: readonly Point[], players: readonly Point[]): [number, number, number] {
  const straight = flat(from, to) < 0.01 ? 0 : Math.atan2(from[2] - to[2], from[0] - to[0]);
  const spots = SIDES_DEG.map((deg): [number, number, number] => {
    const angle = straight + (deg * Math.PI) / 180;
    return [to[0] + TALK_DISTANCE_M * Math.cos(angle), from[1], to[2] + TALK_DISTANCE_M * Math.sin(angle)];
  });
  const free = (at: Point): boolean => puppets.every((p) => flat(p, at) >= CLEAR_OF_PUPPET_M) && players.every((p) => flat(p, at) >= CLEAR_OF_PLAYER_M);
  return spots.find(free) ?? spots[0]!;
}

export interface VisitOptions {
  puppets: Pick<Puppets, 'get' | 'shown' | 'moveTo' | 'lookAt'>;
  /** The body of this side's conversation `convo`. */
  bodyOf: (convo: string) => string | undefined;
  /** The heads of the players in the room. */
  heads: () => readonly Point[];
  voiceOf: (puppet: string, own: boolean) => PuppetVoice;
  wait?: (ms: number) => Promise<void>;
}

/** Whom an op means: a conversation of this side, or an agent's body of the friend's by its name. */
interface Who {
  convo?: unknown;
  friend?: unknown;
}

export function createVisitOps({ puppets, bodyOf, heads, voiceOf, wait = (ms) => new Promise((done) => setTimeout(done, ms)) }: VisitOptions) {
  const find = ({ convo, friend }: Who): { actor: WorldActor; own: boolean } | null => {
    if (typeof friend === 'string') return puppets.shown().find(({ actor, own }) => !own && actor.agent && actor.name === friend) ?? null;
    const actor = puppets.get((typeof convo === 'string' ? bodyOf(convo) : undefined) ?? '');
    return actor && { actor, own: true };
  };

  /** `who` turns to `to`, where it is this side's and not in the very same place. */
  const face = (who: Who, to: Who): void => {
    const [one, other] = [find(who), find(to)];
    if (one?.own && other && flat(one.actor.pos, other.actor.pos) > 0.05) puppets.lookAt(one.actor.id, other.actor.pos);
  };

  const ops = {
    /** `convo` goes up to `to`. Answers once they face each other; false: one of them has no body. */
    persona_visit: async (args: Record<string, unknown>): Promise<{ together: boolean }> => {
      const who: Who = { convo: args.convo };
      const to = args.to as Who;
      // Once more where the other went on meanwhile.
      for (let tries = 0; tries < 2; tries++) {
        const [one, other] = [find(who), find(to)];
        if (!one || !other) return { together: false };
        const apart = flat(one.actor.pos, other.actor.pos);
        if (apart >= NEAR_ENOUGH_M.min && apart <= NEAR_ENOUGH_M.max) break;
        const rest = puppets.shown().filter(({ actor }) => actor !== one.actor && actor !== other.actor);
        const spot = besideOf(one.actor.pos, other.actor.pos, rest.map(({ actor }) => actor.pos), heads());
        face(to, who);
        // A page that draws nothing moves nobody: it is not waited for.
        await Promise.race([puppets.moveTo(one.actor.id, spot), wait(ARRIVE_WAIT_MS)]);
      }
      face(who, to);
      face(to, who);
      return { together: true };
    },

    /** It is `convo`'s turn to speak to `to`: they turn to each other, and it waits until the other is silent. One a player holds is waited for too. */
    persona_listen: async (args: Record<string, unknown>): Promise<Record<string, never>> => {
      const [who, to]: [Who, Who] = [{ convo: args.convo }, args.to as Who];
      face(who, to);
      face(to, who);
      const speaks = (): boolean => {
        const other = find(to);
        return other !== null && voiceOf(other.actor.id, other.own) !== 'silent';
      };
      for (let waited = 0; waited < LISTEN_WAIT_MS && speaks(); waited += LOOK_MS) await wait(LOOK_MS);
      return {};
    },

    /** `convo` turns to `to`, who came to talk to it. */
    persona_face: async (args: Record<string, unknown>): Promise<Record<string, never>> => {
      face({ convo: args.convo }, args.to as Who);
      return {};
    },
  };
  return ops;
}
