import type { Vec3Tuple } from '../../protocol/packets.ts';
import type { AgentInfo } from '../agentChat.ts';
import type { TalkStream } from './agentTalk.ts';

/**
 * Whom the talk button addresses: the agent whose puppet the player faces when they press it
 * (docs/EMBODIED-AGENTS.md §3a). Pure: the scene hands in heads and puppets.
 */

/**
 * How far to the side of straight ahead a puppet may be and still be the one that is faced. A head is turned less
 * exactly than a hand points, and bodies stand some 30° apart as their owner sees them, so the nearest to the middle
 * wins and this only has to say when nobody is meant.
 */
export const TALK_CONE_DEG = 25;
/**
 * Beyond this nobody is faced. A new body stands to its owner's side away from the friend (agentBodies.ts), which is
 * up to 6 m from the friend's seat, and the friend talks to it too.
 */
export const TALK_RANGE_M = 7;
/** A puppet this near to the line of sight is faced whatever the angle: one that stands right before the player. */
export const TALK_BESIDE_M = 0.35;
/** Two puppets this close in angle are both "faced": the nearer one is meant. */
export const TALK_TIE_DEG = 6;
/** By how much it has to be nearer for that. */
export const TALK_NEARER_M = 0.25;

export interface AimCandidate {
  /** Its id among its side's puppets. */
  id: string;
  /** This player's; else the friend's. */
  own: boolean;
  /** Its eyes. */
  pos: Vec3Tuple;
}

export interface Faced extends AimCandidate {
  /** Degrees off straight ahead. */
  angle: number;
  dist: number;
}

/**
 * The puppet the player faces, among `candidates` (agents' bodies of both players); null when it is none. `forward`
 * need not be of length 1.
 */
export function facedPuppet(head: Vec3Tuple, forward: Vec3Tuple, candidates: Iterable<AimCandidate>): Faced | null {
  const len = Math.hypot(...forward);
  if (len === 0) return null;
  const f = forward.map((v) => v / len);
  const inCone: Faced[] = [];
  for (const c of candidates) {
    const d = [c.pos[0] - head[0], c.pos[1] - head[1], c.pos[2] - head[2]];
    const dist = Math.hypot(...d);
    if (dist > TALK_RANGE_M) continue;
    // The player stands in it: no direction to speak of.
    if (dist < 1e-3) {
      inCone.push({ ...c, angle: 0, dist });
      continue;
    }
    const along = d[0] * f[0] + d[1] * f[1] + d[2] * f[2];
    if (along <= 0) continue;
    const angle = (Math.acos(Math.min(1, along / dist)) * 180) / Math.PI;
    const beside = Math.sqrt(Math.max(0, dist * dist - along * along));
    if (angle <= TALK_CONE_DEG || beside <= TALK_BESIDE_M) inCone.push({ ...c, angle, dist });
  }
  if (inCone.length === 0) return null;
  inCone.sort((a, b) => a.angle - b.angle);
  // Most in the middle, unless one that is about as much in the middle stands clearly nearer.
  let best = inCone[0];
  for (const c of inCone) if (c.angle - inCone[0].angle <= TALK_TIE_DEG && c.dist < best.dist - TALK_NEARER_M) best = c;
  return best;
}

/**
 * How the player chooses: `puppet`, by facing one; `list`, from the list on the wrist: of the
 * player's own, that one hears whoever is faced.
 */
export type TalkPick = 'puppet' | 'list';

export const readTalkPick = (stored: string | null): TalkPick => (stored === 'list' ? 'list' : 'puppet');

/** Who a press of the talk button is for, and how that was found. */
export type TalkChoice =
  /** One of the player's own agents, by its `Talkable` key: `pointed` at with the hand, or `faced`. */
  | { kind: 'pointed' | 'faced'; key: string }
  /** The friend's agent is faced: it hears, by way of the friend's page. */
  | { kind: 'friends'; puppet: string }
  /** Nobody is faced (`last`), or the list decides (`list`): the agent that was talked to before. */
  | { kind: 'last' | 'list' };

/**
 * `pointed`: the player's own body the pointer is on. `faced`: as `facedPuppet` says; null also outside VR, where
 * there is a list to choose from. That list has only the player's own, so the friend's are faced with it too.
 * `keyOf`: whose body one of the player's own puppets is.
 */
export function chooseTalk(pick: TalkPick, pointed: string | null, faced: Pick<Faced, 'id' | 'own'> | null, keyOf: (puppet: string) => string | undefined): TalkChoice {
  const byHand = pointed === null ? undefined : keyOf(pointed);
  if (byHand !== undefined) return { kind: 'pointed', key: byHand };
  if (faced && !faced.own) return { kind: 'friends', puppet: faced.id };
  if (pick === 'list') return { kind: 'list' };
  if (!faced) return { kind: 'last' };
  const key = keyOf(faced.id);
  return key === undefined ? { kind: 'last' } : { kind: 'faced', key };
}

/**
 * The wrist menu's one button, pressed: from facing to the list ("any agent", then each agent in turn) and back to
 * facing after the last. `target`: the id of the listed agent, null for any.
 */
export function nextTalkPick(pick: TalkPick, agents: readonly AgentInfo[], target: string | null): { pick: TalkPick; target: string | null } {
  if (pick === 'puppet') return { pick: 'list', target: null };
  const at = target === null ? -1 : agents.findIndex((a) => a.id === target);
  // A choice that has left the list counts as "any agent".
  const next = agents[at + 1];
  return next ? { pick: 'list', target: next.id } : { pick: 'puppet', target: null };
}

/** A puppet as the scene lists it. */
interface Shown {
  actor: { id: string; pos: Vec3Tuple; name: string; agent?: boolean };
  own: boolean;
}

/**
 * Whom a press of the talk control would be for now. `gaze`: the player's head and where it looks, or null where
 * facing does not count (outside VR, where there is a list to choose from). `shown`: every puppet in the room.
 */
export function talkChoiceOf(pick: TalkPick, gaze: { head: Vec3Tuple; forward: Vec3Tuple } | null, shown: readonly Shown[], pointed: string | null, keyOf: (puppet: string) => string | undefined): TalkChoice {
  const bodies = shown.filter(({ actor }) => actor.agent === true).map(({ actor, own }) => ({ id: actor.id, own, pos: actor.pos }));
  return chooseTalk(pick, pointed, gaze ? facedPuppet(gaze.head, gaze.forward, bodies) : null, keyOf);
}

/**
 * What facing the friend's puppet leads to: their agent hears this player (`listen` records for it, `sent` is told
 * what it was written down as), or, where the friend's page has no way to pass it on, `refuse` says so.
 */
export type FriendListener = { refuse: string } | { name: string; body: string; listen: () => TalkStream; sent: (text: string) => void };

/** Why nothing is heard when the friend's agent is faced, said to the player in place of listening; null for any other choice. */
export function friendsAgentText(choice: TalkChoice, shown: readonly Shown[], friend: string): string | null {
  if (choice.kind !== 'friends') return null;
  const name = shown.find(({ actor, own }) => !own && actor.id === choice.puppet)?.actor.name ?? 'That agent';
  return `${name} is ${friend || 'your friend'}'s agent, and their lobby does not pass on what you say to it. It may be an older version.`;
}

/** `persona`: what the friend's puppet is to this player, as their page told it; null when their page told nothing of it. */
export function friendsListenerOf(choice: TalkChoice, shown: readonly Shown[], friend: string, persona: (puppet: string) => FriendListener | null): FriendListener | null {
  if (choice.kind !== 'friends') return null;
  return persona(choice.puppet) ?? { refuse: friendsAgentText(choice, shown, friend) ?? '' };
}

/**
 * The body to light, whether it is being spoken to now, and whether it is the friend's: the one that hears what
 * is held, else the one of this player's that the friend is speaking to (`friendSpeaksTo`), or before a press
 * (`choice`) the one that would.
 */
export function litBody(
  held: { heardBody: string | null; heardTheirs: boolean },
  choice: TalkChoice | null,
  bodyOf: (key: string) => string | undefined,
  persona: (puppet: string) => FriendListener | null,
  friendSpeaksTo: string | null = null,
): [body: string | null, live: boolean, theirs: boolean] {
  if (held.heardBody !== null) return [held.heardBody, true, held.heardTheirs];
  // The friend holds their control to one of this player's: it shows that it hears, as it does for its owner.
  if (friendSpeaksTo !== null) return [friendSpeaksTo, true, false];
  if (choice?.kind === 'faced') return [bodyOf(choice.key) ?? null, false, false];
  if (choice?.kind === 'friends' && 'listen' in (persona(choice.puppet) ?? {})) return [choice.puppet, false, true];
  return [null, false, false];
}

/** Who is said to be listening while the control is held. `facing`: puppets choose, and the player is in VR. */
export function listenerName(name: string, how: TalkChoice['kind'], facing: boolean): string {
  // Nobody was faced: it goes to the one that was talked to last, and the player is told so.
  return how === 'last' && facing ? `No puppet faced: ${name}` : name;
}

/** Who hears a press, for the indicator: the agent that was chosen by it, or else the one talked to before. */
export function heardOf(choice: TalkChoice, chosen: { name: string } | null, before: string): { name: string; how: TalkChoice['kind'] } {
  return { name: chosen?.name ?? before, how: chosen ? choice.kind : choice.kind === 'list' ? 'list' : 'last' };
}
