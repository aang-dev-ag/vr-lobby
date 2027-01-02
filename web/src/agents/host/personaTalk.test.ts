import { afterEach, describe, expect, it, vi } from 'vitest';
import { offerFriendTalk, type FriendTalk, type Told } from '../../persona/friendTalk.ts';
import { knowPlayers } from '../../ui/guest.ts';
import { createMinimalAgentLink } from './adapter.ts';
import { FakeBridge, memoryStorage } from './acp/fake.testhelper.ts';
import { createPersonaTools } from './mcp/toolsPersonas.ts';
import { createPersonaTalk, MAX_UNATTENDED, UNATTENDED_QUIET_MS } from './personaTalk.ts';

afterEach(() => {
  offerFriendTalk(null);
  knowPlayers(() => ({ mine: '', friend: '' }));
});

function setup() {
  const names: Record<string, string> = { c1: 'Scout', c2: 'Builder', c3: 'Scout 2' };
  const paused = new Set<string>();
  const did: string[] = [];
  const prompt = vi.fn((_text: string, _about?: unknown) => true);
  let at = 0;
  const talk = createPersonaTalk({
    acp: () => ({
      sessions: { open: Object.keys(names).map((key) => ({ key, paused: paused.has(key) })) } as never,
      instanceOf: (key: string) => (names[key] ? { id: names[key].split(' ')[0]!.toLowerCase() } : null) as never,
      agentOf: (key: string) => (names[key] ? { id: 'acp', name: names[key] } : null),
      prompt: prompt as never,
    }),
    chat: { add: (m: { from: string; convo?: string }) => (did.push(`line ${m.from} ${m.convo}`), 1), amend: () => {} } as never,
    page: { run: async (op: string, args: Record<string, unknown>) => void did.push(`${op} ${JSON.stringify(args['to'] ?? args['text'])}`) },
    aloud: (text, _agent, convo) => void did.push(`aloud ${convo} ${text}`),
    spoke: () => {},
    now: () => at,
  });
  const tools = createPersonaTools(talk, () => ({ convo: 'c1' }));
  const call = async (args: Record<string, unknown>) => {
    const result = await tools.call({} as never, 'persona_say', args, new AbortController().signal);
    return { error: result.isError === true, text: (result.content[0] as { text: string }).text };
  };
  return { talk, call, did, prompt, paused, later: (ms: number) => void (at += ms) };
}

describe('a persona that talks to another', () => {
  it('walks up first, says it aloud, and gives the other a turn with who it is from', async () => {
    const { call, did, prompt, talk } = setup();
    talk.turn('c1', 'friend');
    expect((await call({ to: 'builder', text: 'Shall we build a tower?' })).error).toBe(false);
    expect(did).toEqual([
      'persona_visit {"convo":"c2"}',
      'room_caption "Shall we build a tower?"',
      'line agent c1',
      'aloud c1 Shall we build a tower?',
      'line player c2',
    ]);
    const [text, about] = prompt.mock.calls[0] as [string, { convo: string; notes: string[]; player: string; woke: boolean }];
    // Whoever had the first one say it is who the other acts for.
    expect([text, about.convo, about.player, about.woke]).toEqual(['Shall we build a tower?', 'c2', 'friend', true]);
    expect(about.notes[0]).toContain('"Scout", another persona, came up to you and said this aloud');
  });

  it('only writes what is quiet', async () => {
    const { call, did, prompt } = setup();
    expect((await call({ to: 'Builder', text: 'See https://example.com', quiet: true })).error).toBe(false);
    expect(did).toEqual(['line agent c1', 'line player c2']);
    expect((prompt.mock.calls[0]![1] as { notes: string[] }).notes[0]).toContain('wrote this to you');
    expect((await call({ to: 'Builder', text: 'See https://example.com' })).text).toContain('no links');
  });

  it('is told who is there, and why one does not hear it, before it walks anywhere', async () => {
    const { call, did, paused } = setup();
    expect((await call({})).text).toBe('{"personas":["Builder","Scout 2"]}');
    expect((await call({ to: 'Scout', text: 'Me?' })).text).toContain('there are Builder, Scout 2');
    paused.add('c2');
    expect((await call({ to: 'Builder', text: 'Hi' })).text).toContain('paused');
    expect(did).toEqual([]);
  });

  it('stops after so many without a player, until one speaks or it was quiet for a while', async () => {
    const { call, talk, prompt, later } = setup();
    for (let i = 0; i < MAX_UNATTENDED; i++) expect((await call({ to: 'Builder', text: `${i}` })).error).toBe(false);
    expect((prompt.mock.calls.at(-1)![1] as { notes: string[] }).notes[0]).toContain('do not answer it');
    expect(await call({ to: 'Builder', text: 'more' })).toMatchObject({ error: true });
    talk.attended();
    expect((await call({ to: 'Builder', text: 'more' })).error).toBe(false);
    for (let i = 1; i < MAX_UNATTENDED; i++) await call({ to: 'Builder', text: `${i}` });
    expect((await call({ to: 'Builder', text: 'more' })).error).toBe(true);
    later(UNATTENDED_QUIET_MS + 1);
    expect((await call({ to: 'Builder', text: 'more' })).error).toBe(false);
  });
});

describe('a persona of the friend’s', () => {
  const friend = (more: Partial<FriendTalk> = {}) => {
    const told: Array<[unknown, Told]> = [];
    knowPlayers(() => ({ mine: 'Ann', friend: 'Sam' }));
    offerFriendTalk({ personas: () => [{ id: 'billy', name: 'Billy' }, { id: 'scout', name: 'Scout' }], unavailable: () => null, tell: (to, what) => (told.push([to, what]), true), ...more });
    return told;
  };

  it('is spoken to through their page, and is called theirs', async () => {
    const { call, did } = setup();
    const told = friend();
    expect((await call({})).text).toContain(`"Billy (Sam's)","Scout (Sam's)"`);
    expect((await call({ to: 'Billy', text: 'Hello' })).error).toBe(false);
    expect(told).toEqual([[{ id: 'billy', name: 'Billy' }, { from: { id: 'scout', instance: 'c1', name: 'Scout' }, text: 'Hello' }]]);
    expect(did[0]).toBe('persona_visit {"friend":"Billy"}');
  });

  it('is heard by the one it means, and the answer goes to that very instance', async () => {
    const { call, did, prompt, talk } = setup();
    const told = friend();
    talk.arrived({ id: 'scout', instance: 'c3' }, { from: { id: 'billy', instance: 'c9', name: 'Billy 2' }, text: 'Hey' });
    expect(did[0]).toBe('persona_face {"friend":"Billy 2"}');
    expect(prompt.mock.calls[0]![1]).toMatchObject({ convo: 'c3', player: 'friend' });
    expect((prompt.mock.calls[0]![1] as { notes: string[] }).notes[0]).toContain(`"Billy 2 (Sam's)"`);
    await call({ to: "Billy 2 (Sam's)", text: 'Hey yourself' });
    expect(told[0]![0]).toMatchObject({ id: 'billy', instance: 'c9' });
  });

  it('is not walked up to where their page is too old to pass it on', async () => {
    const { call, did } = setup();
    friend({ unavailable: () => 'their page is older' });
    expect((await call({ to: 'Billy', text: 'Hello' })).text).toContain('their page is older');
    expect(did).toEqual([]);
  });
});

describe('two personas on one page', () => {
  it('have the tool without having picked it, and a conversation in turns', async () => {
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
    for (const [at, id] of ['scout', 'builder'].entries()) {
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
    const [scout, builder] = bridge.agents;
    const tagOf = async (agent: typeof scout): Promise<string> => {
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
    for (const [session, agent] of [['s1', scout], ['s2', builder]] as const) {
      (bridge as unknown as { emit(frame: unknown): void }).emit({ type: 'mcp.session_open', session_id: session, tag: await tagOf(agent) });
      await mcp(session, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude' } });
    }
    expect((await mcp('s1', 'tools/list', {})).tools.map((t: { name: string }) => t.name)).toContain('persona_say');

    expect((await mcp('s1', 'tools/call', { name: 'persona_say', arguments: { to: 'builder', text: 'Need a hand?' } })).isError).toBeFalsy();
    await vi.waitFor(() => expect(builder!.prompt?.text).toContain('Need a hand?'));
    expect(builder!.prompt!.text).toContain('"scout", another persona, came up to you');
    // Nobody of the two players asked for it, so it is signed as neither's.
    expect(builder!.prompt!.text).not.toContain('From your owner');
    await mcp('s2', 'tools/call', { name: 'persona_say', arguments: { to: 'scout', text: 'Yes, please.' } });
    await vi.waitFor(() => expect(scout!.prompt?.text).toContain('Yes, please.'));
    expect(visit).toHaveBeenCalledTimes(2);
    // What it tells about it afterwards is only read; an answer in a turn without such talk is heard.
    for (const [agent, text] of [[builder, 'I told scout and wait for the answer.'], [scout, 'The builder wants help.']] as const) {
      agent!.chunk(text);
      agent!.finish();
      await vi.waitFor(() => expect(link.chat.map((m) => m.text)).toContain(text));
    }
    await vi.waitFor(() => expect(onSaying.mock.calls.map(([text]) => text)).toEqual(['Need a hand?', 'Yes, please.', 'The builder wants help.']));
    link.dispose();
  });
});
