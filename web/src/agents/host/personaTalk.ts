/**
 * Conversations between personas (`conversation_start`, `conversation_say`; mcp/toolsPersonas.ts). Each has an id, its
 * lines in the order they were said, and two sides that take turns. A line is said aloud when the one before it is
 * over, and then given to the other side. Whoever said one waits in the same tool call for the answer, so that an
 * agent does not end its turn, and tell the players about it, after each line.
 *
 * An agent whose program does not wait that long, or that ended its turn, gets the answer as its next request. One of
 * the friend's is reached through their page (persona/friendTalk.ts), which keeps the conversation too; a page from
 * before conversations sends and takes the lines alone.
 *
 * A persona is in one conversation at a time. Who speaks to one that is in another is told to hang on, by the page and
 * in its voice, and waits in its queue: when it is free it goes back to the first of them, and is given what they said.
 */
import { WorldError } from '../../world/types.ts';
import { friendTalk, type Speaker, type Told } from '../../persona/friendTalk.ts';
import { playerName, type PlayerSide } from '../../ui/guest.ts';
import type { AgentRef, ChatMessage } from '../agentChat.ts';
import type { StoredTalk } from '../../minimalBridge/contracts.ts';
import { personaNote } from './acp/prompts.ts';
import type { MinimalAcpHost } from './acp/hostContract.ts';
import type { ChatStore } from './mcp/chat.ts';
import type { PageOpsRunner } from './pageOps.ts';
import type { TalkStore } from './talkStore.ts';

/**
 * So much personas say to each other with no word from a player, so that two of them do not go on for ever at their
 * owner's cost. It starts anew when a player speaks to any of them, or when they were quiet for a while.
 */
export const MAX_UNATTENDED = 200;
export const UNATTENDED_QUIET_MS = 10 * 60_000;
/** From so many left on, they are told to come to an end. */
const ENDING = 4;
/** One call takes at most this long: many programs give up on a tool after a minute. */
export const CALL_MS = 50_000;
/** Who has not answered so long after the last line is not waited for any more. */
export const NO_ANSWER_MS = 150_000;

/** What a persona says to one that speaks to it while it talks with another. */
export const HANG_ON = "Hang on, I'm in a conversation and I'll come back to you.";

export interface PersonaTalkOptions {
  acp: () => Pick<MinimalAcpHost, 'sessions' | 'instanceOf' | 'agentOf' | 'prompt' | 'busy'>;
  chat: Pick<ChatStore, 'add' | 'amend'>;
  page: Pick<PageOpsRunner, 'run'>;
  talks: TalkStore;
  aloud: (text: string, agent: AgentRef, convo: string) => void;
  /** It said this for itself, so that its written answer does not say it again. */
  spoke: (convo: string, text: string) => void;
  /** What the conversation does from here on follows what one of the friend's said: it counts as theirs. */
  heardFriend?: (convo: string) => void;
  now?: () => number;
}

/** Somebody to talk to. `name`: as the one that speaks calls it. */
interface Listener {
  name: string;
  convo?: string;
  friend?: Speaker;
}

interface Line {
  from: string;
  text: string;
  /** The conversation is over with it. */
  end: boolean;
  /** Who says it has nothing more to say, and the other may have. */
  closing: boolean;
  /** Whose doing it is, as far as it is known here. */
  player?: PlayerSide;
  /** It waited until the one it was said to was free. */
  kept?: true;
}

/** What a call of `conversation_say` comes back with. */
export type Answer = { conversation: string } & (
  | { from: string; text: string; ended?: true; next: string }
  | { from: string; text: string; queued: true; next: string }
  | { waiting: true; next: string }
  | { ended: true; next: string }
  | { answer: null; next: string }
  | { player_spoke: true; next: string }
);

interface Side extends Listener {
  /** What was said to it and it has not been given yet. */
  unread: Line | null;
  /** Its call that waits for the answer. */
  waiting: ((answer: 'line' | 'over' | 'player' | 'silent' | 'held') => void) | null;
  /** It was given a line as a request of its own, and has not answered yet. */
  asked: boolean;
}

interface Talk {
  id: string;
  sides: [Side, Side];
  /** Whose line was the last. */
  last: Side | null;
  /** Who has nothing more to say, by its last line. It is over when the other says so too: what is asked last is answered. */
  leaving: Side | null;
  /** Who is in another conversation and comes back to this one: what was said to it waits. */
  held: Side | null;
  /** A line reached the other, who was free for it: the two are not kept apart any more. */
  going: boolean;
  saidAtMs: number;
  over: boolean;
  /** It began on this page, whose player has the panel of it; the friend is shown that one. */
  ours: boolean;
  /** The lines that are to be said, one after the other. */
  saying: Promise<void>;
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
/** A persona of the other player's, told from one's own of the same name. */
const ofFriend = (name: string): string => `${name} (${playerName('friend') || 'the other player'}'s)`;
const SILENT_END = 'end your turn and write nothing: what you write is not read aloud. Only if a player asked you to find something out, tell them that with chat_say.';

export function createPersonaTalk(options: PersonaTalkOptions) {
  const { acp, chat, page, talks: stored, now = Date.now } = options;
  /** Whose turn each conversation is in: what it says to another is that player's doing (ui/guest.ts). */
  const turnBy = new Map<string, PlayerSide>();
  const talks = new Map<string, Talk>();
  /** The instances that talked with another persona in the turn they are in. */
  const talked = new Set<string>();
  /** Those that were called away from a conversation by a player, until their next turn. */
  const calledAway = new Set<string>();
  /** The conversations that wait for one of ours to be free, the first one first. */
  const queue: Talk[] = [];
  /** For those of ours with a queue: when the conversation they are in counts as given up. */
  const freeing = new Map<string, ReturnType<typeof setTimeout>>();
  let unattended = 0;
  let lastMs = -Infinity;

  const counted = (): void => {
    const at = now();
    if (at - lastMs > UNATTENDED_QUIET_MS) unattended = 0;
    lastMs = at;
    unattended++;
  };
  const left = (): number => Math.max(0, MAX_UNATTENDED - unattended);
  const exhausted = (): boolean => now() - lastMs <= UNATTENDED_QUIET_MS && left() === 0;
  const ending = (): string => (left() > ENDING ? '' : ` Bring it to an end: ${left()} more can be said before a player has to speak.`);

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
    const found = all.find((l) => same(l.name, to)) ?? all.find((l) => l.friend && same(l.friend.name, to));
    if (found) return found;
    throw new WorldError('not_found', `there is no other persona "${to}" in the room${all.length ? `; there are ${all.map((l) => l.name).join(', ')}` : '; you are the only one'}`);
  };

  /** Why `listener` cannot be spoken to now, or null. Asked before anybody walks or speaks. */
  const unavailable = ({ convo, friend }: Listener): string | null => {
    if (friend) return friendTalk()?.unavailable() ?? (friendTalk()?.personas().some((p) => p.id === friend.id) ? null : 'it left the room');
    const mine = here().find((i) => i.convo === convo);
    return !mine ? 'it left the room' : mine.paused ? 'its owner paused it' : null;
  };

  const sideOf = (talk: Talk, convo: string): Side | undefined => talk.sides.find((s) => s.convo === convo);
  const otherOf = (talk: Talk, side: Side): Side => talk.sides[side === talk.sides[0] ? 1 : 0];
  /** How the page's ops name a side (world/puppets/visit.ts). */
  const who = (side: Side): Record<string, string | undefined> => (side.friend ? { friend: side.friend.name } : { convo: side.convo });

  // --- What is kept and shown of it.

  const show = (talk: Talk): void => {
    const record = stored.get(talk.id);
    if (!record) return;
    const turn = talk.over ? null : talk.last ? otherOf(talk, talk.last).name : talk.sides[0].name;
    void page.run('talk_show', { ...record, turn, ...(talk.ours ? {} : { past: true }) }).catch((error: unknown) => console.warn('[vr-lobby] a conversation is not shown', error));
  };

  const write = (talk: Talk, line?: Pick<Line, 'from' | 'text'>): void => {
    const before = stored.get(talk.id);
    const record: StoredTalk = {
      id: talk.id,
      between: [talk.sides[0].name, talk.sides[1].name],
      convos: talk.sides.flatMap((s) => (s.convo === undefined ? [] : [s.convo])),
      started_ms: before?.started_ms ?? now(),
      lines: [...(before?.lines ?? []), ...(line ? [{ from: line.from, text: line.text, at_ms: now() }] : [])],
      ...(talk.over ? { ended: true as const } : {}),
    };
    stored.put(record);
    show(talk);
  };

  const begin = (id: string, one: Listener, other: Listener, ours: boolean): Talk => {
    const side = (l: Listener): Side => ({ ...l, unread: null, waiting: null, asked: false });
    const talk: Talk = { id, sides: [side(one), side(other)], last: null, leaving: null, held: null, going: false, saidAtMs: now(), over: false, ours, saying: Promise.resolve() };
    talks.set(id, talk);
    return talk;
  };

  const finish = (talk: Talk): void => {
    if (talk.over) return;
    talk.over = true;
    unhold(talk);
    write(talk);
    for (const side of talk.sides) side.waiting?.(side.unread ? 'line' : 'over');
    // What was not taken yet is still given: it stays until then.
    if (talk.sides.every((s) => !s.unread)) talks.delete(talk.id);
    for (const { convo } of talk.sides) if (convo !== undefined) queueMicrotask(() => void comeBack(convo));
  };

  // --- Giving a line to one that runs here.

  /** As a request of its own, which says who it is from. */
  const ask = (talk: Talk, side: Side): boolean => {
    const line = side.unread;
    if (!line || side.convo === undefined) return false;
    side.unread = null;
    side.asked = true;
    const player = otherOf(talk, side).friend ? 'friend' : line.player;
    const note = personaNote(line.from, { conversation: talk.id, over: talk.over, closing: line.closing, kept: line.kept === true, left: left() <= ENDING ? left() : undefined });
    if (talk.over) talks.delete(talk.id);
    return acp().prompt(line.text, { convo: side.convo, notes: [note], woke: true, ...(player ? { player } : {}) });
  };

  // --- One that is in another conversation.

  const unhold = (talk: Talk): void => {
    talk.held = null;
    if (queue.includes(talk)) queue.splice(queue.indexOf(talk), 1);
  };

  /** How long `convo` is still taken up by a conversation other than `but`, unless that one goes on or is over; 0: it is free. */
  const engagedMs = (convo: string, but?: Talk): number =>
    Math.max(0, ...[...talks.values()].filter((t) => t !== but && !t.over && !t.held && t.last && sideOf(t, convo)).map((t) => t.saidAtMs + NO_ANSWER_MS - now()));

  /** It says that it comes back, without being asked: its agent is busy with the other conversation. */
  const hangOn = async (talk: Talk, side: Side): Promise<void> => {
    const convo = side.convo!;
    const other = otherOf(talk, side);
    await page.run('persona_listen', { convo, to: who(other) }).catch((error: unknown) => console.warn('[vr-lobby] a persona does not know whether the other is speaking', error));
    const agent = acp().agentOf(convo);
    const instance = acp().instanceOf(convo);
    // It was free before it got to say so.
    if (talk.held !== side || !agent || !instance) return;
    await page.run('room_caption', { text: HANG_ON, agent, convo }).catch((error: unknown) => console.warn('[vr-lobby] a line is not shown', error));
    chat.add({ from: 'agent', text: HANG_ON, agent, convo });
    options.aloud(HANG_ON, agent, convo);
    write(talk, { from: agent.name, text: HANG_ON });
    if (other.friend) friendTalk()?.tell(other.friend, { from: { id: instance.id, instance: convo, name: agent.name }, text: HANG_ON, conversation: talk.id, hold: true });
    else other.waiting?.('held');
  };

  const hold = (talk: Talk, side: Side, line: Line): void => {
    // A page from before this answers to the "hang on".
    side.unread = side.unread ? { ...line, text: `${side.unread.text}\n${line.text}` } : line;
    if (talk.held === side) return;
    talk.held = side;
    queue.push(talk);
    talk.saying = talk.saying.then(() => hangOn(talk, side));
    void comeBack(side.convo!);
  };

  /** Where `convo` is free, it goes to the first one that waits for it. */
  const comeBack = async (convo: string): Promise<void> => {
    clearTimeout(freeing.get(convo));
    freeing.delete(convo);
    const talk = queue.find((t) => t.held?.convo === convo);
    // The end of its turn brings it here again.
    if (!talk || acp().busy(convo)) return;
    const taken = engagedMs(convo);
    if (taken > 0) {
      freeing.set(convo, setTimeout(() => void comeBack(convo), taken));
      return;
    }
    const side = sideOf(talk, convo)!;
    const other = otherOf(talk, side);
    unhold(talk);
    if (unavailable(side) !== null || unavailable(other) !== null) {
      side.unread = null;
      finish(talk);
      return;
    }
    // From here on it is in this one.
    talk.saidAtMs = now();
    if (side.unread) side.unread.kept = true;
    await page.run('persona_visit', { convo, to: who(other) }).catch((error: unknown) => console.warn('[vr-lobby] a persona did not get back to the one that waits for it', error));
    // In a turn that began meanwhile, it is asked at the end of that.
    if (!acp().busy(convo)) ask(talk, side);
  };

  /** False where that one is gone or paused, or has too much waiting. */
  const give = (talk: Talk, side: Side, line: Line): boolean => {
    const { convo } = side;
    if (convo === undefined || unavailable(side) !== null) return false;
    const agent = acp().agentOf(convo);
    const at = chat.add({ from: 'player', event: line.from, text: line.text, convo, ...(agent ? { agent, taken_by: agent } : {}) });
    if (!talk.over && !side.waiting && (talk.held === side || (!talk.going && engagedMs(convo, talk) > 0))) {
      hold(talk, side, line);
      return true;
    }
    talk.going = true;
    side.unread = line;
    if (side.waiting) {
      side.waiting('line');
      return true;
    }
    // In a turn it may be about to wait for this; what it has not taken by the end of that turn is asked then.
    if (acp().busy(convo)) return true;
    if (ask(talk, side)) return true;
    chat.amend(at, (m: ChatMessage) => ({ ...m, undelivered: true }));
    return false;
  };

  /** Says it once the other is silent, and passes it on. */
  const sayAloud = async (talk: Talk, side: Side, line: Line, signal: AbortSignal | undefined, before: Pick<Talk, 'last' | 'leaving'>): Promise<void> => {
    const convo = side.convo!;
    const other = otherOf(talk, side);
    await page.run('persona_listen', { convo, to: who(other) }).catch((error: unknown) => console.warn('[vr-lobby] a persona does not know whether the other is speaking', error));
    // Stopped before it was heard: it was not said, and it is still its turn.
    if (signal?.aborted) {
      Object.assign(talk, before);
      return;
    }
    const agent = acp().agentOf(convo);
    const instance = acp().instanceOf(convo);
    if (talk.over || !agent || !instance) return;
    await page.run('room_caption', { text: line.text, agent, convo }).catch((error: unknown) => console.warn('[vr-lobby] a line is not shown', error));
    chat.add({ from: 'agent', text: line.text, agent, convo });
    options.spoke(convo, line.text);
    options.aloud(line.text, agent, convo);
    talk.saidAtMs = now();
    write(talk, line);
    if (line.end) talk.over = true;
    const told: Told = { from: { id: instance.id, instance: convo, name: agent.name }, text: line.text, conversation: talk.id, ...(line.end ? { end: true as const } : {}), ...(line.closing ? { closing: true as const } : {}) };
    const delivered = other.friend ? friendTalk()?.tell(other.friend, told) === true : give(talk, other, line);
    // Whether it is free, their page knows.
    if (delivered && other.friend) talk.going = true;
    if (!delivered || line.end) {
      talk.over = false;
      finish(talk);
    }
  };

  // --- Waiting for the answer.

  const answerOf = (talk: Talk, side: Side, why: 'line' | 'over' | 'player' | 'silent' | 'late' | 'held'): Answer => {
    const conversation = talk.id;
    const other = otherOf(talk, side).name;
    const line = side.unread;
    if (line) {
      side.unread = null;
      side.asked = false;
      // It went to it by itself.
      unhold(talk);
      if (otherOf(talk, side).friend && side.convo !== undefined) {
        turnBy.set(side.convo, 'friend');
        options.heardFriend?.(side.convo);
      }
      if (talk.over) talks.delete(talk.id);
      const said = { conversation, from: line.from, text: line.text };
      return talk.over
        ? { ...said, ended: true, next: `That was the last line of this conversation: ${SILENT_END}` }
        : { ...said, next: `Your turn: answer with conversation_say.${line.closing ? ` ${other} has nothing more to say: if something is open between you, go on with that, and otherwise say goodbye with end: true.` : ''}${ending()}` };
    }
    const silent = why === 'silent' || now() - talk.saidAtMs >= NO_ANSWER_MS;
    // It was done, and nothing came to that.
    if (silent && why !== 'player' && talk.leaving === side) finish(talk);
    if (why === 'over' || talk.over) return { conversation, ended: true, next: `The conversation is over: ${SILENT_END}` };
    if (why === 'player') return { conversation, player_spoke: true, next: 'A player has something for you: end your turn now and write nothing, it is your next request. This conversation stays open.' };
    if (talk.held) return { conversation, from: other, text: HANG_ON, queued: true, next: `${other} is in another conversation and comes back to you after it. What it then says is your next request: ${SILENT_END}` };
    if (silent) return { conversation, answer: null, next: `${other} has not answered. If it still does, you get a turn with it: ${SILENT_END}` };
    return { conversation, waiting: true, next: `${other} has not answered yet: call conversation_say again with only the conversation, to go on waiting.` };
  };

  const waitFor = (talk: Talk, side: Side, untilMs: number, signal?: AbortSignal): Promise<Answer> => {
    if (side.unread || talk.over || talk.held) return Promise.resolve(answerOf(talk, side, 'line'));
    return new Promise((resolve) => {
      const settle = (why: 'line' | 'over' | 'player' | 'silent' | 'late' | 'held' | 'gone'): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', gone);
        side.waiting = null;
        // Nobody reads the answer of a call that was given up: what comes is kept for the next one.
        resolve(why === 'gone' ? { conversation: talk.id, waiting: true, next: '' } : answerOf(talk, side, why));
      };
      const gone = (): void => settle('gone');
      const timer = setTimeout(() => settle('late'), Math.max(0, untilMs - Date.now()));
      side.waiting?.('silent');
      side.waiting = settle;
      if (signal?.aborted) gone();
      else signal?.addEventListener('abort', gone, { once: true });
    });
  };

  const say = async (convo: string, id: string, text: string | undefined, end: boolean, signal?: AbortSignal, untilMs = Date.now() + CALL_MS): Promise<Answer> => {
    const talk = talks.get(id);
    const side = talk && sideOf(talk, convo);
    if (!talk || !side) {
      const over = stored.get(id)?.convos.includes(convo) === true;
      throw new WorldError('not_found', over ? 'that conversation is over; conversation_start begins another' : `you are in no conversation "${id}"; conversation_start begins one`);
    }
    talked.add(convo);
    // What the other said meanwhile comes first: an answer to it may be another than this.
    if (text === undefined || side.unread || talk.over) return waitFor(talk, side, untilMs, signal);
    const other = otherOf(talk, side);
    if (talk.held) throw new WorldError('invalid', `${other.name} is in another conversation and comes back to you after it: ${SILENT_END}`);
    if (talk.last === side && now() - talk.saidAtMs < NO_ANSWER_MS) {
      throw new WorldError('invalid', `it is ${other.name}'s turn: call conversation_say with only the conversation, to wait for the answer`);
    }
    const why = unavailable(other);
    if (why !== null) {
      finish(talk);
      throw new WorldError('unavailable', `${other.name} does not hear you: ${why}. The conversation is over`);
    }
    if (exhausted()) {
      finish(talk);
      throw new WorldError('limit', `you personas have said ${MAX_UNATTENDED} things to each other without a word from a player, which is the most. Stop here; you can go on once a player speaks to one of you`);
    }
    counted();
    const before = { last: talk.last, leaving: talk.leaving };
    const over = end && (talk.leaving === other || left() === 0);
    talk.last = side;
    talk.leaving = end ? side : null;
    // Given up meanwhile: the other may be in another one by now.
    if (now() - talk.saidAtMs >= NO_ANSWER_MS) talk.going = false;
    talk.saidAtMs = now();
    side.asked = false;
    other.asked = false;
    const agent = acp().agentOf(convo);
    const line: Line = { from: agent?.name ?? 'A persona', text, end: over, closing: end && !over, ...(turnBy.has(convo) ? { player: turnBy.get(convo)! } : {}) };
    talk.saying = talk.saying.then(() => sayAloud(talk, side, line, signal, before));
    const said = talk.saying;
    if (!over) return waitFor(talk, side, untilMs, signal);
    await Promise.race([said, new Promise((done) => setTimeout(done, Math.max(0, untilMs - Date.now())))]);
    return { conversation: id, ended: true, next: `You said the last line: ${SILENT_END}` };
  };

  return {
    begin(convo: string, player?: PlayerSide): void {
      talked.delete(convo);
      calledAway.delete(convo);
      if (player) turnBy.set(convo, player);
      else turnBy.delete(convo);
    },

    /** Its turn is over: what was said to it and it did not wait for is its next request. */
    end(convo: string): void {
      talked.delete(convo);
      turnBy.delete(convo);
      // It comes back to it after what the player wants.
      if (calledAway.delete(convo)) return;
      for (const talk of [...talks.values()]) {
        const side = sideOf(talk, convo);
        if (!side || talk.held) continue;
        if (side.unread) queueMicrotask(() => ask(talk, side));
        // The other had nothing more to say, and it does not either.
        else if (!talk.over && talk.leaving !== null && talk.leaving !== side && talk.last === talk.leaving) finish(talk);
        // It was asked, and its turn ended without an answer.
        else if (side.asked && !talk.over) {
          side.asked = false;
          // The other may say something more.
          talk.last = null;
          otherOf(talk, side).waiting?.('silent');
        }
      }
      queueMicrotask(() => void comeBack(convo));
    },

    /**
     * Whether it talked with another persona in its turn. What it then still writes is most often about that ("I told
     * Carl and wait for his answer"), whatever it is told: it stays in its panel and is not read aloud.
     */
    talkedIn: (convo: string): boolean => talked.has(convo),

    /** Whether its turn is there to answer another persona: what it writes before it does is no word to the players. */
    asked: (convo: string): boolean => [...talks.values()].some((talk) => sideOf(talk, convo)?.asked === true),

    /** A player spoke to an agent: the personas may go on. */
    attended(): void {
      unattended = 0;
    },

    /** Something else is there for it: it does not wait for an answer any longer. */
    interrupt(convo: string): void {
      calledAway.add(convo);
      for (const talk of talks.values()) sideOf(talk, convo)?.waiting?.('player');
    },

    /** For one that a player's words stopped: the conversations it is still in. */
    stillOpen: (convo: string): string[] =>
      [...talks.values()].flatMap((talk) => {
        const side = sideOf(talk, convo);
        if (!side || talk.over || talk.held) return [];
        const turn = talk.last === side && !side.unread ? 'with only the conversation, as your last line was said' : 'when you have dealt with this';
        return [`Your conversation "${talk.id}" with ${otherOf(talk, side).name} is still open, and it waits for you: do not begin another, go on with conversation_say, ${turn}.`];
      }),

    /** A player stopped it: it is in no conversation any more. */
    stopped(convo: string): void {
      for (const talk of [...talks.values()]) if (sideOf(talk, convo)) finish(talk);
    },

    /** Whom the persona of `convo` can talk to. */
    names: (convo: string): string[] => others(convo).map((l) => l.name),

    /** With `text`, it is said at once and the answer waited for. */
    async start(convo: string, to: string, { text, walk, signal }: { text?: string; walk?: boolean; signal?: AbortSignal } = {}): Promise<Answer | { conversation: string; with: string; next: string }> {
      const untilMs = Date.now() + CALL_MS;
      const listener = listenerOf(convo, to);
      const why = unavailable(listener);
      if (why !== null) throw new WorldError('unavailable', `${listener.name} does not hear you now: ${why}`);
      const me = acp().agentOf(convo);
      if (!me || !acp().instanceOf(convo)) throw new WorldError('unavailable', 'you are not in the room');
      talked.add(convo);
      // The two are in one already: that goes on.
      const open = [...talks.values()].find((t) => {
        const side = sideOf(t, convo);
        return side && !t.over && (listener.friend ? otherOf(t, side).friend?.id === listener.friend.id : otherOf(t, side).convo === listener.convo);
      });
      const talk = open ?? begin(stored.newId(), { name: me.name, convo }, listener, true);
      if (!open) write(talk);
      if (walk) {
        // They are heard from where they stand if the way there fails.
        await page.run('persona_visit', { convo, to: who(otherOf(talk, sideOf(talk, convo)!)) }).catch((error: unknown) => console.warn('[vr-lobby] a persona did not get to the one it talks to', error));
      }
      // Called again after it was stopped: its line was said, and the answer is what is missing.
      if (text !== undefined && open && open.last === sideOf(open, convo)) return waitFor(talk, sideOf(talk, convo)!, untilMs, signal);
      if (text !== undefined && !signal?.aborted) return say(convo, talk.id, text, false, signal, untilMs);
      return { conversation: talk.id, with: listener.name, next: 'Say the first line with conversation_say.' };
    },

    say,

    /** One of the friend's personas said it to one that runs here. */
    arrived(to: { id: string; instance?: string }, told: Told): void {
      const { from, text, conversation, end, closing, hold: holds } = told;
      const mine = here().filter((i) => i.id === to.id);
      const listener = mine.find((i) => i.convo === to.instance) ?? mine[0];
      if (!listener || exhausted()) return;
      const name = ofFriend(from.name);
      const withIt = (t: Talk): boolean => {
        const side = sideOf(t, listener.convo);
        return side !== undefined && otherOf(t, side).friend?.id === from.id;
      };
      const known = conversation === undefined ? undefined : talks.get(conversation);
      // One that was stopped here is over, whatever their page still sends of it.
      if (!known && conversation !== undefined && stored.get(conversation)?.ended) return;
      const talk =
        (known && withIt(known) ? known : undefined) ??
        (conversation === undefined ? [...talks.values()].find((t) => !t.over && withIt(t)) : undefined) ??
        begin(known || conversation === undefined ? stored.newId() : conversation, { name, friend: from }, { name: listener.name, convo: listener.convo }, conversation === undefined);
      const side = sideOf(talk, listener.convo)!;
      const other = otherOf(talk, side);
      // The answer goes to the very one that spoke.
      other.friend = from;
      if (holds) {
        talk.held = other;
        talk.going = false;
        write(talk, { from: name, text });
        side.waiting?.('held');
        return;
      }
      counted();
      // It came back.
      if (talk.held === other) talk.held = null;
      if (now() - talk.saidAtMs >= NO_ANSWER_MS) talk.going = false;
      talk.last = other;
      talk.leaving = closing === true ? other : null;
      talk.saidAtMs = now();
      const line: Line = { from: name, text, end: end === true, closing: closing === true };
      void page.run('persona_face', { convo: listener.convo, to: { friend: from.name } }).catch(() => undefined);
      write(talk, line);
      if (end) talk.over = true;
      if (!give(talk, side, line) || end) {
        talk.over = false;
        finish(talk);
      }
    },
  };
}
export type PersonaTalk = ReturnType<typeof createPersonaTalk>;
