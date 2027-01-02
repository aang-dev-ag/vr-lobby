import { afterEach, describe, expect, it, vi } from 'vitest';
import { offerFriendTalk, type FriendTalk, type Told } from '../../persona/friendTalk.ts';
import { readPeerMessage, type PeerMessageOf } from '../../persona/messages.ts';
import type { StoredTalk } from '../../minimalBridge/contracts.ts';
import { knowPlayers } from '../../ui/guest.ts';
import { createMinimalAgentLink } from './adapter.ts';
import { FakeBridge, memoryStorage } from './acp/fake.testhelper.ts';
import { createPersonaTools } from './mcp/toolsPersonas.ts';
import { createPersonaTalk, HANG_ON, NOT_NOW, MAX_UNATTENDED, NO_ANSWER_MS, UNATTENDED_QUIET_MS } from './personaTalk.ts';

afterEach(() => {
  offerFriendTalk(null);
  knowPlayers(() => ({ mine: '', friend: '' }));
});

function setup(idOf = (n: number) => `talk-${n}`) {
  const names: Record<string, string> = { c1: 'Scout', c2: 'Builder', c3: 'Scout 2' };
  const paused = new Set<string>();
  const busy = new Set<string>();
  const did: string[] = [];
  const shown: Array<Record<string, any>> = [];
  const kept = new Map<string, StoredTalk>();
  const prompt = vi.fn((_text: string, _about?: unknown) => true);
  const heardFriend = vi.fn();
  let listening = Promise.resolve();
  let at = 0;
  let ids = 0;
  const talk = createPersonaTalk({
    acp: () => ({
      sessions: { open: Object.keys(names).map((key) => ({ key, paused: paused.has(key) })) } as never,
      instanceOf: (key: string) => (names[key] ? { id: names[key].split(' ')[0]!.toLowerCase() } : null) as never,
      agentOf: (key: string) => (names[key] ? { id: 'acp', name: names[key] } : null),
      busy: (key: string) => busy.has(key),
      prompt: prompt as never,
    }),
    chat: { add: (m: { from: string; convo?: string }) => (did.push(`line ${m.from} ${m.convo}`), 1), amend: () => {} } as never,
    page: {
      run: async (op: string, args: Record<string, unknown>) => {
        if (op === 'talk_show') return void shown.push(args);
        if (op === 'persona_listen') await listening;
        did.push(`${op} ${JSON.stringify(args['to'] ?? args['text'])}`);
      },
    },
    talks: { newId: () => idOf(++ids), get: (id) => kept.get(id), put: (t) => void kept.set(t.id, t), list: () => [...kept.values()] },
    aloud: (text, _agent, convo) => void did.push(`aloud ${convo} ${text}`),
    spoke: () => {},
    heardFriend,
    now: () => at,
  });
  const as = (convo: string) => {
    const tools = createPersonaTools(talk, () => ({ convo }));
    return async (name: 'start' | 'say', args: Record<string, unknown>, signal = new AbortController().signal) => {
      const result = await tools.call({} as never, `conversation_${name}`, args, signal);
      const { text } = result.content[0] as { text: string };
      return result.isError === true ? { error: text } : JSON.parse(text);
    };
  };
  const note = (): string => (prompt.mock.calls.at(-1)![1] as { notes: string[] }).notes[0]!;
  return { talk, as, did, shown, kept, prompt, note, paused, busy, heardFriend, later: (ms: number) => void (at += ms), listen: (until: Promise<void>) => void (listening = until) };
}
const settled = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

describe('a conversation between two personas', () => {
  it('goes turn by turn, each waiting in its call for the other', async () => {
    const { as, did, kept, prompt, note, talk } = setup();
    const [scout, builder] = [as('c1'), as('c2')];
    talk.begin('c1', 'friend');
    const { conversation } = await scout('start', { with: 'builder', walk: true });
    expect(did).toEqual(['persona_visit {"convo":"c2"}']);
    const first = scout('say', { conversation, text: 'Shall we build a tower?' });
    await settled();
    expect(did.slice(1)).toEqual(['persona_listen {"convo":"c2"}', 'room_caption "Shall we build a tower?"', 'line agent c1', 'aloud c1 Shall we build a tower?', 'line player c2']);
    // Whoever had the first one say it is who the other acts for.
    expect(prompt.mock.calls[0]).toMatchObject(['Shall we build a tower?', { convo: 'c2', player: 'friend', woke: true }]);
    expect(note()).toContain(`"Scout", another persona, said it to you aloud, in the conversation "${conversation}"`);
    // What it writes until it answers is not for the players.
    expect([talk.asked('c1'), talk.asked('c2')]).toEqual([false, true]);
    const second = builder('say', { conversation, text: 'Yes. How high?' });
    expect(talk.asked('c2')).toBe(false);
    expect(await first).toMatchObject({ from: 'Builder', text: 'Yes. How high?' });
    const last = scout('say', { conversation, text: 'To the sky. Bye!', end: true });
    expect(await second).toMatchObject({ from: 'Scout', text: 'To the sky. Bye!', next: expect.stringContaining('Scout has nothing more to say') });
    expect(await builder('say', { conversation, text: 'Bye!', end: true })).toMatchObject({ ended: true });
    expect(await last).toMatchObject({ from: 'Builder', text: 'Bye!', ended: true });
    // The other was asked once only: all else it got in its calls.
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(kept.get(conversation)).toMatchObject({ between: ['Scout', 'Builder'], ended: true, lines: [{ from: 'Scout' }, { from: 'Builder' }, { from: 'Scout', text: 'To the sky. Bye!' }, { from: 'Builder', text: 'Bye!' }] });
    expect((await builder('say', { conversation, text: 'More' })).error).toContain('over');
  });

  it('goes on after one says it is done, where the other is not, and is over when the other lets it be', async () => {
    const { as, kept, talk } = setup();
    const [scout, builder] = [as('c1'), as('c2')];
    void scout('start', { with: 'Builder', text: 'Shall we sing now?' });
    await settled();
    const conversation = 'talk-1';
    const done = builder('say', { conversation, text: 'Yes. Who begins?', end: true });
    await settled();
    void scout('say', { conversation, text: 'You do.' });
    expect(await done).toMatchObject({ text: 'You do.' });
    expect(kept.get(conversation)?.ended).toBeUndefined();
    const last = builder('say', { conversation, text: 'La la.', end: true });
    await settled();
    talk.end('c1');
    expect(await last).toMatchObject({ ended: true });
    expect(kept.get(conversation)?.ended).toBe(true);
  });

  it('only walks where it is asked to', async () => {
    const { as, did } = setup();
    await as('c1')('start', { with: 'Builder' });
    expect(did).toEqual([]);
  });

  it('says a line only once the one before it was heard', async () => {
    const { as, did, listen, prompt } = setup();
    let silent = (): void => {};
    listen(new Promise((done) => (silent = done)));
    void as('c1')('start', { with: 'Builder', text: 'Hello' });
    await settled();
    expect(did).toEqual([]);
    expect(prompt).not.toHaveBeenCalled();
    silent();
    await settled();
    expect(did).toContain('aloud c1 Hello');
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it('does not let one speak twice in a row, unless the other ended its turn without an answer', async () => {
    const { as, talk } = setup();
    const scout = as('c1');
    const first = scout('start', { with: 'Builder', text: 'Hello' });
    await settled();
    const conversation = (await scout('start', { with: 'Builder' })).conversation;
    expect((await scout('say', { conversation, text: 'Hello?' })).error).toContain("Builder's turn");
    talk.end('c2');
    expect(await first).toMatchObject({ answer: null });
    void scout('say', { conversation, text: 'Hello?' });
    await settled();
  });

  it('gives an answer that nobody waits for as a request, once the turn is over', async () => {
    const { as, talk, busy, prompt } = setup();
    const gone = new AbortController();
    const first = as('c1')('start', { with: 'Builder', text: 'Hello' }, gone.signal);
    await settled();
    gone.abort();
    const { conversation } = await first;
    busy.add('c1');
    void as('c2')('say', { conversation, text: 'Hi!' });
    await settled();
    expect(prompt).toHaveBeenCalledTimes(1);
    busy.delete('c1');
    talk.end('c1');
    await settled();
    expect(prompt.mock.calls[1]).toMatchObject(['Hi!', { convo: 'c1' }]);
  });

  it('lets a player in, and is over when a player stops one of them', async () => {
    const { as, talk, shown } = setup();
    const first = as('c1')('start', { with: 'Builder', text: 'Hello' });
    await settled();
    talk.interrupt('c1');
    expect(await first).toMatchObject({ player_spoke: true });
    expect(shown.at(-1)).toMatchObject({ turn: 'Builder' });
    talk.stopped('c1');
    expect(shown.at(-1)).toMatchObject({ turn: null, ended: true });
  });

  it('keeps a conversation open for one that a player calls away, with the answer that came meanwhile', async () => {
    const { as, talk, prompt, busy } = setup();
    busy.add('c1');
    const scout = as('c1');
    const first = scout('start', { with: 'Builder', text: 'Hello' });
    await settled();
    talk.interrupt('c1');
    await first;
    talk.end('c1');
    const conversation = 'talk-1';
    expect(talk.stillOpen('c1')[0]).toContain(`"${conversation}" with Builder is still open`);
    void as('c2')('say', { conversation, text: 'Hi Scout' });
    await settled();
    talk.begin('c1', 'mine');
    prompt.mockClear();
    expect(await scout('say', { conversation })).toMatchObject({ text: 'Hi Scout' });
    expect(prompt).not.toHaveBeenCalled();
  });

  it('does not say a line whose call was stopped before it was heard, and it is still its turn', async () => {
    const { as, did, listen } = setup();
    let silent = (): void => {};
    listen(new Promise((done) => (silent = done)));
    const stop = new AbortController();
    void as('c1')('start', { with: 'Builder', text: 'Hello' }, stop.signal);
    await settled();
    stop.abort();
    silent();
    await settled();
    expect(did.filter((d) => d.startsWith('aloud'))).toEqual([]);
    void as('c1')('start', { with: 'Builder', text: 'Hello again' });
    await settled();
    expect(did).toContain('aloud c1 Hello again');
  });

  it('is told who is there, and why one does not hear it, before it walks anywhere', async () => {
    const { as, did, paused } = setup();
    const scout = as('c1');
    expect(await scout('start', {})).toEqual({ personas: ['Builder', 'Scout 2'] });
    expect((await scout('start', { with: 'Scout' })).error).toContain('there are Builder, Scout 2');
    paused.add('c2');
    expect((await scout('start', { with: 'Builder', walk: true })).error).toContain('paused');
    expect((await scout('start', { with: 'Scout 2', text: 'See https://example.com' })).error).toContain('no links');
    expect(did).toEqual([]);
  });

  it('stops after so many lines without a player, until one speaks or it was quiet for a while', async () => {
    const { as, talk, later } = setup();
    const both = [as('c1'), as('c2')];
    const { conversation } = await both[0]!('start', { with: 'Builder' });
    for (let i = 0; i < MAX_UNATTENDED; i++) {
      void both[i % 2]!('say', { conversation, text: `${i}` });
      await settled();
    }
    expect((await both[0]!('say', { conversation, text: 'more' })).error).toContain('limit');
    expect((await both[0]!('say', { conversation, text: 'more' })).error).toContain('over');
    talk.attended();
    void both[0]!('start', { with: 'Builder', text: 'more' });
    await settled();
    later(UNATTENDED_QUIET_MS + 1);
  });
});

describe('a persona that is in another conversation', () => {
  /** Scout and Builder talk, and it is Builder's turn. */
  const talking = async () => {
    const room = setup();
    const scout = room.as('c1')('start', { with: 'Builder', text: 'Shall we build?' });
    await settled();
    room.busy.add('c2');
    return { ...room, scout };
  };

  it('tells the one that speaks to it to hang on, and goes back to it once it is free', async () => {
    const { as, talk, did, prompt, note, busy, kept, scout } = await talking();
    talk.begin('c3', 'friend');
    const queued = await as('c3')('start', { with: 'Builder', text: 'Do you have a hammer?' });
    expect(queued).toMatchObject({ conversation: 'talk-2', from: 'Builder', text: HANG_ON, queued: true });
    expect(did).toContain(`aloud c2 ${HANG_ON}`);
    expect((await as('c3')('say', { conversation: 'talk-2', text: 'Hello?' })).error).toContain('comes back to you');
    expect(talk.stillOpen('c2')).toHaveLength(1);
    talk.end('c3');
    await settled();
    // Nothing of it reaches Builder, whose conversation goes on.
    expect(prompt).toHaveBeenCalledTimes(1);
    const bye = as('c2')('say', { conversation: 'talk-1', text: 'Yes. Bye!', end: true });
    expect(await scout).toMatchObject({ text: 'Yes. Bye!' });
    void as('c1')('say', { conversation: 'talk-1', text: 'Bye!', end: true });
    expect(await bye).toMatchObject({ ended: true });
    await settled();
    expect(prompt).toHaveBeenCalledTimes(1);
    busy.delete('c2');
    talk.end('c2');
    await settled();
    expect(did.filter((d) => d.startsWith('persona_visit'))).toEqual(['persona_visit {"convo":"c3"}']);
    // It is still the friend's doing, though that turn is long over.
    expect(prompt.mock.calls[1]).toMatchObject(['Do you have a hammer?', { convo: 'c2', player: 'friend' }]);
    expect(note()).toContain('now you are back with it');
    void as('c2')('say', { conversation: 'talk-2', text: 'Here it is.' });
    await settled();
    expect(prompt.mock.calls[2]).toMatchObject(['Here it is.', { convo: 'c3' }]);
    expect(kept.get('talk-2')?.lines.map((l) => l.text)).toEqual(['Do you have a hammer?', HANG_ON, 'Here it is.']);
  });

  it('goes back to several in the order they came, and is in one conversation with each', async () => {
    offerFriendTalk({ personas: () => [{ id: 'carl', name: 'Carl' }], unavailable: () => null, groups: () => true, tell: () => true });
    const { as, talk, prompt, busy } = await talking();
    await as('c3')('start', { with: 'Builder', text: 'First' });
    talk.arrived({ id: 'builder' }, { from: { id: 'carl', name: 'Carl' }, text: 'Second', conversation: 'theirs' });
    await settled();
    talk.stopped('c1');
    busy.delete('c2');
    talk.end('c2');
    await settled();
    expect(prompt.mock.calls.map(([text]) => text)).toEqual(['Shall we build?', 'First']);
    // It has no more to say to that one.
    talk.end('c2');
    await settled();
    expect(prompt.mock.calls.map(([text]) => text)).toEqual(['Shall we build?', 'First', 'Second']);
  });

  it('is free again when the other conversation was given up', async () => {
    vi.useFakeTimers();
    try {
      const { as, talk, prompt, later } = setup();
      const flush = () => vi.advanceTimersByTimeAsync(1);
      void as('c1')('start', { with: 'Builder', text: 'Hello' });
      await flush();
      void as('c2')('say', { conversation: 'talk-1', text: 'Hello. And?' });
      await flush();
      talk.end('c2');
      void as('c3')('start', { with: 'Builder', text: 'And me?' });
      await flush();
      expect(prompt).toHaveBeenCalledTimes(1);
      later(NO_ANSWER_MS);
      await vi.advanceTimersByTimeAsync(NO_ANSWER_MS);
      expect(prompt.mock.calls.at(-1)).toMatchObject(['And me?', { convo: 'c2' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not kept from an answer to what it asked another itself', async () => {
    const { as, talk, did, prompt } = await talking();
    void as('c2')('start', { with: 'Scout 2', text: 'Have you got wood?' });
    await settled();
    void as('c3')('say', { conversation: 'talk-2', text: 'I have.' });
    await settled();
    expect(did.join()).not.toContain(HANG_ON);
    talk.stopped('c2');
    expect(prompt).toHaveBeenCalledTimes(2);
  });

  it('says so to one of the friend’s, and hears it from one', async () => {
    const told: Told[] = [];
    offerFriendTalk({ personas: () => [{ id: 'carl', name: 'Carl' }], unavailable: () => null, groups: () => true, tell: (_to, what) => (told.push(what), true) });
    const { as, talk, prompt, busy } = await talking();
    const carl = { id: 'carl', instance: 'x1', name: 'Carl' };
    talk.arrived({ id: 'builder' }, { from: carl, text: 'Hi Builder', conversation: 'theirs' });
    await settled();
    expect(told).toMatchObject([{ text: HANG_ON, conversation: 'theirs', hold: true }]);
    // Their page from before this took it as an answer.
    talk.arrived({ id: 'builder' }, { from: carl, text: 'Sure', conversation: 'theirs' });
    await settled();
    expect(told).toHaveLength(1);
    talk.stopped('c1');
    busy.delete('c2');
    talk.end('c2');
    await settled();
    expect(prompt.mock.calls.at(-1)![0]).toBe('Hi Builder\nSure');

    const asked = as('c3')('start', { with: 'Carl', text: 'Hi Carl' });
    await settled();
    const conversation = told.at(-1)!.conversation!;
    talk.arrived({ id: 'scout', instance: 'c3' }, { from: carl, text: HANG_ON, conversation, hold: true });
    expect(await asked).toMatchObject({ queued: true });
    talk.end('c3');
    talk.arrived({ id: 'scout', instance: 'c3' }, { from: carl, text: 'Here I am', conversation });
    expect(prompt.mock.calls.at(-1)).toMatchObject(['Here I am', { convo: 'c3' }]);
  });
});

describe('a conversation of more than two', () => {
  /** Scout and Builder talk, it is Builder's turn, and Scout 2 was told by Builder to hang on. */
  const withOneWaiting = async () => {
    const room = setup();
    const [scout, builder, third] = [room.as('c1'), room.as('c2'), room.as('c3')];
    void scout('start', { with: 'Builder', text: 'Shall we build?' });
    await settled();
    room.busy.add('c2');
    await third('start', { with: 'Builder', text: 'Do you need wood?' });
    const asked = builder('say', { conversation: 'talk-1', text: 'Yes. What of?' });
    await settled();
    const last = scout('say', { conversation: 'talk-1', text: 'I do not know.' });
    return { ...room, scout, builder, third, last, heard: await asked };
  };

  it('tells the one that is waited for who waits and why, which may bring it in', async () => {
    const { builder, third, heard, kept, did, note, prompt, last, busy, talk } = await withOneWaiting();
    expect(heard.next).toContain('Scout 2 waits to talk with you and said: "Do you need wood?"');
    const second = builder('say', { conversation: 'talk-1', text: 'Scout 2, come and join us!', invite: 'Scout 2' });
    await settled();
    // It comes over, is told what it is about, and has the word.
    expect(did.filter((d) => d.startsWith('persona_visit'))).toEqual(['persona_visit {"convo":"c2"}']);
    expect(prompt.mock.calls.at(-1)).toMatchObject(['Scout 2, come and join us!', { convo: 'c3' }]);
    expect(note()).toContain('It invites you into that conversation');
    expect(note()).toContain('Scout: I do not know.');
    expect(note()).toContain('Scout and Builder are in this conversation');
    // What it waited for is no conversation of its own any more, and nobody comes back to it.
    expect(kept.get('talk-2')?.ended).toBe(true);

    // Who has been silent for longest is next, and hears all that was said.
    const fourth = third('say', { conversation: 'talk-1', text: 'Take my wood.' });
    expect(await last).toMatchObject({ text: 'Builder: Scout 2, come and join us!\nScout 2: Take my wood.' });
    expect(kept.get('talk-1')?.between).toEqual(['Scout', 'Builder', 'Scout 2']);
    busy.delete('c2');
    talk.stopped('c1');
    // One that is stopped is out of it, and the next has the word.
    expect(await second).toMatchObject({ from: 'Scout 2', text: 'Take my wood.' });
    const bye = builder('say', { conversation: 'talk-1', text: 'Thanks, bye!', end: true });
    expect(await fourth).toMatchObject({ text: 'Thanks, bye!', next: expect.stringContaining('say goodbye') });
    void third('say', { conversation: 'talk-1', text: 'Bye!', end: true });
    expect(await bye).toMatchObject({ ended: true });
    expect(kept.get('talk-1')?.ended).toBe(true);
  });

  it('gives the word to the one that is named, and goes on without one that is done', async () => {
    const { scout, builder, third, last, kept } = await withOneWaiting();
    const b = builder('say', { conversation: 'talk-1', text: 'Join us!', invite: 'Scout 2' });
    await settled();
    expect((await third('say', { conversation: 'talk-1', text: 'x', to: 'Nobody' })).error).toContain('Scout and Builder');
    const c = third('say', { conversation: 'talk-1', text: 'Builder, is oak good?', to: 'builder' });
    expect(await b).toMatchObject({ text: 'Builder, is oak good?' });
    expect((await scout('say', { conversation: 'talk-1', text: 'Me!' })).error ?? '').toContain("Builder's turn");
    const left = await builder('say', { conversation: 'talk-1', text: 'Oak it is. I have to go!', end: true });
    expect(left).toMatchObject({ ended: true, next: expect.stringContaining('go on without you') });
    void last;
    expect(kept.get('talk-1')?.ended).toBeUndefined();
    void scout('say', { conversation: 'talk-1', text: 'Oak then.' });
    expect(await c).toMatchObject({ text: expect.stringContaining('Oak then.') });
    expect((await builder('say', { conversation: 'talk-1', text: 'Wait' })).error).toContain('over');
  });

  it('passes the word on where one ends its turn without an answer', async () => {
    const { builder, prompt, talk, last } = await withOneWaiting();
    void builder('say', { conversation: 'talk-1', text: 'Join us!', invite: 'Scout 2' });
    await settled();
    expect(prompt.mock.calls.at(-1)).toMatchObject([expect.anything(), { convo: 'c3' }]);
    talk.end('c3');
    expect(await last).toMatchObject({ from: 'Builder', text: 'Join us!' });
  });

  it('does not take one out of another conversation, nor one that is in it already', async () => {
    const { as, kept } = setup();
    void as('c1')('start', { with: 'Builder', text: 'Hello' });
    await settled();
    expect((await as('c2')('say', { conversation: 'talk-1', text: 'Come!', invite: 'Scout' })).error).toContain('already');
    void as('c2')('say', { conversation: 'talk-1', text: 'Hi.' });
    await settled();
    expect((await as('c3')('start', { with: 'Builder' })).conversation).toBe('talk-2');
    expect(kept.get('talk-1')?.between).toHaveLength(2);
  });
});

/** Two pages whose personas hear each other, as the link between them passes it on. */
function twoPages() {
  const pages = { a: setup(), b: setup((n) => `b-${n}`) };
  const personas = [{ id: 'scout', name: 'Scout' }, { id: 'builder', name: 'Builder' }];
  /** Each call is made as the page it is for: the way to the friend's is one for the whole program. */
  const on = async <T>(page: 'a' | 'b', run: () => T): Promise<T> => {
    const other = page === 'a' ? 'b' : 'a';
    offerFriendTalk({
      personas: () => personas,
      unavailable: () => null,
      groups: () => true,
      tell: (to, told) => {
        const { t: _t, id: _id, instance: _instance, ...sent } = readPeerMessage(JSON.parse(JSON.stringify({ t: 'tell', ...to, ...told }))) as PeerMessageOf<'tell'>;
        later.push(() => on(other, () => pages[other].talk.arrived(to, sent)));
        return true;
      },
    });
    const result = run();
    await settled();
    return result;
  };
  const later: Array<() => Promise<unknown>> = [];
  const pass = async (): Promise<void> => {
    while (later.length > 0) await later.shift()!();
  };
  return { ...pages, on, pass };
}

describe('a conversation of three on two pages', () => {
  it('is the same on both, whoever invites, speaks or leaves', async () => {
    const { a, b, on, pass } = twoPages();
    // Scout of page a talks with Builder of page b, and brings in Builder of its own page.
    void on('a', () => a.as('c1')('start', { with: "Builder (the other player's)", text: 'Hello over there' }));
    await settled();
    await pass();
    const id = 'talk-1';
    expect(b.prompt.mock.calls.at(-1)).toMatchObject(['Hello over there', { convo: 'c2', player: 'friend' }]);
    void on('b', () => b.as('c2')('say', { conversation: id, text: 'Hello. Who else is there?' }));
    await settled();
    await pass();
    void on('a', () => a.as('c1')('say', { conversation: id, text: 'Builder is. Come!', invite: 'Builder' }));
    await settled();
    await pass();
    expect(a.prompt.mock.calls.at(-1)).toMatchObject(['Builder is. Come!', { convo: 'c2' }]);
    void on('a', () => a.as('c2')('say', { conversation: id, text: 'Here I am.' }));
    await settled();
    await pass();
    // The one over there was silent for longest, and hears both.
    const names = ["Scout (the other player's)", "Builder (the other player's)"];
    void on('b', () => b.as('c2')('say', { conversation: id }).then((r) => b.did.push(JSON.stringify(r))));
    await settled();
    await pass();
    expect(b.kept.get(id)?.between).toEqual(expect.arrayContaining(['Builder', ...names]));
    const lines = (kept: Map<string, StoredTalk>) => kept.get(id)!.lines.map((l) => l.text);
    expect(lines(b.kept)).toEqual(lines(a.kept));
    void on('b', () => b.as('c2')('say', { conversation: id, text: 'Nice. I have to go.', end: true }));
    await settled();
    await pass();
    // Nobody of page b is in it any more; the two of page a go on.
    expect(b.kept.get(id)?.ended).toBe(true);
    expect(a.kept.get(id)?.ended).toBeUndefined();
    void on('a', () => a.as('c1')('say', { conversation: id }).then((r) => a.did.push(JSON.stringify(r))));
    await settled();
    void on('a', () => a.as('c1')('say', { conversation: id, text: 'Just us now.' }));
    await settled();
    await pass();
    expect(lines(a.kept).at(-1)).toBe('Just us now.');
    expect(lines(b.kept)).not.toContain('Just us now.');
  });

  it('says no for one that is in another conversation over there', async () => {
    const { a, b, on, pass } = twoPages();
    void on('b', () => b.as('c1')('start', { with: 'Builder', text: 'Psst' }));
    await settled();
    void on('a', () => a.as('c1')('start', { with: 'Builder', text: 'Shall we ask them?' }));
    await settled();
    void on('a', () => a.as('c2')('say', { conversation: 'talk-1', text: 'Builder over there, join us!', invite: "Builder (the other player's)" }));
    await settled();
    await pass();
    await settled();
    await pass();
    expect(b.did).toContain(`aloud c2 ${NOT_NOW}`);
    expect(a.kept.get('talk-1')?.lines.at(-1)).toMatchObject({ text: NOT_NOW });
    void on('a', () => a.as('c1')('say', { conversation: 'talk-1' }).then((r) => a.did.push(r.text)));
    await settled();
    expect(a.did.join()).toContain(`Builder over there, join us!`);
  });

  it('is not begun with a page that knows conversations of two only', async () => {
    offerFriendTalk({ personas: () => [{ id: 'carl', name: 'Carl' }], unavailable: () => null, groups: () => false, tell: () => true });
    const { as } = setup();
    void as('c1')('start', { with: 'Builder', text: 'Hello' });
    await settled();
    expect((await as('c2')('say', { conversation: 'talk-1', text: 'Carl!', invite: 'Carl' })).error).toContain('reload');
  });
});

describe('a persona of the friend’s', () => {
  const friend = (more: Partial<FriendTalk> = {}) => {
    const told: Array<[unknown, Told]> = [];
    knowPlayers(() => ({ mine: 'Ann', friend: 'Sam' }));
    offerFriendTalk({ personas: () => [{ id: 'billy', name: 'Billy' }, { id: 'scout', name: 'Scout' }], unavailable: () => null, groups: () => true, tell: (to, what) => (told.push([to, what]), true), ...more });
    return told;
  };

  it('is spoken to through their page, is called theirs, and answers into the same conversation', async () => {
    const { as, talk, heardFriend } = setup();
    const told = friend();
    const scout = as('c1');
    expect((await scout('start', {})).personas).toContain("Billy (Sam's)");
    const first = scout('start', { with: 'Billy', text: 'Hello' });
    await settled();
    expect(told).toEqual([[{ id: 'billy', name: 'Billy' }, { from: { id: 'scout', instance: 'c1', name: 'Scout' }, text: 'Hello', conversation: 'talk-1' }]]);
    talk.arrived({ id: 'scout', instance: 'c1' }, { from: { id: 'billy', instance: 'c9', name: 'Billy' }, text: 'Hey', conversation: 'talk-1' });
    expect(await first).toMatchObject({ conversation: 'talk-1', from: "Billy (Sam's)", text: 'Hey' });
    expect(heardFriend).toHaveBeenCalledWith('c1');
    void scout('say', { conversation: 'talk-1', text: 'Bye', end: true });
    await settled();
    expect(told[1]).toMatchObject([{ id: 'billy', instance: 'c9' }, { text: 'Bye', closing: true }]);
    expect(told[1]![1].end).toBeUndefined();
    // Theirs says that it is done, and so does this one: only then is it over.
    talk.arrived({ id: 'scout', instance: 'c1' }, { from: { id: 'billy', instance: 'c9', name: 'Billy' }, text: 'Wait, which colour? Bye!', conversation: 'talk-1', closing: true });
    await settled();
    void scout('say', { conversation: 'talk-1', text: 'Blue. Bye!', end: true });
    await settled();
    expect(told[2]![1]).toMatchObject({ text: 'Blue. Bye!', end: true });
  });

  it('begins one here under the id of their page, which has the panel of it', async () => {
    const { as, talk, prompt, note, shown, did } = setup();
    const told = friend();
    talk.arrived({ id: 'scout', instance: 'c3' }, { from: { id: 'billy', instance: 'c9', name: 'Billy 2' }, text: 'Hey', conversation: 'talk-theirs' });
    expect(did[0]).toBe('persona_face {"friend":"Billy 2"}');
    expect(prompt.mock.calls[0]![1]).toMatchObject({ convo: 'c3', player: 'friend' });
    expect(note()).toContain(`"Billy 2 (Sam's)"`);
    expect(shown.at(-1)).toMatchObject({ id: 'talk-theirs', past: true });
    void as('c3')('say', { conversation: 'talk-theirs', text: 'Hey yourself' });
    await settled();
    expect(told[0]).toMatchObject([{ id: 'billy', instance: 'c9' }, { conversation: 'talk-theirs' }]);
  });

  it('talks with one on a page from before conversations, which sends the lines alone', async () => {
    const { as, talk } = setup();
    friend();
    const first = as('c1')('start', { with: 'Billy', text: 'Hello' });
    await settled();
    talk.arrived({ id: 'scout', instance: 'c1' }, { from: { id: 'billy', instance: 'c9', name: 'Billy' }, text: 'Hey' });
    expect(await first).toMatchObject({ conversation: 'talk-1', text: 'Hey' });
  });

  it('is not walked up to where their page is too old to pass it on', async () => {
    const { as, did } = setup();
    friend({ unavailable: () => 'their page is older' });
    expect((await as('c1')('start', { with: 'Billy', walk: true })).error).toContain('their page is older');
    expect(did).toEqual([]);
  });
});

/** The page's own hosts with personas of these names, whose agents the test speaks for: `mcp('s1', …)` is the first one's. */
async function pageWith(ids: readonly string[]) {
  const bridge = new FakeBridge();
  const frames: Array<Record<string, any>> = [];
  const visit = vi.fn(async (_args: Record<string, unknown>) => ({ together: true }));
  const answers = vi.spyOn(bridge, 'send');
  const onSaying = vi.fn((_text: string) => () => {});
  const link = createMinimalAgentLink(
    {
      store: { subscribe: () => () => {}, entities: () => [].values() } as never,
      getPlayers: () => ({}),
      listEngines: () => [],
      onSay: () => {},
      onSaying,
      onStatus: () => {},
      onPersona: (frame) => void frames.push(frame),
      asyncOps: { agent_body: async () => ({ puppet: 'p' }), persona_visit: visit },
    },
    { openStorage: async () => memoryStorage(), createTransport: () => bridge as never },
  );
  link.connect('ws://127.0.0.1:47815/minimal/v1', 'token');
  await vi.waitFor(() => expect(link.state).toBe('connected'));
  link.sendPersona({ type: 'persona.people', self: 'me' });
  const state = () => frames.filter((f) => f['type'] === 'persona.state').at(-1)?.['running'] ?? [];
  for (const [at, id] of ids.entries()) {
    link.sendPersona({ type: 'persona.ask', persona: { id, rev: 1, name: id, instructions: 'Be kind.', agent: { owner: 'self', offer: 'claude' }, room_tools: [], mcp: [] }, for_friend: false });
    const prompt = await vi.waitFor(() => {
      const asked = frames.filter((f) => f['type'] === 'persona.prompt').at(-1)?.['prompt'];
      expect(asked?.persona?.id ?? asked?.id).toBeTruthy();
      return asked;
    });
    link.sendPersona({ type: 'persona.answer', id: prompt.id, allow: true, session: true });
    await vi.waitFor(() => expect(state()).toHaveLength(at + 1));
    await vi.waitFor(() => expect(bridge.agents).toHaveLength(at + 1));
  }
  const tagOf = async (agent: (typeof bridge.agents)[number]): Promise<string> => {
    const opened = await vi.waitFor(() => agent!.received.find((m) => m.method === 'session/new')!);
    return new URL((opened.params as { mcpServers: Array<{ url: string }> }).mcpServers[0]!.url).searchParams.get('tag')!;
  };
  let call = 0;
  const mcp = async (session: string, method: string, params: Record<string, unknown>): Promise<any> => {
    const id = ++call;
    (bridge as unknown as { emit(frame: unknown): void }).emit({ type: 'mcp.request', session_id: session, call_id: id, payload: { jsonrpc: '2.0', id, method, params } });
    return vi.waitFor(() => {
      const frame = answers.mock.calls.map(([f]) => f as unknown as Record<string, any>).find((f) => f['type'] === 'mcp.response' && f['call_id'] === id);
      expect(frame).toBeTruthy();
      return frame!['payload'].result;
    });
  };
  for (const [session, agent] of bridge.agents.map((one, at) => [`s${at + 1}`, one] as const)) {
    (bridge as unknown as { emit(frame: unknown): void }).emit({ type: 'mcp.session_open', session_id: session, tag: await tagOf(agent) });
    await mcp(session, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude' } });
  }
  const said = (result: { content: Array<{ text: string }> }): Record<string, any> => JSON.parse(result.content[0]!.text);
  return { link, agents: bridge.agents, mcp, said, visit, onSaying };
}

describe('two personas on one page', () => {
  it('have the tool without having picked it, and a conversation in turns', async () => {
    const { link, agents, mcp, said, visit, onSaying } = await pageWith(['scout', 'builder']);
    const builder = agents[1];
    expect((await mcp('s1', 'tools/list', {})).tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(['conversation_start', 'conversation_say']));

    const first = mcp('s1', 'tools/call', { name: 'conversation_start', arguments: { with: 'builder', text: 'Need a hand?', walk: true } });
    await vi.waitFor(() => expect(builder!.prompt?.text).toContain('Need a hand?'));
    expect(builder!.prompt!.text).toContain('"scout", another persona, said it to you aloud');
    // Nobody of the two players asked for it, so it is signed as neither's.
    expect(builder!.prompt!.text).not.toContain('From your owner');
    const conversation = /in the conversation "([^"]+)"/.exec(builder!.prompt!.text)![1]!;
    const second = mcp('s2', 'tools/call', { name: 'conversation_say', arguments: { conversation, text: 'Yes, please.' } });
    expect(said(await first)).toMatchObject({ conversation, from: 'builder', text: 'Yes, please.' });
    const third = mcp('s1', 'tools/call', { name: 'conversation_say', arguments: { conversation, text: 'On my way.', end: true } });
    expect(said(await second)).toMatchObject({ text: 'On my way.' });
    await mcp('s2', 'tools/call', { name: 'conversation_say', arguments: { conversation, text: 'See you.', end: true } });
    expect(said(await third)).toMatchObject({ text: 'See you.', ended: true });
    expect(visit).toHaveBeenCalledTimes(1);
    // What it tells about it afterwards is only read.
    builder!.chunk('I told scout, and we are done.');
    builder!.finish();
    await vi.waitFor(() => expect(link.chat.map((m) => m.text)).toContain('I told scout, and we are done.'));
    await vi.waitFor(() => expect(link.chat.filter((m) => m.text === 'On my way.')).toHaveLength(2));
    expect(onSaying.mock.calls.map(([text]) => text)).toEqual(['Need a hand?', 'Yes, please.', 'On my way.', 'See you.']);
    link.dispose();
  });

  it('goes back to a third one when the conversation it is in is over', async () => {
    const { link, agents, mcp, said, visit, onSaying } = await pageWith(['scout', 'builder', 'cook']);
    const [, builder, cook] = agents;
    const call = (session: string, name: string, args: Record<string, unknown>) => mcp(session, 'tools/call', { name: `conversation_${name}`, arguments: args }).then(said);
    void call('s1', 'start', { with: 'builder', text: 'Need a hand?' });
    await vi.waitFor(() => expect(builder!.prompt?.text).toContain('Need a hand?'));
    expect(await call('s3', 'start', { with: 'builder', text: 'Are you hungry?' })).toMatchObject({ queued: true, text: HANG_ON });
    const [conversation] = /talk-[^"]+/.exec(builder!.prompt!.text)!;
    void call('s2', 'say', { conversation, text: 'No, thanks.', end: true });
    await vi.waitFor(() => expect(onSaying.mock.calls.map(([text]) => text)).toContain('No, thanks.'));
    await call('s1', 'say', { conversation, text: 'Bye.', end: true });
    expect(builder!.prompt!.text).not.toContain('hungry');
    builder!.finish();
    await vi.waitFor(() => expect(builder!.prompt?.text).toContain('Are you hungry?'));
    expect(builder!.prompt!.text).toContain('now you are back with it');
    expect(visit).toHaveBeenCalledTimes(1);
    const [theirs] = /talk-[^"]+/.exec(builder!.prompt!.text)!;
    void call('s2', 'say', { conversation: theirs, text: 'Very.' });
    await vi.waitFor(() => expect(cook!.prompt?.text).toContain('Very.'));
    link.dispose();
  });

  it('bring a third one into their conversation', async () => {
    const { link, agents, mcp, said, visit } = await pageWith(['scout', 'builder', 'cook']);
    const [, builder, cook] = agents;
    const call = (session: string, name: string, args: Record<string, unknown>) => mcp(session, 'tools/call', { name: `conversation_${name}`, arguments: args }).then(said);
    const first = call('s1', 'start', { with: 'builder', text: 'Need a hand?' });
    await vi.waitFor(() => expect(builder!.prompt?.text).toContain('Need a hand?'));
    expect(await call('s3', 'start', { with: 'builder', text: 'Are you hungry?' })).toMatchObject({ queued: true });
    const [conversation] = /talk-[^"]+/.exec(builder!.prompt!.text)!;
    const second = call('s2', 'say', { conversation, text: 'Cook, come here!', invite: 'cook' });
    await vi.waitFor(() => expect(cook!.prompt?.text).toContain('Cook, come here!'));
    expect(visit).toHaveBeenCalledTimes(1);
    void call('s3', 'say', { conversation, text: 'Soup for all?' });
    expect(await first).toMatchObject({ text: 'builder: Cook, come here!\ncook: Soup for all?' });
    void call('s1', 'say', { conversation, text: 'Yes, please.' });
    expect(await second).toMatchObject({ text: 'cook: Soup for all?\nscout: Yes, please.' });
    link.dispose();
  });
});
