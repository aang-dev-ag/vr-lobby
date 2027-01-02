import { NEAR_M } from '../ui/nearMessages.ts';
import type { Vec3Tuple } from '../protocol/packets.ts';
import { HOSTED_AGENT_ID, type ChatMessage } from '../agents/agentChat.ts';
import type { RoomPresence } from './roomUiTypes.ts';

/** For this long after the player said something to an agent, what it shows comes to them. */
export const ADDRESSED_MS = 120_000;
/** Above the eyes of a puppet, where a window of its agent stands. */
const OVER_M = 0.25;

interface Deps {
  /** Looked up at each call: the page makes its puppets after its UI. */
  puppets: () => {
    list(): ReadonlyArray<{ id: string }>;
    get(id: string): { pos: Vec3Tuple } | null;
    holding(id: string): Partial<Record<string, string>>;
  };
  chat: () => readonly ChatMessage[];
  /** The puppet of an agent, by the id it calls with. */
  bodyOf: (by: string) => string | undefined;
  head: () => { x: number; z: number };
  /** Somebody on this page holds it: the player, or a puppet. */
  isHeld: (id: string) => boolean;
  now?: () => number;
}

/** What the room's UI asks about who is where (`RoomPresence`). */
export function roomPresence({ puppets, chat, bodyOf, head, isHeld, now = Date.now }: Deps): RoomPresence {
  const addressed = (by: string): boolean =>
    chat().some(
      (m) => m.from === 'player' && now() - m.at_ms < ADDRESSED_MS && ((m.taken_by ?? m.agent)?.id === by || (by === HOSTED_AGENT_ID && m.convo !== undefined)),
    );
  return {
    holds: (id) => isHeld(id) && !puppets().list().some((a) => Object.values(puppets().holding(a.id)).includes(id)),
    agentSpot(by) {
      const puppet = bodyOf(by);
      const actor = puppet === undefined ? null : puppets().get(puppet);
      if (!actor || addressed(by)) return null;
      const { x, z } = head();
      if (Math.hypot(actor.pos[0] - x, actor.pos[2] - z) <= NEAR_M) return null;
      return [actor.pos[0], actor.pos[1] + OVER_M, actor.pos[2]];
    },
  };
}
