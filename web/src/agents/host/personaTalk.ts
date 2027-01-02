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
 *
 * Or it invites them: a conversation can have more than two. Each line is heard by all, and one of them speaks next,
 * which the speaker may name; it is then given all that was said since its last turn. Who says it is done leaves, until
 * there are two again. Where some of them are the friend's, both pages keep the whole of it, and each message says who
 * is in it and who is next.
 */
import { WorldError } from '../../world/types.ts';
import { friendTalk, type Speaker, type TalkMember, type Told } from '../../persona/friendTalk.ts';
import { playerName, type PlayerSide } from '../../ui/guest.ts';
import type { AgentRef, ChatMessage } from '../agentChat.ts';
import type { StoredTalk } from '../../minimalBridge/contracts.ts';
import { personaNote } from './acp/prompts.ts';
import type { MinimalAcpHost } from './acp/hostContract.ts';
import type { ChatStore } from './mcp/chat.ts';
import type { PageOpsRunner } from './pageOps.ts';
import {
  answered, listed, MAX_TOGETHER, nextAfter, nextInsteadOf, otherOf, othersOf, ready, sameOne, sameSpeaker, sideFrom, sideOf, takeUnread,
  type Line, type Listener, type Side, type Talk, type Why,
} from './personaTalkState.ts';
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
/** What one of ours says that the friend's persona invited, and that is in another conversation: only its own page knows. */
export const NOT_NOW = "I can't join you now, I'm in another conversation.";
/** Of what was said before, one that is invited is told the last lines. */
const TOLD_BEFORE = { lines: 6, chars: 300 };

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

/** What a call of `conversation_say` comes back with. */
export type Answer = { conversation: string } & (
  | { from: string; text: string; ended?: true; next: string }
  | { from: string; text: string; queued: true; next: string }
  | { waiting: true; next: string }
  | { ended: true; next: string }
  | { answer: null; next: string }
  | { player_spoke: true; next: string }
);

/** What a persona wants with a line besides saying it. */
export interface SayMore {
  end?: boolean;
  /** Who is to speak next, by name. */
  to?: string;
  /** Who is to come into the conversation, by name. */
  invite?: string;
}

/** What changes once a line was heard. */
interface Plan {
  next: Side | null;
  joins?: Side;
  leaves: boolean;
  before: Pick<Talk, 'next' | 'leaving'>;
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

  /** How the page's ops name a side (world/puppets/visit.ts). */
  const who = (side: Listener): Record<string, string | undefined> => (side.friend ? { friend: side.friend.name } : { convo: side.convo });

  // --- What is kept and shown of it.

  const show = (talk: Talk): void => {
    const record = stored.get(talk.id);
    if (!record) return;
    const turn = talk.over ? null : ((talk.next ?? talk.sides[0])?.name ?? null);
    void page.run('talk_show', { ...record, turn, here: talk.sides.map(who), ...(talk.ours ? {} : { past: true }) }).catch((error: unknown) => console.warn('[vr-lobby] a conversation is not shown', error));
  };

  const write = (talk: Talk, line?: Pick<Line, 'from' | 'text'>): void => {
    const before = stored.get(talk.id);
    const record: StoredTalk = {
      id: talk.id,
      // Who left is still named: its lines are in it.
      between: [...new Set([...(before?.between ?? []), ...talk.sides.map((s) => s.name)])],
      convos: [...new Set([...(before?.convos ?? []), ...talk.sides.flatMap((s) => (s.convo === undefined ? [] : [s.convo]))])],
      started_ms: before?.started_ms ?? now(),
      lines: [...(before?.lines ?? []), ...(line ? [{ from: line.from, text: line.text, at_ms: now() }] : [])],
      ...(talk.over ? { ended: true as const } : {}),
    };
    stored.put(record);
    show(talk);
  };

  const begin = (id: string, sides: readonly Listener[], ours: boolean): Talk => {
    const talk: Talk = { id, sides: sides.map(sideFrom), next: null, leaving: null, held: null, going: false, grouped: false, lines: 0, saidAtMs: now(), over: false, ours, saying: Promise.resolve() };
    talks.set(id, talk);
    return talk;
  };

  const finish = (talk: Talk): void => {
    if (talk.over) return;
    talk.over = true;
    unhold(talk);
    write(talk);
    for (const side of talk.sides) side.waiting?.(side.unread.length > 0 ? 'line' : 'over');
    // What was not taken yet is still given: it stays until then.
    if (talk.sides.every((s) => s.convo === undefined || s.unread.length === 0)) talks.delete(talk.id);
    for (const { convo } of talk.sides) if (convo !== undefined) queueMicrotask(() => void comeBack(convo));
  };

  // --- Giving a line to one that runs here.

  /** Those that `convo` told to hang on and could bring in instead, as it is told of them. */
  const waitingFor = (talk: Talk, side: Side): string => {
    if (talk.over || talk.sides.length >= MAX_TOGETHER) return '';
    const others = queue.filter((t) => t.held !== null && t.held.convo === side.convo && !talk.sides.some((s) => sameOne(s, otherOf(t, t.held!))));
    return others.map((t) => {
      const { name } = otherOf(t, t.held!);
      return ` ${name} waits to talk with you and said: "${t.held!.unread.map((l) => l.text).join(' ')}" If it is natural, bring ${name} into this conversation with your line and invite: "${name}"; otherwise you go to ${name} after it.`;
    }).join('');
  };

  /** What one of more than two has to know. */
  const together = (talk: Talk, side: Side): string =>
    talk.sides.length < 3 || talk.over ? '' : ` ${listed(othersOf(talk, side).map((s) => s.name))} are in this conversation with you. to: who speaks next, if it matters. end: true: you leave, and the others go on.`;

  /** As a request of its own, which says who it is from. */
  const ask = (talk: Talk, side: Side): boolean => {
    if (side.convo === undefined || !ready(talk, side)) return false;
    const line = takeUnread(side)!;
    side.asked = true;
    const { invitedBy, kept } = side;
    delete side.invitedBy;
    delete side.kept;
    const before = invitedBy === undefined ? [] : (stored.get(talk.id)?.lines ?? []).slice(0, -1).slice(-TOLD_BEFORE.lines).map((l) => `${l.from}: ${l.text.slice(0, TOLD_BEFORE.chars)}`);
    const note = personaNote(line.from, {
      conversation: talk.id, over: talk.over, closing: line.closing, kept: kept === true, left: left() <= ENDING ? left() : undefined,
      ...(invitedBy === undefined ? {} : { invited: before }), more: together(talk, side) + waitingFor(talk, side),
    });
    if (talk.over) talks.delete(talk.id);
    return acp().prompt(line.text, { convo: side.convo, notes: [note], woke: true, ...(line.player ? { player: line.player } : {}) });
  };

  // --- One that is in another conversation.

  const unhold = (talk: Talk): void => {
    talk.held = null;
    if (queue.includes(talk)) queue.splice(queue.indexOf(talk), 1);
  };

  /** How long `convo` is still taken up by a conversation other than `but`, unless that one goes on or is over; 0: it is free. */
  const engagedMs = (convo: string, but?: Talk): number =>
    Math.max(0, ...[...talks.values()].filter((t) => t !== but && !t.over && !t.held && t.next && sideOf(t, convo)).map((t) => t.saidAtMs + NO_ANSWER_MS - now()));

  const listen = async (convo: string, to: readonly Side[]): Promise<void> => {
    for (const side of to) await page.run('persona_listen', { convo, to: who(side) }).catch((error: unknown) => console.warn('[vr-lobby] a persona does not know whether the other is speaking', error));
  };

  /** Shown, in its chat and read aloud. */
  const utter = async (convo: string, agent: AgentRef, text: string): Promise<void> => {
    await page.run('room_caption', { text, agent, convo }).catch((error: unknown) => console.warn('[vr-lobby] a line is not shown', error));
    chat.add({ from: 'agent', text, agent, convo });
    options.aloud(text, agent, convo);
  };

  /** One of ours, as the friend's page is told of it. */
  const speakerOf = (side: Side): Speaker => ({ id: acp().instanceOf(side.convo!)?.id ?? side.convo!, instance: side.convo!, name: acp().agentOf(side.convo!)?.name ?? side.name });

  /** It says that it comes back, without being asked: its agent is busy with the other conversation. */
  const hangOn = async (talk: Talk, side: Side): Promise<void> => {
    const convo = side.convo!;
    const other = otherOf(talk, side);
    await listen(convo, [other]);
    const agent = acp().agentOf(convo);
    // It was free before it got to say so.
    if (talk.held !== side || !agent) return;
    await utter(convo, agent, HANG_ON);
    write(talk, { from: agent.name, text: HANG_ON });
    if (other.friend) friendTalk()?.tell(other.friend, { from: speakerOf(side), text: HANG_ON, conversation: talk.id, hold: true });
    else other.waiting?.('held');
  };

  const hold = (talk: Talk, side: Side): void => {
    // A page from before this answers to the "hang on": that waits too.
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
      side.unread = [];
      finish(talk);
      return;
    }
    // From here on it is in this one.
    talk.saidAtMs = now();
    side.kept = true;
    await page.run('persona_visit', { convo, to: who(other) }).catch((error: unknown) => console.warn('[vr-lobby] a persona did not get back to the one that waits for it', error));
    // In a turn that began meanwhile, it is asked at the end of that.
    if (!acp().busy(convo)) ask(talk, side);
  };

  // --- More than two.

  /** The friend's page is told who is in it and who is next; with `said`, also what was said. `gone`: who just left. */
  const tellGroup = (talk: Talk, by: Side, said: Partial<Told> = {}, gone: readonly Side[] = []): boolean => {
    const to = [talk.next, ...talk.sides, ...gone].find((s) => s?.friend)?.friend;
    if (!to) return true;
    const members = talk.sides.map((s): TalkMember => (s.friend ? { ...s.friend, yours: true } : speakerOf(s)));
    const next = talk.next ? talk.sides.indexOf(talk.next) : -1;
    return friendTalk()?.tell(to, { from: speakerOf(by), text: '', conversation: talk.id, members, ...(next < 0 ? {} : { next }), ...said }) === true;
  };

  /** What they wanted of each other waits no longer where they are in one conversation now. */
  const joinQueued = (talk: Talk): void => {
    for (const t of [...talks.values()]) {
      if (t === talk || !t.held || !t.sides.every((s) => talk.sides.some((m) => sameOne(m, s)))) continue;
      for (const side of t.sides) side.unread = [];
      finish(t);
    }
  };

  /** It is not in the conversation any more; the others go on. */
  const drop = (talk: Talk, side: Side): void => {
    if (talk.next === side) talk.next = nextInsteadOf(talk, side);
    talk.sides = othersOf(talk, side);
    side.unread = [];
    side.waiting?.('over');
    if (side.convo !== undefined) queueMicrotask(() => void comeBack(side.convo!));
  };
  const leave = (talk: Talk, side: Side): void => {
    drop(talk, side);
    tellGroup(talk, side, {}, [side]);
    write(talk);
    advance(talk);
  };

  /** One that was invited goes up to who did it, and has the word. */
  const join = async (talk: Talk, side: Side, by: Side): Promise<void> => {
    side.invitedBy = by.name;
    await page.run('persona_visit', { convo: side.convo, to: who(by) }).catch((error: unknown) => console.warn('[vr-lobby] a persona did not get to those that invited it', error));
    advance(talk);
  };

  /** One that the friend's persona invited, and that is in another conversation. */
  const decline = async (talk: Talk, side: Side, by: Side): Promise<void> => {
    const convo = side.convo!;
    await listen(convo, [by]);
    const agent = acp().agentOf(convo);
    if (!agent || !talk.sides.includes(side)) return;
    await utter(convo, agent, NOT_NOW);
    write(talk, { from: agent.name, text: NOT_NOW });
    hear(talk, side, { from: agent.name, text: NOT_NOW, end: false, closing: false });
    drop(talk, side);
    tellGroup(talk, side, { text: NOT_NOW }, [side]);
    advance(talk);
  };

  // --- Giving a line to those that run here.

  /** Everybody else hears it. What those of the friend's hear is kept by their page, and counted here. */
  const hear = (talk: Talk, by: Side, line: Line): void => {
    by.spoke = ++talk.lines;
    by.unread = [];
    for (const side of othersOf(talk, by)) {
      side.unread.push(line);
      if (side.convo === undefined) continue;
      const agent = acp().agentOf(side.convo);
      side.heardAt = chat.add({ from: 'player', event: line.from, text: line.text, convo: side.convo, ...(agent ? { agent, taken_by: agent } : {}) });
    }
    if (talk.next?.friend) talk.next.unread = [];
  };

  /** It is its turn. False where that one is gone or paused, or has too much waiting. */
  const handTo = (talk: Talk, side: Side): boolean => {
    const { convo } = side;
    if (convo === undefined || side.unread.length === 0) return true;
    if (unavailable(side) !== null) return false;
    if (!talk.over && talk.sides.length === 2 && !side.waiting && (talk.held === side || (!talk.going && engagedMs(convo, talk) > 0))) {
      hold(talk, side);
      return true;
    }
    talk.going = true;
    if (side.waiting) {
      side.waiting('line');
      return true;
    }
    // In a turn it may be about to wait for this; what it has not taken by the end of that turn is asked then.
    if (acp().busy(convo) || ask(talk, side)) return true;
    if (side.heardAt !== undefined) chat.amend(side.heardAt, (m: ChatMessage) => ({ ...m, undelivered: true }));
    return false;
  };

  /** Gives the word to who is next, and to another where that one is gone. */
  const advance = (talk: Talk): void => {
    // Those that go on are all the friend's: their page has it from here on.
    if (!talk.sides.some((s) => s.convo !== undefined)) return finish(talk);
    while (!talk.over && talk.next && !handTo(talk, talk.next)) {
      const gone = talk.next;
      if (talk.sides.length <= 2) return finish(talk);
      drop(talk, gone);
      tellGroup(talk, gone, {}, [gone]);
      write(talk);
    }
    if (!talk.over && !talk.next) for (const side of talk.sides) side.waiting?.('silent');
  };

  /** Its turn ended without a word. */
  const pass = (talk: Talk, side: Side): void => {
    side.asked = false;
    side.took = false;
    talk.next = nextInsteadOf(talk, side);
    if (talk.grouped) tellGroup(talk, side);
    if (talk.next?.friend) talk.next.unread = [];
    advance(talk);
  };

  /** Says it once the others are silent, and passes it on. */
  const sayAloud = async (talk: Talk, side: Side, line: Line, plan: Plan, signal: AbortSignal | undefined): Promise<void> => {
    const convo = side.convo!;
    // It ends up turned to who is to answer.
    const to = plan.next;
    await listen(convo, [...othersOf(talk, side).filter((s) => s !== to), ...(to ? [to] : [])]);
    // Stopped before it was heard: it was not said, and it is still its turn.
    if (signal?.aborted) {
      Object.assign(talk, plan.before);
      return;
    }
    const agent = acp().agentOf(convo);
    if (talk.over || !agent || !acp().instanceOf(convo) || !talk.sides.includes(side)) return;
    options.spoke(convo, line.text);
    await utter(convo, agent, line.text);
    talk.saidAtMs = now();
    const { joins } = plan;
    if (joins) {
      talk.sides.push(joins);
      talk.grouped = true;
    }
    if (talk.next && !talk.sides.includes(talk.next)) talk.next = nextAfter(talk, side);
    hear(talk, side, line);
    if (plan.leaves) drop(talk, side);
    write(talk, line);
    if (joins) joinQueued(talk);
    if (line.end) talk.over = true;
    const ends = { ...(line.end ? { end: true as const } : {}), ...(line.closing ? { closing: true as const } : {}) };
    const friend = othersOf(talk, side).find((s) => s.friend)?.friend;
    let delivered = true;
    if (talk.grouped) {
      delivered = tellGroup(talk, side, { text: line.text, ...ends, ...(joins ? { joins: talk.sides.indexOf(joins) } : {}) }) || talk.sides.length > 2;
    } else if (friend) {
      delivered = friendTalk()?.tell(friend, { from: speakerOf(side), text: line.text, conversation: talk.id, ...ends }) === true;
      // Whether it is free, their page knows.
      talk.going = delivered;
    }
    if (line.end) for (const other of othersOf(talk, side)) handTo(talk, other);
    if (!delivered || line.end) {
      talk.over = false;
      finish(talk);
    } else if (joins?.convo !== undefined) void join(talk, joins, side);
    else advance(talk);
  };

  // --- Waiting for the answer.

  const answerOf = (talk: Talk, side: Side, why: Why): Answer => {
    const conversation = talk.id;
    // Of several, the one whose turn it is.
    const other = (talk.next && talk.next !== side ? talk.next : othersOf(talk, side)[0])?.name ?? '';
    const line = ready(talk, side) ? takeUnread(side) : null;
    if (line) {
      side.asked = false;
      side.took = true;
      delete side.kept;
      // It went to it by itself.
      unhold(talk);
      if (line.theirs && side.convo !== undefined) {
        turnBy.set(side.convo, 'friend');
        options.heardFriend?.(side.convo);
      }
      if (talk.over) talks.delete(talk.id);
      const said = { conversation, from: line.from, text: line.text };
      return talk.over
        ? { ...said, ended: true, next: `That was the last line of this conversation: ${SILENT_END}` }
        : { ...said, next: `Your turn: answer with conversation_say.${line.closing ? ` ${line.from} has nothing more to say: if something is open between you, go on with that, and otherwise say goodbye with end: true.` : ''}${together(talk, side)}${waitingFor(talk, side)}${ending()}` };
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
    if (ready(talk, side) || talk.over || talk.held) return Promise.resolve(answerOf(talk, side, 'line'));
    return new Promise((resolve) => {
      const settle = (why: Why | 'gone'): void => {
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

  /** The one that `name` means, to be brought into the conversation. Nobody walks or speaks before it is known to be possible. */
  const guestOf = (talk: Talk, convo: string, name: string): Side => {
    const found = listenerOf(convo, name);
    // Of one that waits it is known which instance it is.
    const queued = queue.filter((t) => t.held?.convo === convo).map((t) => otherOf(t, t.held!)).find((s) => sameOne(s, found));
    const guest: Listener = { name: found.name, ...(found.convo === undefined ? {} : { convo: found.convo }), ...(found.friend ? { friend: queued?.friend ?? found.friend } : {}) };
    if (talk.sides.some((s) => sameOne(s, guest))) throw new WorldError('invalid', `${guest.name} is in this conversation already`);
    if (talk.sides.length >= MAX_TOGETHER) throw new WorldError('limit', `${MAX_TOGETHER} are in this conversation, which is the most`);
    const why = unavailable(guest) ?? (guest.convo !== undefined && engagedMs(guest.convo, talk) > 0 ? 'it is in another conversation' : null);
    if (why !== null) throw new WorldError('unavailable', `${guest.name} cannot join you: ${why}`);
    if ([...talk.sides, guest].some((s) => s.friend) && friendTalk()?.groups() !== true) {
      throw new WorldError('unavailable', "the other player's page is older and knows conversations of two only; they have to reload it");
    }
    return sideFrom(guest);
  };

  const namedIn = (talk: Talk, side: Side, name: string): Side => {
    const all = othersOf(talk, side);
    const found = all.find((s) => same(s.name, name)) ?? all.find((s) => s.friend && same(s.friend.name, name));
    if (!found) throw new WorldError('not_found', `"${name}" is not in this conversation; there are ${listed(all.map((s) => s.name))}`);
    return found;
  };

  /** Throws where nobody would hear what `side` says, or too much was said already: the conversation is over then. */
  const checkHeard = (talk: Talk, side: Side): void => {
    for (const other of othersOf(talk, side)) {
      const why = unavailable(other);
      if (why === null) continue;
      if (talk.sides.length > 2) {
        drop(talk, other);
        continue;
      }
      finish(talk);
      throw new WorldError('unavailable', `${other.name} does not hear you: ${why}. The conversation is over`);
    }
    if (exhausted()) {
      finish(talk);
      throw new WorldError('limit', `you personas have said ${MAX_UNATTENDED} things to each other without a word from a player, which is the most. Stop here; you can go on once a player speaks to one of you`);
    }
  };

  const say = async (convo: string, id: string, text: string | undefined, { end = false, to, invite }: SayMore = {}, signal?: AbortSignal, untilMs = Date.now() + CALL_MS): Promise<Answer> => {
    const talk = talks.get(id);
    const side = talk && sideOf(talk, convo);
    if (!talk || !side) {
      const over = stored.get(id)?.convos.includes(convo) === true;
      throw new WorldError('not_found', over ? 'that conversation is over; conversation_start begins another' : `you are in no conversation "${id}"; conversation_start begins one`);
    }
    talked.add(convo);
    // What another said meanwhile comes first: an answer to it may be another than this.
    if (text === undefined || ready(talk, side) || talk.over) return waitFor(talk, side, untilMs, signal);
    if (talk.held) throw new WorldError('invalid', `${otherOf(talk, side).name} is in another conversation and comes back to you after it: ${SILENT_END}`);
    if (talk.next && talk.next !== side && now() - talk.saidAtMs < NO_ANSWER_MS) {
      throw new WorldError('invalid', `it is ${talk.next.name}'s turn: call conversation_say with only the conversation, to wait for the answer`);
    }
    checkHeard(talk, side);
    const joins = invite === undefined ? undefined : guestOf(talk, convo, invite);
    const next = joins ?? (to === undefined ? nextAfter(talk, side) : namedIn(talk, side, to));
    counted();
    const before = { next: talk.next, leaving: talk.leaving };
    const two = talk.sides.length === 2 && !joins;
    const over = end && two && (talk.leaving === otherOf(talk, side) || left() === 0);
    const leaves = end && !two;
    talk.next = next;
    talk.leaving = end && two ? side : null;
    // Given up meanwhile: the other may be in another one by now.
    if (now() - talk.saidAtMs >= NO_ANSWER_MS) talk.going = false;
    talk.saidAtMs = now();
    answered(talk);
    const agent = acp().agentOf(convo);
    const line: Line = { from: agent?.name ?? 'A persona', text, end: over, closing: end && two && !over, ...(turnBy.has(convo) ? { player: turnBy.get(convo)! } : {}) };
    talk.saying = talk.saying.then(() => sayAloud(talk, side, line, { next, leaves, before, ...(joins ? { joins } : {}) }, signal));
    const said = talk.saying;
    if (!over && !leaves) return waitFor(talk, side, untilMs, signal);
    await Promise.race([said, new Promise((done) => setTimeout(done, Math.max(0, untilMs - Date.now())))]);
    return { conversation: id, ended: true, next: `You said ${leaves ? 'your last line, and the others go on without you' : 'the last line'}: ${SILENT_END}` };
  };

  /** A line or a change of a conversation that has, or had, more than two in it: the friend's page says how it stands now. */
  const arrivedInGroup = ({ from, text, end, closing, next, joins }: Told, id: string, members: readonly TalkMember[]): void => {
    const known = talks.get(id);
    // One that is over here goes on only for who is invited to it again.
    if (!known && joins === undefined && stored.get(id)?.ended) return;
    if (text !== '' && exhausted()) return;
    const talk = known ?? begin(id, [], false);
    const before = talk.sides;
    const mine = ({ id: persona, instance }: TalkMember, invited: boolean): Side | undefined => {
      const all = here().filter((i) => i.id === persona);
      const one = all.find((i) => i.convo === instance) ?? all.find((i) => before.some((s) => s.convo === i.convo)) ?? all[0];
      // One of ours that left, which their page did not know yet, stays out.
      return one && (before.find((s) => s.convo === one.convo) ?? (!known || invited ? sideFrom({ name: one.name, convo: one.convo }) : undefined));
    };
    const theirs = ({ id: persona, instance, name }: TalkMember): Side => {
      const friend: Speaker = { id: persona, name, ...(instance === undefined ? {} : { instance }) };
      const side = before.find((s) => s.friend && sameSpeaker(s.friend, friend)) ?? sideFrom({ name: ofFriend(name), friend });
      side.friend = friend;
      return side;
    };
    const sides = members.map((m, i) => (m.yours ? mine(m, joins === i) : theirs(m)));
    const isFrom = (s: Side | undefined): boolean => s?.friend !== undefined && sameSpeaker(s.friend, from);
    const by = sides.find(isFrom) ?? before.find(isFrom) ?? sideFrom({ name: ofFriend(from.name), friend: from });
    talk.sides = sides.filter((s) => s !== undefined);
    talk.grouped = true;
    talk.going = true;
    unhold(talk);
    talk.next = next === undefined ? null : (sides[next] ?? null);
    talk.leaving = closing ? by : null;
    talk.saidAtMs = now();
    for (const side of before) if (!talk.sides.includes(side)) drop(talk, side);
    if (text !== '') {
      counted();
      const line: Line = { from: by.name, text, end: end === true, closing: closing === true, player: 'friend', theirs: true };
      answered(talk);
      for (const side of talk.sides) {
        if (side.convo !== undefined) void page.run('persona_face', { convo: side.convo, to: who(by) }).catch(() => undefined);
      }
      hear(talk, by, line);
      write(talk, line);
    } else write(talk);
    joinQueued(talk);
    if (!talk.sides.some((s) => s.convo !== undefined)) return finish(talk);
    if (end) {
      talk.over = true;
      for (const side of talk.sides) handTo(talk, side);
      talk.over = false;
      return finish(talk);
    }
    const guest = joins === undefined ? undefined : sides[joins];
    if (guest?.convo !== undefined && !before.includes(guest)) return void (engagedMs(guest.convo, talk) > 0 ? decline(talk, guest, by) : join(talk, guest, by));
    // Their page gave the word to one of ours that is gone.
    if (next !== undefined && !sides[next]) {
      talk.next = nextInsteadOf(talk, by);
      const one = talk.sides.find((s) => s.convo !== undefined)!;
      tellGroup(talk, one);
    }
    advance(talk);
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
        if (ready(talk, side)) queueMicrotask(() => ask(talk, side));
        // The other had nothing more to say, and it does not either.
        else if (!talk.over && talk.leaving !== null && talk.leaving !== side && talk.next === side) finish(talk);
        // It was asked, and its turn ended without an answer.
        else if ((side.asked || side.took) && !talk.over) pass(talk, side);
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
        const turn = talk.next && talk.next !== side ? 'with only the conversation, as your last line was said' : 'when you have dealt with this';
        return [`Your conversation "${talk.id}" with ${listed(othersOf(talk, side).map((s) => s.name))} is still open, and it waits for you: do not begin another, go on with conversation_say, ${turn}.`];
      }),

    /** A player stopped it: it is in no conversation any more. */
    stopped(convo: string): void {
      for (const talk of [...talks.values()]) {
        const side = sideOf(talk, convo);
        if (side && talk.sides.length > 2) leave(talk, side);
        else if (side) finish(talk);
      }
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
      const open = [...talks.values()].find((t) => !t.over && sideOf(t, convo) && t.sides.some((s) => sameOne(s, listener)));
      const talk = open ?? begin(stored.newId(), [{ name: me.name, convo }, listener], true);
      if (!open) write(talk);
      if (walk) {
        // They are heard from where they stand if the way there fails.
        await page.run('persona_visit', { convo, to: who(listener) }).catch((error: unknown) => console.warn('[vr-lobby] a persona did not get to the one it talks to', error));
      }
      // Called again after it was stopped: its line was said, and the answer is what is missing.
      if (text !== undefined && open?.next && open.next !== sideOf(open, convo)) return waitFor(talk, sideOf(talk, convo)!, untilMs, signal);
      if (text !== undefined && !signal?.aborted) return say(convo, talk.id, text, {}, signal, untilMs);
      return { conversation: talk.id, with: listener.name, next: 'Say the first line with conversation_say.' };
    },

    say,

    /** One of the friend's personas said it to one that runs here. */
    arrived(to: { id: string; instance?: string }, told: Told): void {
      const { from, text, conversation, end, closing, hold: holds, members } = told;
      if (members && conversation !== undefined) return arrivedInGroup(told, conversation, members);
      const mine = here().filter((i) => i.id === to.id);
      const listener = mine.find((i) => i.convo === to.instance) ?? mine[0];
      if (!listener || exhausted()) return;
      const name = ofFriend(from.name);
      const withIt = (t: Talk): boolean => {
        const side = sideOf(t, listener.convo);
        return side !== undefined && t.sides.length === 2 && otherOf(t, side).friend?.id === from.id;
      };
      const known = conversation === undefined ? undefined : talks.get(conversation);
      // One that was stopped here is over, whatever their page still sends of it.
      if (!known && conversation !== undefined && stored.get(conversation)?.ended) return;
      const talk =
        (known && withIt(known) ? known : undefined) ??
        (conversation === undefined ? [...talks.values()].find((t) => !t.over && withIt(t)) : undefined) ??
        begin(known || conversation === undefined ? stored.newId() : conversation, [{ name, friend: from }, { name: listener.name, convo: listener.convo }], conversation === undefined);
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
      talk.next = side;
      talk.leaving = closing === true ? other : null;
      talk.saidAtMs = now();
      const line: Line = { from: name, text, end: end === true, closing: closing === true, player: 'friend', theirs: true };
      void page.run('persona_face', { convo: listener.convo, to: { friend: from.name } }).catch(() => undefined);
      hear(talk, other, line);
      write(talk, line);
      if (end) talk.over = true;
      if (!handTo(talk, side) || end) {
        talk.over = false;
        finish(talk);
      }
    },
  };
}
export type PersonaTalk = ReturnType<typeof createPersonaTalk>;
