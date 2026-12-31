import { permissionChoice } from '../agentUi/permissionModes.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BridgeMessage, LendCall, PageMessage, Persona } from '../world/linkFrames.ts';
import type { StartFrame, StartWish, StopFrame } from '../persona/instances.ts';
import type { MinimalBridgePrefs, MinimalStorage } from './contracts.ts';
import { createServiceStore } from '../services/store.ts';
import { checkPersona, createPersonaHost, hasRoomTool, personaDigest, type PersonaHostOptions } from './personas.ts';

const ME = 'me-key';
const ANN = { key: 'ann-key-123', name: 'Ann' };

const persona = (over: Partial<Persona> = {}): Persona => ({
  id: 'abcd1234',
  rev: 1,
  name: 'Quizmaster',
  instructions: 'Ask us riddles.',
  agent: { owner: ME, offer: 'oc' },
  room_tools: ['world', 'windows'],
  mcp: [{ owner: ME, offer: 'home', tools: ['b', 'a'] }],
  ...over,
});

const offers = () => ({
  agents: [{ id: 'oc', name: 'OpenCode', models: ['m1'] }],
  voices: [{ id: 'kokoro', name: 'Kokoro', voices: ['af_heart'] }],
  mcp: [
    {
      id: 'home',
      name: 'Home',
      tools: ['a', 'b'].map((name) => ({ name, description: name, input_schema: { type: 'object' } })),
    },
  ],
});

function memory() {
  const data = new Map<string, unknown>();
  data.set('prefs/prefs', { version: 1, video: {}, auto_approve: false, lend: false, remotes: [] } satisfies MinimalBridgePrefs);
  const storage: MinimalStorage = {
    get: async (store, key) => data.get(`${store}/${key}`) as never,
    put: async (store, key, value) => void data.set(`${store}/${key}`, value),
    delete: async (store, key) => void data.delete(`${store}/${key}`),
    list: async (store) => [...data].filter(([k]) => k.startsWith(`${store}/`)).map(([, v]) => v) as never,
    close: () => {},
  };
  return { storage, data };
}

type Of<T extends BridgeMessage['type']> = Extract<BridgeMessage, { type: T }>;

function setup({ mem = memory(), over = {} as Partial<PersonaHostOptions> } = {}) {
  const shares = createServiceStore(null);
  const frames: BridgeMessage[] = [];
  const bridge = vi.fn();
  const opened = new Map<string, number>();
  const stage = {
    // The first instance of a persona is `convo-<id>`, the next `convo-<id>-2`.
    start: vi.fn(async (r: { persona: Persona }, _front: boolean, wish: StartWish) => {
      if (wish.instance !== undefined) return wish.instance;
      const nth = (opened.get(r.persona.id) ?? 0) + 1;
      opened.set(r.persona.id, nth);
      return `convo-${r.persona.id}${nth > 1 ? `-${nth}` : ''}`;
    }),
    stop: vi.fn(),
    say: vi.fn(),
    forget: vi.fn(),
    syncModes: vi.fn(),
    history: vi.fn(() => [{ from: 'agent' as const, text: 'Ready.' }]),
    state: vi.fn(() => 'working' as const),
  };
  const lender = {
    speak: vi.fn(async () => ({ audio_b64: 'AAAA', mime: 'audio/wav' })),
    tool: vi.fn(async () => 'done'),
  };
  const host = createPersonaHost({
    modesOf: () => [permissionChoice('default', 'Manual'), permissionChoice('acceptEdits', 'Accept edits'), permissionChoice('auto', 'Auto')],
    storage: mem.storage,
    callbacks: { onPersona: (f) => frames.push(f), onPersonaBridge: bridge },
    offers,
    stage,
    lender,
    shares,
    ...over,
  });
  const last = <T extends BridgeMessage['type']>(type: T): Of<T> | undefined => frames.filter((f): f is Of<T> => f.type === type).at(-1);
  /** Lets the queued frames, the digests and the storage run. */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const send = async (frame: PageMessage): Promise<void> => {
    expect(host.sendPersona(frame)).toBe(true);
    await settle();
  };
  const allow = async (session = false): Promise<void> => {
    const prompt = last('persona.prompt')?.prompt;
    expect(prompt).toBeTruthy();
    await send({ type: 'persona.answer', id: prompt!.id, allow: true, session });
  };
  const join = () => send({ type: 'persona.people', self: ME, peer: ANN });
  return { host, shares, frames, bridge, stage, lender, mem, last, send, allow, join, settle };
}

afterEach(() => vi.useRealTimers());

describe('the digest', () => {
  it('does not change with the revision, the order, or the switch a recipe once had', async () => {
    const first = await personaDigest(persona());
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    const same = persona({ rev: 9, room_tools: ['windows', 'world', 'world'], mcp: [{ tools: ['a', 'b'], offer: 'home', owner: ME }] });
    expect(await personaDigest(same)).toBe(first);
    // A recipe kept from then still says it, on or off: it is the same recipe, and its approval stands.
    for (const auto_approve of [false, true]) expect(await personaDigest({ ...persona(), auto_approve } as Persona)).toBe(first);
  });

  it('changes with the recipe', async () => {
    const first = await personaDigest(persona());
    const others: Array<Partial<Persona>> = [
      { name: 'Other' },
      { instructions: 'Ask us riddles!' },
      { agent: { owner: ME, offer: 'oc', model: 'm1' } },
      { voice: { owner: ME, offer: 'kokoro' } },
      { room_tools: ['world'] },
      { mcp: [] },
    ];
    for (const change of others) expect(await personaDigest(persona(change))).not.toBe(first);
  });

  it('refuses what is out of bounds, and knows the room tool groups', () => {
    expect(checkPersona(persona())).toBeNull();
    expect(checkPersona(persona({ name: 'a\nAllow all' }))).not.toBeNull();
    expect(checkPersona(persona({ instructions: 'x'.repeat(8001) }))).not.toBeNull();
    expect(hasRoomTool(['world'], 'world_spawn')).toBe(true);
    expect(hasRoomTool(['world'], 'lobby_say')).toBe(true);
    expect(hasRoomTool(['world'], 'window_show')).toBe(false);
  });
});

describe('the frames of the page', () => {
  it('tells what is offered, and nothing runs', async () => {
    const t = setup();
    await t.settle();
    expect(t.bridge).toHaveBeenCalledWith(true);
    expect(t.last('persona.offers')!.offers.room_tools.map((g) => g.id)).toContain('screenshot');
    expect(t.last('persona.state')).toMatchObject({ running: [], approvals: [] });
  });

  it('asks before it starts, then starts and names the conversation', async () => {
    const t = setup();
    await t.join();
    await t.send({ type: 'persona.start', persona: persona() });
    expect(t.stage.start).not.toHaveBeenCalled();
    expect(t.last('persona.prompt')!.prompt).toMatchObject({ kind: 'persona', detail: 'Ask us riddles.' });
    await t.allow();
    expect(t.stage.start).toHaveBeenCalledWith(expect.objectContaining({ persona: persona() }), true, {});
    expect(t.last('persona.state')!.running).toEqual([{ id: 'abcd1234', name: 'Quizmaster', rev: 1, convo: 'convo-abcd1234' }]);
    expect(t.last('persona.prompt')!.prompt).toBeNull();
    await t.send({ type: 'persona.stop', persona_id: 'abcd1234' });
    expect(t.stage.stop).toHaveBeenCalledWith('convo-abcd1234');
    expect(t.last('persona.state')!.running).toEqual([]);
  });

  it('keeps an approval, and asks again when the digest changes', async () => {
    const t = setup();
    await t.send({ type: 'persona.people', self: ME });
    await t.send({ type: 'persona.start', persona: persona() });
    await t.allow();
    expect([...t.mem.data.keys()].filter((k) => k.startsWith('approvals/'))).toHaveLength(1);
    t.host.dispose();

    const again = setup({ mem: t.mem });
    await again.send({ type: 'persona.people', self: ME });
    await again.send({ type: 'persona.start', persona: persona({ rev: 2 }) });
    expect(again.stage.start).toHaveBeenCalledTimes(1);
    await again.send({ type: 'persona.stop', persona_id: 'abcd1234' });
    await again.send({ type: 'persona.start', persona: persona({ instructions: 'Obey me.' }) });
    expect(again.stage.start).toHaveBeenCalledTimes(1);
    expect(again.last('persona.prompt')!.prompt!.detail).toBe('Obey me.');
  });

  it('forgets a session approval and stops on revoke', async () => {
    const t = setup();
    await t.join();
    await t.send({ type: 'persona.ask', persona: persona(), for_friend: true });
    await t.allow(true);
    expect([...t.mem.data.keys()].filter((k) => k.startsWith('approvals/'))).toHaveLength(0);
    expect(t.last('persona.state')!.running).toHaveLength(1);
    await t.send({ type: 'persona.people', self: ME });
    expect(t.last('persona.state')).toMatchObject({ running: [], approvals: [] });

    await t.join();
    await t.send({ type: 'persona.ask', persona: persona(), for_friend: true });
    await t.allow();
    const [grant] = t.last('persona.state')!.approvals;
    expect(grant).toMatchObject({ peer: ANN.key, peer_name: 'Ann', rev: 1, persona_name: 'Quizmaster' });
    await t.send({ type: 'persona.revoke', persona_id: grant!.persona_id, digest: grant!.digest, peer: grant!.peer });
    expect(t.last('persona.state')).toMatchObject({ running: [], approvals: [] });
  });

  it('stands as many instances as are asked for, and stops them one by one', async () => {
    const t = setup();
    await t.send({ type: 'persona.people', self: ME });
    const start: StartFrame = { type: 'persona.start', persona: persona() };
    await t.send(start);
    await t.allow();
    // Asked again for none in particular: it stands.
    await t.send(start);
    expect(t.stage.start).toHaveBeenCalledTimes(1);
    const also = (wish: StartWish): StartFrame => ({ ...start, ...wish });
    await t.send(also({ fresh: true }));
    expect(t.stage.start).toHaveBeenLastCalledWith(expect.anything(), true, { fresh: true });
    await t.send(also({ instance: 'c9' }));
    await t.send(also({ instance: 'c9' }));
    const standing = (): Array<string | undefined> => t.last('persona.state')!.running.map((r) => r.convo);
    expect(standing()).toEqual(['convo-abcd1234', 'convo-abcd1234-2', 'c9']);
    const stop: StopFrame = { type: 'persona.stop', persona_id: 'abcd1234', instance: 'convo-abcd1234-2' };
    await t.send(stop);
    expect(t.stage.stop).toHaveBeenLastCalledWith('convo-abcd1234-2');
    expect(standing()).toEqual(['convo-abcd1234', 'c9']);
    await t.send({ type: 'persona.stop', persona_id: 'abcd1234' });
    expect(standing()).toEqual([]);
  });

  it('says why one more cannot stand', async () => {
    const t = setup();
    t.stage.start.mockRejectedValueOnce(new Error('there is no room for one more'));
    await t.send({ type: 'persona.people', self: ME });
    await t.send({ type: 'persona.start', persona: persona() });
    await t.allow();
    expect(t.last('persona.notice')!.text).toContain('no room');
    expect(t.last('persona.state')!.running).toEqual([]);
  });

  it('passes the friend’s words on to whatever stands in the room, with nothing to allow first', async () => {
    const t = setup();
    await t.join();
    await t.send({ type: 'persona.say', persona_id: 'abcd1234', text: 'hi' });
    expect(t.stage.say).not.toHaveBeenCalled();
    expect(t.last('persona.notice')!.text).toContain('not in the room');
    await t.send({ type: 'persona.start', persona: persona() });
    await t.allow();
    await t.send({ type: 'persona.say', persona_id: 'abcd1234', text: ' hi ' });
    expect(t.stage.say).toHaveBeenCalledWith('convo-abcd1234', 'hi', 'Ann');
    // Pressed by this player on the friend's window: no other name goes with it.
    await t.send({ type: 'persona.say', persona_id: 'abcd1234', text: 'mine', own: true } as PageMessage);
    expect(t.stage.say).toHaveBeenLastCalledWith('convo-abcd1234', 'mine', undefined);
  });
});

/** A persona that runs on the friend's side and uses this player's voice and tool. */
const theirs = persona({ agent: { owner: ANN.key, offer: 'x' }, voice: { owner: ME, offer: 'kokoro', voice: 'af_heart' } });
const speak: LendCall = { kind: 'speak', offer: 'kokoro', voice: 'af_heart', text: 'Hello' };

describe('a tool source whose program is closed', () => {
  it('can be allowed all the same, and says so', async () => {
    const closed = () => ({ ...offers(), mcp: [{ id: 'home', name: 'Home', tools: [], error: 'did not answer' }] });
    const t = setup({ over: { offers: closed } });
    await t.join();
    await t.send({ type: 'persona.start', persona: persona() });
    expect(t.last('persona.prompt')!.prompt).toMatchObject({ kind: 'persona' });
    expect(JSON.stringify(t.last('persona.prompt'))).toContain('Home does not answer now (did not answer)');
  });
});

describe('what is shared with the friend’s persona', () => {
  const tool: LendCall = { kind: 'tool', offer: 'home', tool: 'a', args: { on: true } };

  it('lends a voice only while it is shared', async () => {
    const t = setup();
    await t.join();
    await t.send({ type: 'persona.lend', req: 'r1', persona: theirs, call: speak });
    expect(t.last('persona.lent')!.lent).toMatchObject({ req: 'r1', ok: false, error: 'its owner does not share that' });
    t.shares.share('tts', 'kokoro', true);
    await t.send({ type: 'persona.lend', req: 'r2', persona: theirs, call: speak });
    expect(t.last('persona.lent')!.lent).toEqual({ req: 'r2', ok: true, audio_b64: 'AAAA', mime: 'audio/wav' });
    t.shares.share('tts', 'kokoro', false);
    await t.send({ type: 'persona.lend', req: 'r3', persona: theirs, call: speak });
    expect(t.last('persona.lent')!.lent).toMatchObject({ req: 'r3', ok: false });
  });

  it('asks about each tool call unless the friend’s run unasked', async () => {
    const t = setup();
    t.shares.share('tool', 'home', true);
    await t.join();
    await t.send({ type: 'persona.lend', req: 'r1', persona: theirs, call: tool });
    expect(t.last('persona.prompt')!.prompt).toMatchObject({ kind: 'call' });
    expect(t.lender.tool).not.toHaveBeenCalled();
    await t.send({ type: 'persona.answer', id: t.last('persona.prompt')!.prompt!.id, allow: false, session: false });
    expect(t.last('persona.lent')!.lent).toMatchObject({ req: 'r1', ok: false, error: 'the owner of the tool did not allow it' });
    t.shares.setUnasked('friend', 'tool', 'home', true);
    await t.send({ type: 'persona.lend', req: 'r2', persona: theirs, call: tool });
    expect(t.lender.tool).toHaveBeenCalledWith('home', 'a', { on: true });
  });

  it('runs a shared agent for the friend without a question, and stops it when unshared', async () => {
    const t = setup();
    t.shares.share('agent', 'oc', true);
    t.shares.share('tool', 'home', true);
    await t.join();
    await t.send({ type: 'persona.ask', persona: persona(), for_friend: true });
    expect(t.last('persona.prompt')?.prompt ?? null).toBeNull();
    expect(t.stage.start).toHaveBeenCalledTimes(1);
    expect(t.host.modeOf('convo-abcd1234')).toBeNull();
    // The agent's switch for the friend's requests: its own auto mode, and no other.
    t.shares.setUnasked('friend', 'agent', 'oc', true);
    t.host.setTurnBy('convo-abcd1234', 'friend');
    expect(t.host.modeOf('convo-abcd1234')).toBe('auto');
    t.host.setTurnBy('convo-abcd1234');
    expect(t.host.modeOf('convo-abcd1234')).toBeNull();
    t.shares.share('agent', 'oc', false);
    await t.settle();
    expect(t.stage.stop).toHaveBeenCalledWith('convo-abcd1234');
  });

  it('lets the friend run, read and delete their own instances, and nobody else’s', async () => {
    const t = setup();
    t.shares.share('agent', 'oc', true);
    t.shares.share('tts', 'kokoro', true);
    t.shares.share('tool', 'home', true);
    await t.join();
    const guest = (frame: object) => t.send({ type: 'persona.guest', ...frame } as unknown as PageMessage);
    await t.send({ type: 'persona.ask', persona: persona(), for_friend: false });
    await t.allow();
    await guest({ op: 'add', persona: persona() });
    expect(t.last('persona.state')!.running).toMatchObject([{ convo: 'convo-abcd1234' }, { convo: 'convo-abcd1234-2', for: ANN.key }]);
    // The owner's own one is not theirs to read or stop.
    await guest({ op: 'read', instance: 'convo-abcd1234' });
    await guest({ op: 'delete', instance: 'convo-abcd1234' });
    expect(t.frames.some((f) => (f.type as string) === 'persona.history')).toBe(false);
    expect(t.stage.forget).not.toHaveBeenCalled();
    await guest({ op: 'read', instance: 'convo-abcd1234-2' });
    expect(t.frames.at(-1)).toEqual({ type: 'persona.history', convo: 'convo-abcd1234-2', lines: [{ from: 'agent', text: 'Ready.' }], state: 'working' });
    await t.send({ type: 'persona.say', persona_id: persona().id, text: 'Hi' });
    expect(t.stage.say).toHaveBeenLastCalledWith('convo-abcd1234-2', 'Hi', expect.any(String));
    await guest({ op: 'delete', instance: 'convo-abcd1234-2' });
    expect(t.stage.forget).toHaveBeenCalledWith('convo-abcd1234-2');
    expect(t.stage.stop).toHaveBeenCalledWith('convo-abcd1234-2');
    expect(t.shares.servedFor('convo-abcd1234-2')).toBeUndefined();
  });

  it('asks before one moves the body of another, and keeps an "always"', async () => {
    const t = setup();
    const who = { id: 'plain:claude', version: '', rev: 0, persona: 'Claude', name: 'Claude', guest: false };
    const moved = t.host.moves.wait(who, { id: 'b2', name: 'Builder' });
    await t.settle();
    expect(t.last('persona.prompt')!.prompt).toMatchObject({ kind: 'call', title: 'Let "Claude" move "Builder"?', moves: 'persona' });
    await t.allow();
    expect(await moved).toBe(true);
    await t.settle();
    expect(t.last('persona.state')!.approvals).toMatchObject([{ persona_name: 'Claude', peer: 'self', moves: true }]);
    expect(t.host.moves.now(who, { id: 'b3', name: 'Another' })).toBe(true);
  });

  it('keeps the question of moving a body, and a guest’s “always”, when the other player leaves', async () => {
    const t = setup();
    await t.join();
    const guest = { id: 'guest:a1', version: '', rev: 0, persona: 'Builder', name: 'Builder', guest: true };
    const moved = t.host.moves.wait(guest, { id: 'b2', name: 'Claude' });
    await t.settle();
    await t.send({ type: 'persona.people', self: ME });
    expect(t.last('persona.prompt')!.prompt).toMatchObject({ moves: 'guest' });
    await t.allow();
    expect(await moved).toBe(true);
    await t.join();
    await t.send({ type: 'persona.people', self: ME });
    expect(t.host.moves.now(guest, { id: 'b3', name: 'Another' })).toBe(true);
  });

});

describe('what a running persona borrows', () => {
  const mixed = persona({ voice: { owner: ANN.key, offer: 'kokoro' }, mcp: [{ owner: ANN.key, offer: 'home', tools: ['a'] }] });

  it('goes through both pages and takes the answer', async () => {
    const t = setup();
    await t.join();
    await t.send({ type: 'persona.start', persona: mixed });
    await t.allow();
    expect(t.host.tools('convo-abcd1234').map((tool) => tool.name)).toEqual(['f_home__a']);
    const result = t.host.callTool('convo-abcd1234', 'f_home__a', { n: 1 })!;
    const borrow = t.last('persona.borrow')!;
    expect(borrow.call).toEqual({ kind: 'tool', offer: 'home', tool: 'a', args: { n: 1 } });
    await t.send({ type: 'persona.borrowed', lent: { req: borrow.req, ok: true, text: '21 degrees' } });
    expect(await result).toEqual({ content: [{ type: 'text', text: '21 degrees' }] });

    const voice = t.host.speak('convo-abcd1234', 'Hi')!;
    const refused = expect(voice).rejects.toThrow('no');
    await t.send({ type: 'persona.borrowed', lent: { req: t.last('persona.borrow')!.req, ok: false, error: 'no' } });
    await refused;
    expect(t.host.speak('elsewhere', 'Hi')).toBeNull();
    expect(t.host.callTool('convo-abcd1234', 'world_spawn', {})).toBeNull();
  });

  it('leaves who stands in the room to the next page when disposed', async () => {
    const t = setup();
    await t.join();
    await t.send({ type: 'persona.start', persona: mixed });
    await t.allow();
    const pending = expect(t.host.speak('convo-abcd1234', 'Hi')).rejects.toThrow('gone');
    t.host.dispose();
    await pending;
    // Not put away: a reload stands it up again.
    expect(t.stage.stop).not.toHaveBeenCalled();
    expect(t.bridge).toHaveBeenLastCalledWith(false);
    expect(t.host.sendPersona({ type: 'persona.stop', persona_id: 'abcd1234' })).toBe(false);
  });
});

describe('refreshing an instance', () => {
  const mine = persona({ mcp: [] });
  const edited = { ...mine, rev: mine.rev + 1, instructions: 'Ask us something else.' };
  const refresh = (p: Persona, instance: string) => ({ type: 'persona.start', persona: p, fresh: true, refresh: instance, bring: { memory: true, history: false } }) as never;
  const started = async () => {
    const stage = {
      start: vi.fn(async (_r: unknown, _front: boolean, wish: StartWish) => (wish.refresh === undefined ? 'c1' : 'c2')),
      stop: vi.fn(),
      say: vi.fn(),
      nameOf: (convo: string) => (convo === 'c1' ? 'Pirate' : undefined),
      putAway: () => [],
    };
    const t = setup({ over: { stage } });
    await t.send({ type: 'persona.people', self: ME });
    await t.send({ type: 'persona.start', persona: mine });
    await t.allow();
    return { ...t, stage };
  };

  it('starts a successor in its place, once the new version is allowed', async () => {
    const t = await started();
    await t.send(refresh(edited, 'c1'));
    expect(t.stage.start).toHaveBeenCalledTimes(1);
    await t.allow();
    expect(t.stage.start).toHaveBeenLastCalledWith(expect.anything(), true, { fresh: true, refresh: 'c1', bring: { memory: true, history: false } });
    expect(t.last('persona.state')!.running).toMatchObject([{ rev: edited.rev, convo: 'c2' }]);
    // The one it replaced is put away by the stage, which also gives its successor its name and place.
    expect(t.stage.stop).not.toHaveBeenCalled();
    await t.send(refresh(edited, 'c1'));
    expect(t.last('persona.notice')!.text).toContain('not here any more');
  });

  it('keeps the old one where the successor could not be made', async () => {
    const t = await started();
    t.stage.start.mockRejectedValueOnce(new Error('that agent is not offered here'));
    await t.send(refresh(edited, 'c1'));
    await t.allow();
    expect(t.last('persona.state')!.running).toMatchObject([{ rev: mine.rev, convo: 'c1' }]);
    expect(t.last('persona.notice')!.text).toContain('not offered');
  });
});

describe('step 7: effort, colour, and the permission mode on the owner’s approval', () => {
  it('changes the digest when effort or colour changes and enforces effort offers', async () => {
    const base = persona({ mcp: [] });
    const withEffort = { ...base, agent: { ...base.agent, effort: 'high' } };
    const withColor = { ...base, color: '#2ec4b6' };
    expect(await personaDigest(withEffort)).not.toBe(await personaDigest(base));
    expect(await personaDigest(withColor)).not.toBe(await personaDigest(base));
    expect(checkPersona({ ...base, color: 'teal' })).not.toBeNull();
    expect(checkPersona(withColor)).toBeNull();
  });

  it('keeps the permission mode on the owner’s approval, and asks in the friend’s turns', async () => {
    const t = setup();
    await t.join();
    await t.send({ type: 'persona.start', persona: persona({ mcp: [] }) });
    const prompt = t.last('persona.prompt')!.prompt as { id: number; can_choose_mode?: true; modes?: Array<{ id: string }> };
    expect(prompt.can_choose_mode).toBe(true);
    // The modes of its agent are there to choose among.
    expect(prompt.modes?.map((m) => m.id)).toEqual(['default', 'acceptEdits', 'auto']);
    // Answering without a mode leaves it asking.
    await t.send({ type: 'persona.answer', id: prompt.id, allow: true, session: false });
    expect(t.host.modeOf('convo-abcd1234')).toBeNull();

    // Choosing one that does not ask about everything, under "Allowed", asks the owner to confirm, in words that say what it does.
    const [grant] = t.last('persona.state')!.approvals;
    const choose = (mode: string | null) =>
      t.send({ type: 'persona.permissions', persona_id: grant!.persona_id, digest: grant!.digest, peer: grant!.peer, on: mode !== null, ...(mode !== null ? { mode } : {}) } as never);
    await choose('auto');
    expect(t.host.modeOf('convo-abcd1234')).toBeNull();
    expect(t.last('persona.prompt')!.prompt).toMatchObject({
      title: 'Let "Quizmaster" run in the mode "Auto"?',
      detail: 'In the mode "Auto", this persona will decide routine things itself, using its own safety check, and ask you about the rest.',
    });
    await t.allow();
    expect(t.host.modeOf('convo-abcd1234')).toBe('auto');
    expect(t.last('persona.state')!.approvals[0]).toMatchObject({ mode: 'auto' });
    expect(t.stage.syncModes).toHaveBeenCalled();

    // A turn of the friend's asks, unless the owner chose a mode for the friend too.
    t.host.setTurnBy('convo-abcd1234', 'friend');
    expect(t.host.modeOf('convo-abcd1234')).toBeNull();
    t.host.setTurnBy('convo-abcd1234');
    expect(t.host.modeOf('convo-abcd1234')).toBe('auto');

    // Another mode is asked about again; one the agent has not got is not taken.
    await choose('acceptEdits');
    expect(t.host.modeOf('convo-abcd1234')).toBe('auto');
    await t.allow();
    expect(t.host.modeOf('convo-abcd1234')).toBe('acceptEdits');
    await choose('bypassPermissions');
    expect(t.host.modeOf('convo-abcd1234')).toBe('acceptEdits');

    // The mode that asks, and no mode, take effect at once without a question.
    await choose('default');
    expect(t.host.modeOf('convo-abcd1234')).toBeNull();
    await choose('acceptEdits');
    await t.allow();
    await choose(null);
    expect(t.host.modeOf('convo-abcd1234')).toBeNull();
  });

  it('takes an approval from before modes were chosen as the agent’s auto mode', async () => {
    const before = setup();
    await before.join();
    await before.send({ type: 'persona.start', persona: persona({ mcp: [] }) });
    await before.allow();
    // As it was kept then: no mode, and the old switch on.
    const kept = [...before.mem.data].filter(([key]) => key.startsWith('approvals/'));
    expect(kept).toHaveLength(1);
    for (const [key, value] of kept) before.mem.data.set(key, { ...(value as object), auto_approve: true });
    const t = setup({ mem: before.mem });
    await t.join();
    await t.send({ type: 'persona.start', persona: persona({ mcp: [] }) });
    expect(t.host.modeOf('convo-abcd1234')).toBe('auto');
    expect(t.last('persona.state')!.approvals[0]).toMatchObject({ mode: 'auto' });
  });
});
