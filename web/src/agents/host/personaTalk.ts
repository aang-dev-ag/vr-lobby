/**
 * Personas that talk to each other (`persona_say`, mcp/toolsPersonas.ts). What one says is a turn for the other: it
 * arrives as a prompt that says who it is from. Unless it is quiet, the one that speaks first walks up to the other
 * (world/puppets/visit.ts) and is then heard in the room, so that the players can follow the conversation. One of
 * the friend's is reached through their page (persona/friendTalk.ts).
 */
import { WorldError } from '../../world/types.ts';
import { friendTalk, type Told } from '../../persona/friendTalk.ts';
import { playerName, type PlayerSide } from '../../ui/guest.ts';
import type { AgentRef, ChatMessage } from '../agentChat.ts';
import { personaNote } from './acp/prompts.ts';
import type { MinimalAcpHost } from './acp/slots.ts';
import type { ChatStore } from './mcp/chat.ts';
import type { PageOpsRunner } from './pageOps.ts';

/**
 * So much personas say to each other with no word from a player, so that two of them do not go on for ever at their
 * owner's cost. It starts anew when a player speaks to any of them, or when they were quiet for a while.
 */
export const MAX_UNATTENDED = 30;
export const UNATTENDED_QUIET_MS = 10 * 60_000;
/** From so many left on, they are told to come to an end. */
const ENDING = 4;

export interface PersonaTalkOptions {
  acp: () => Pick<MinimalAcpHost, 'sessions' | 'instanceOf' | 'agentOf' | 'prompt'>;
  chat: Pick<ChatStore, 'add' | 'amend'>;
  page: Pick<PageOpsRunner, 'run'>;
  aloud: (text: string, agent: AgentRef, convo: string) => void;
  /** It said this for itself, so that its written answer does not say it again. */
  spoke: (convo: string, text: string) => void;
  now?: () => number;
}

/** Somebody to talk to. `name`: as the one that speaks calls it. */
interface Listener {
  name: string;
  convo?: string;
  friend?: { id: string; instance?: string; name: string };
}

export interface Said {
  said_to: string;
  next: string;
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
/** A persona of the other player's, told from one's own of the same name. */
const ofFriend = (name: string): string => `${name} (${playerName('friend') || 'the other player'}'s)`;

export function createPersonaTalk(options: PersonaTalkOptions) {
  const { acp, chat, page, now = Date.now } = options;
  /** Whose turn each conversation is in: what it says to another is that player's doing (ui/guest.ts). */
  const turnBy = new Map<string, PlayerSide>();
  /** The friend's instances that spoke to one here, by name: an answer goes to that one. */
  const met = new Map<string, { id: string; instance?: string; name: string }>();
  /** Conversations that spoke to another persona aloud in the turn they are in. */
  const spoke = new Set<string>();
  let unattended = 0;
  let lastMs = -Infinity;

  const counted = (): number => {
    const at = now();
    if (at - lastMs > UNATTENDED_QUIET_MS) unattended = 0;
    lastMs = at;
    return ++unattended;
  };
  const left = (): number => MAX_UNATTENDED - unattended;
  const exhausted = (): boolean => now() - lastMs <= UNATTENDED_QUIET_MS && left() <= 0;

  const here = (): Array<{ convo: string; id: string; name: string; paused: boolean }> =>
    (acp().sessions?.open ?? []).flatMap(({ key, paused }) => {
      const instance = acp().instanceOf(key);
      const name = acp().agentOf(key)?.name;
      return instance && name ? [{ convo: key, id: instance.id, name, paused: paused === true }] : [];
    });

  const others = (convo: string): Listener[] => [
    ...here().filter((i) => i.convo !== convo).map((i) => ({ name: i.name, convo: i.convo })),
    ...(friendTalk()?.personas() ?? []).map((p) => ({ name: ofFriend(p.name), friend: p })),
  ];

  const listenerOf = (convo: string, to: string): Listener => {
    const all = others(convo);
    const known = [...met.values()].find((m) => same(ofFriend(m.name), to) || same(m.name, to));
    const found =
      all.find((l) => same(l.name, to)) ??
      (known && friendTalk()?.personas().some((p) => p.id === known.id) ? { name: ofFriend(known.name), friend: known } : undefined) ??
      all.find((l) => l.friend && same(l.friend.name, to));
    if (found) return found;
    throw new WorldError('not_found', `there is no other persona "${to}" in the room${all.length ? `; there are ${all.map((l) => l.name).join(', ')}` : '; you are the only one'}`);
  };

  /** Gives it to one that runs here. False where that one is gone or paused. */
  const hear = (convo: string, from: string, label: string, { text, quiet }: Told, player: PlayerSide | undefined): boolean => {
    if (!here().some((i) => i.convo === convo && !i.paused)) return false;
    const agent = acp().agentOf(convo);
    const line = chat.add({ from: 'player', event: from, text, convo, ...(agent ? { agent } : {}) });
    const note = personaNote(label, { quiet: quiet === true, left: left() <= ENDING ? Math.max(0, left()) : undefined });
    const delivered = acp().prompt(text, { convo, notes: [note], woke: true, ...(player ? { player } : {}) });
    if (!delivered) chat.amend(line, (m: ChatMessage) => ({ ...m, undelivered: true }));
    return delivered;
  };

  /** Why `listener` cannot be spoken to now, or null. Asked before anybody walks or speaks. */
  const unavailable = ({ convo, friend }: Listener): string | null => {
    if (friend) return friendTalk()?.unavailable() ?? null;
    return here().some((i) => i.convo === convo && i.paused) ? 'its owner paused it' : null;
  };

  return {
    turn(convo: string, player?: PlayerSide): void {
      spoke.delete(convo);
      if (player) turnBy.set(convo, player);
      else turnBy.delete(convo);
    },

    /**
     * Whether the persona spoke to another aloud in its turn. What it then still writes is most often about that ("I
     * told Carl and wait for his answer"), whatever it is told: it stays in the conversation and is not read aloud.
     */
    spokeIn: (convo: string): boolean => spoke.has(convo),

    /** A player spoke to an agent: the personas may go on. */
    attended(): void {
      unattended = 0;
    },

    /** Whom the persona of `convo` can talk to. */
    names: (convo: string): string[] => others(convo).map((l) => l.name),

    async say(convo: string, to: string, text: string, quiet: boolean): Promise<Said> {
      const listener = listenerOf(convo, to);
      const why = unavailable(listener);
      if (why !== null) throw new WorldError('unavailable', `${listener.name} does not hear you now: ${why}`);
      if (exhausted()) {
        throw new WorldError('limit', `you personas have said ${MAX_UNATTENDED} things to each other without a word from a player, which is the most. Stop here; you can go on once a player speaks to one of you`);
      }
      const agent = acp().agentOf(convo);
      const instance = acp().instanceOf(convo);
      if (!agent || !instance) throw new WorldError('unavailable', 'you are not in the room');
      counted();
      const player = turnBy.get(convo);
      const told: Told = { from: { id: instance.id, instance: convo, name: agent.name }, text, ...(quiet ? { quiet } : {}) };
      if (!quiet) {
        // They are heard from where they stand if the way there fails.
        await page
          .run('persona_visit', { convo, to: listener.friend ? { friend: listener.friend.name } : { convo: listener.convo } })
          .catch((error: unknown) => console.warn('[vr-lobby] a persona did not get to the one it talks to', error));
        await page.run('room_caption', { text, agent, convo });
      }
      chat.add({ from: 'agent', text: quiet ? `(only to ${listener.name}) ${text}` : text, agent, convo });
      if (!quiet) {
        spoke.add(convo);
        options.spoke(convo, text);
        options.aloud(text, agent, convo);
      }
      const delivered = listener.friend ? friendTalk()?.tell(listener.friend, told) : hear(listener.convo!, agent.name, agent.name, told, player);
      if (!delivered) throw new WorldError('unavailable', `${listener.name} did not get it: it left the room, was paused, or has too much waiting`);
      return {
        said_to: listener.name,
        next: `If ${listener.name} answers, you are given a turn with it: end yours now, and write nothing, as your written answer goes to the players.${left() <= ENDING ? ` Bring this to an end: ${Math.max(0, left())} more can be said before a player has to speak.` : ''}`,
      };
    },

    /** One of the friend's personas said it to one that runs here. */
    arrived(to: { id: string; instance?: string }, told: Told): void {
      const mine = here().filter((i) => i.id === to.id);
      const listener = mine.find((i) => i.convo === to.instance) ?? mine[0];
      if (!listener || exhausted()) return;
      counted();
      const { from } = told;
      const label = ofFriend(from.name);
      met.delete(label);
      met.set(label, from);
      if (!told.quiet) void page.run('persona_face', { convo: listener.convo, to: { friend: from.name } }).catch(() => undefined);
      hear(listener.convo, from.name, label, told, 'friend');
    },
  };
}
export type PersonaTalk = ReturnType<typeof createPersonaTalk>;
