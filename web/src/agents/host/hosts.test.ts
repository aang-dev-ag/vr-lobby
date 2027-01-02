import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageBoot } from '../agentLink.ts';
import type { BridgeMessage, PageMessage } from '../linkFrames.ts';
import type { InstanceState, StateMessage } from '../../persona/instances.ts';
import type { Persona } from '../../persona/messages.ts';
import { FakeBridge, MANIFEST, memoryStorage } from './acp/fake.testhelper.ts';
import type { MinimalStorage, MinimalTransport } from '../../minimalBridge/contracts.ts';
import { createFederationManager } from '../../minimalBridge/federation.ts';
import { createHosts, type Hosts } from './hosts.ts';
import { defaultPrefs } from '../../minimalBridge/storage.ts';
import { fromBase64, toBase64 } from '../../shared/bytes.ts';
import { wrapWav } from '../../speech/sounds.ts';

const WAV = toBase64(wrapWav(22_050, 2, 1, new Uint8Array([1, 2, 3, 4])));

const created: Hosts[] = [];

afterEach(async () => {
  for (const h of created.splice(0)) await h.dispose();
});

const SCOUT: Persona = {
  id: 'scout',
  rev: 1,
  name: 'Scout',
  instructions: 'Watch the room.',
  agent: { owner: 'me', offer: 'claude' },
  room_tools: [],
  mcp: [],
};

async function bootPersonaHost(opts: { bridge: FakeBridge; storage: MinimalStorage; pageBoot: PageBoot }) {
  const { bridge, storage, pageBoot } = opts;
  const federation = createFederationManager(bridge, { createTransport: () => bridge as MinimalTransport });
  const messages: BridgeMessage[] = [];
  const replies: Array<{ id?: unknown; result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean } }> = [];
  const origSend = bridge.send.bind(bridge);
  const sendSpy = vi.spyOn(bridge, 'send').mockImplementation((frame) => {
    if (frame.type === 'mcp.response') {
      replies.push(frame.payload as (typeof replies)[number]);
      return true;
    }
    return origSend(frame);
  });
  const prefs = defaultPrefs();
  const hosts = await createHosts({
    page: {
      pageBoot,
      store: {} as never,
      getPlayers: () => ({}),
      listEngines: () => ['simple'],
      onSay: vi.fn(),
      onStatus: vi.fn(),
      onPersona: (m) => messages.push(m),
    },
    ops: { inOp: false, run: vi.fn(async () => ({})) },
    primary: bridge,
    federation,
    transportOf: (id) => federation.transport(id),
    storage,
    prefs: () => prefs,
    onAgents: vi.fn(),
    onChat: vi.fn(),
    onHostedChange: vi.fn(),
  });
  created.push(hosts);
  const sendPersona = (frame: unknown): void => void hosts.personas!.sendPersona(frame as PageMessage);
  const lastState = () => messages.filter((m) => m.type === 'persona.state').at(-1) as (StateMessage & InstanceState) | undefined;
  const approve = async (): Promise<void> => {
    const prompt = await vi.waitFor(() => {
      const last = messages.filter((m) => m.type === 'persona.prompt').at(-1);
      expect(last?.type === 'persona.prompt' && last.prompt).toBeTruthy();
      return (last as Extract<BridgeMessage, { type: 'persona.prompt' }>).prompt!;
    });
    sendPersona({ type: 'persona.answer', id: prompt.id, allow: true, session: false });
  };
  await hosts.acp.attach();
  sendPersona({ type: 'persona.people', self: 'me' });
  hosts.personas!.refresh();

  let rpcId = 0;
  const callTool = async (sessionId: string, name: string, args: Record<string, unknown>) => {
    const id = ++rpcId;
    hosts.mcp.host.frame('', {
      type: 'mcp.request',
      session_id: sessionId,
      call_id: id,
      payload: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
    });
    return vi.waitFor(() => {
      const found = replies.find((r) => r.id === id);
      expect(found).toBeDefined();
      return found!.result!;
    });
  };
  const openMcp = (sessionId: string): string => {
    const opened = bridge.agent.received.find((m) => m.method === 'session/new' || m.method === 'session/load');
    const [server] = (opened!.params as { mcpServers: Array<{ url: string }> }).mcpServers;
    const tag = new URL(server.url).searchParams.get('tag')!;
    hosts.mcp.host.frame('', { type: 'mcp.session_open', session_id: sessionId, tag });
    return tag;
  };
  const finishTurn = async (): Promise<void> => {
    await vi.waitFor(() => expect(bridge.agent.prompt).not.toBeNull());
    bridge.agent.finish();
    await vi.waitFor(() => expect(hosts.acp.hostedAgent?.status).toBe('idle'));
  };
  const leave = async (): Promise<void> => {
    sendSpy.mockRestore();
    await hosts.dispose();
    const at = created.indexOf(hosts);
    if (at >= 0) created.splice(at, 1);
    federation.dispose();
  };
  return { hosts, sendPersona, lastState, approve, callTool, openMcp, finishTurn, leave };
}

describe('hosts proactive wake wiring', () => {
  it('never delivers to or unpauses a paused conversation, and delivers unpaused wakes with framing', async () => {
    const bridge = new FakeBridge();
    const federation = createFederationManager(bridge, { createTransport: () => bridge as MinimalTransport });
    const storage = memoryStorage();
    const prefs = defaultPrefs();
    const hosts = await createHosts({
      page: {
        store: {} as never,
        getPlayers: () => ({}),
        listEngines: () => ['simple'],
        onSay: vi.fn(),
        onStatus: vi.fn(),
      },
      ops: { inOp: false, run: vi.fn(async () => ({})) },
      primary: bridge,
      federation,
      transportOf: (id) => federation.transport(id),
      storage,
      prefs: () => prefs,
      onAgents: vi.fn(),
      onChat: vi.fn(),
      onHostedChange: vi.fn(),
      plainConversation: true,
    });
    created.push(hosts);
    await hosts.acp.attach();
    await vi.waitFor(() => expect(hosts.acp.hostedAgent?.status).toBe('idle'));
    const convo = hosts.acp.sessions!.front!;

    // Paused conversation: wake must be skipped and conversation stays paused.
    expect(hosts.acp.stopConvo(convo)).toBe(true);
    expect(hosts.acp.sessions?.open.find((o) => o.key === convo)?.paused).toBe(true);
    expect(hosts.wakeHub.fire(convo, { source: 'schedule', name: 'check', text: 'do not wake' })).toBe(false);
    expect(hosts.wakeHub.stats().lastDropped).toMatchObject({ convo, name: 'check', source: 'schedule', reason: 'unavailable' });
    expect(hosts.acp.sessions?.open.find((o) => o.key === convo)?.paused).toBe(true);
    expect(bridge.agent.prompt).toBeNull();

    // Closed/unknown conversation: skipped cleanly.
    expect(hosts.wakeHub.fire('c999', { source: 'timer', name: 'tea', text: 'missing convo' })).toBe(false);
    expect(hosts.wakeHub.stats().lastDropped?.reason).toBe('unavailable');

    // Resumed conversation: timer wake delivers with single non-player framing note and panel flag.
    expect(hosts.acp.resumeConvo(convo)).toBe(true);
    expect(hosts.wakeHub.fire(convo, { source: 'timer', name: 'tea', text: 'Tea is steeped' })).toBe(true);
    await vi.waitFor(() => expect(bridge.agent.prompt?.text).toContain('Tea is steeped'));
    const sent = bridge.agent.prompt!.text;
    expect(sent).toContain('This is not from the player.');
    expect(sent).toContain('panel timer "tea"');
    // Must not double-wrap `(From the lobby: ...)`.
    expect(sent.match(/\(From the lobby:/g)).toHaveLength(1);
    expect(hosts.chat().at(-1)).toMatchObject({ from: 'player', text: 'Tea is steeped', panel: true, convo });

    // Dispose stops wake timer loop cleanly.
    hosts.mcp.wakes.schedule({ convo, name: 'later', after_s: 30, text: 'later' });
    await hosts.dispose();
    created.pop();
    federation.dispose();
  });
});

describe('persona page_refresh hooks across boots', () => {
  it('coalesces hooks on live_update, skips same-boot rebuild and manual restore, repeats on reload, and skips paused personas', async () => {
    const bridge = new FakeBridge();
    const storage = memoryStorage();

    // Boot 1: start persona, register one-shot + repeating page_refresh hooks; neither fires during Boot 1.
    const b1 = await bootPersonaHost({ bridge, storage, pageBoot: { id: 'boot-1', kind: 'reload', build: 'b1' } });
    b1.sendPersona({ type: 'persona.start', persona: SCOUT, fresh: true });
    await b1.approve();
    const convo = await vi.waitFor(() => {
      const c = b1.lastState()?.running[0]?.convo;
      expect(c).toBeTruthy();
      return c!;
    });
    await vi.waitFor(() => expect(bridge.agent.received.some((m) => m.method === 'session/new')).toBe(true));
    b1.hosts.acp.prompt('set refresh hooks', { convo });
    await b1.finishTurn();
    b1.openMcp('s1');
    expect((await b1.callTool('s1', 'wake_schedule', { name: 'once', on: 'page_refresh', text: 'check once' })).isError).toBeFalsy();
    expect((await b1.callTool('s1', 'wake_schedule', { name: 'always', on: 'page_refresh', repeat: true, text: 'recheck always' })).isError).toBeFalsy();
    expect(bridge.agent.prompt).toBeNull();
    await b1.leave();

    // Boot 2 (live_update, b1 -> b2): restoring standing persona coalesces both hooks into one turn.
    const b2 = await bootPersonaHost({ bridge, storage, pageBoot: { id: 'boot-2', kind: 'live_update', build: 'b2' } });
    const live2 = b2.lastState()?.put_away?.find((p) => p.instance === convo);
    expect(live2?.live).toBe(true);
    b2.sendPersona({ type: 'persona.start', persona: live2!.persona, instance: convo, quiet: true });
    await vi.waitFor(() => expect(bridge.agent.prompt).not.toBeNull());
    const prompt2 = bridge.agent.prompt!.text;
    expect(prompt2).toContain('always: recheck always');
    expect(prompt2).toContain('once: check once');
    expect(prompt2).toContain('This is not from the player.');
    expect(prompt2).toContain('Your "page_refresh" hook "2-page_refresh-hooks" fired');
    expect(prompt2).toContain('The page applied a live update (build b1 -> b2).');
    expect(prompt2.match(/\(From the lobby:/g)).toHaveLength(1);
    expect(b2.hosts.chat().at(-1)).toMatchObject({ from: 'player', event: 'Page refresh', convo });
    await b2.finishTurn();
    await b2.leave();

    // Recreate hosts in the SAME Boot 2 (simulates rebuildWorld): must not double-fire.
    const b2Rebuild = await bootPersonaHost({ bridge, storage, pageBoot: { id: 'boot-2', kind: 'live_update', build: 'b2' } });
    const live2b = b2Rebuild.lastState()?.put_away?.find((p) => p.instance === convo);
    b2Rebuild.sendPersona({ type: 'persona.start', persona: live2b!.persona, instance: convo, quiet: true });
    await vi.waitFor(() => expect(b2Rebuild.lastState()?.running[0]?.convo).toBe(convo));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(bridge.agent.prompt).toBeNull();
    await b2Rebuild.leave();

    // Boot 3 (reload, build b2): only the repeating hook fires.
    const b3 = await bootPersonaHost({ bridge, storage, pageBoot: { id: 'boot-3', kind: 'reload', build: 'b2' } });
    const live3 = b3.lastState()?.put_away?.find((p) => p.instance === convo);
    b3.sendPersona({ type: 'persona.start', persona: live3!.persona, instance: convo, quiet: true });
    await vi.waitFor(() => expect(bridge.agent.prompt).not.toBeNull());
    const prompt3 = bridge.agent.prompt!.text;
    expect(prompt3).toContain('recheck always');
    expect(prompt3).not.toContain('check once');
    expect(prompt3).toContain('Your "page_refresh" hook "always" fired');
    expect(prompt3).toContain('The page reloaded (build b2).');
    await b3.finishTurn();
    // Put away before Boot 4.
    b3.sendPersona({ type: 'persona.stop', persona_id: SCOUT.id, instance: convo });
    await vi.waitFor(() => expect(b3.lastState()?.running).toEqual([]));
    await b3.leave();

    // Boot 4: manually bringing back a persona that was put away before reload must NOT fire its hook.
    const b4 = await bootPersonaHost({ bridge, storage, pageBoot: { id: 'boot-4', kind: 'reload', build: 'b2' } });
    const away4 = b4.lastState()?.put_away?.find((p) => p.instance === convo);
    expect(away4?.live).toBeUndefined();
    b4.sendPersona({ type: 'persona.start', persona: away4!.persona, instance: convo });
    await vi.waitFor(() => expect(b4.lastState()?.running[0]?.convo).toBe(convo));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(bridge.agent.prompt).toBeNull();
    // Pause the persona before Boot 5 (put a fresh paused standing persona — closePersona clears paused, so simulate reload while paused via stopConvo + leave).
    b4.hosts.acp.stopConvo(convo);
    await b4.leave();

    // Boot 5: standing paused persona has hook dropped without unpausing or sending a prompt.
    const b5 = await bootPersonaHost({ bridge, storage, pageBoot: { id: 'boot-5', kind: 'reload', build: 'b2' } });
    const paused5 = b5.lastState()?.put_away?.find((p) => p.instance === convo);
    expect(paused5?.live).toBe(true);
    b5.sendPersona({ type: 'persona.start', persona: paused5!.persona, instance: convo, quiet: true });
    await vi.waitFor(() => expect(b5.lastState()?.running[0]?.convo).toBe(convo));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(bridge.agent.prompt).toBeNull();
    expect(b5.hosts.acp.sessions?.open.find((o) => o.key === convo)?.paused).toBe(true);
    expect(b5.hosts.wakeHub.stats().lastDropped).toMatchObject({ convo, source: 'hook', name: 'always', reason: 'unavailable' });
    await b5.leave();
  });
});

describe('hosts streaming ACP speech', () => {
  it('speaks sentence 1 while the turn is still streaming, skips thoughts, and drops cancelled tails', async () => {
    const bridge = new FakeBridge();
    bridge.manifest = { ...MANIFEST, endpoints: [{ id: 'tts', protocol: 'http', provides: ['tts'] }] };
    const ttsInputs: string[] = [];
    const origRequest = bridge.request.bind(bridge);
    bridge.request = ((frame) => {
      const asked = frame as unknown as { type: string; method?: string; body_b64?: string };
      if (asked.type === 'http.request' && asked.method === 'POST' && asked.body_b64) {
        const body = JSON.parse(new TextDecoder().decode(fromBase64(asked.body_b64))) as { input: string };
        ttsInputs.push(body.input);
        return Promise.resolve({ ok: true, status: 200, body_b64: WAV } as never);
      }
      if (asked.type === 'http.request') {
        return Promise.resolve({ ok: true, status: 200, body_b64: toBase64(new TextEncoder().encode('{"voices":["guppi"]}')) } as never);
      }
      return origRequest(frame);
    }) as typeof bridge.request;

    const played: unknown[] = [];
    const federation = createFederationManager(bridge, { createTransport: () => bridge as MinimalTransport });
    const storage = memoryStorage();
    const prefs = { ...defaultPrefs(), tts: { protocol: 'openai-http' as const, source: 'tts', voice: 'guppi' } };
    const hosts = await createHosts({
      page: {
        store: {} as never,
        getPlayers: () => ({}),
        listEngines: () => ['simple'],
        onSay: vi.fn(),
        onStatus: vi.fn(),
        asyncOps: {
          speak: (args) => {
            played.push(args);
            return Promise.resolve({ seconds: 0, from: 'body' as const, waiting: 0 });
          },
        },
      },
      ops: { inOp: false, run: vi.fn(async () => ({})) },
      primary: bridge,
      federation,
      transportOf: (id) => federation.transport(id),
      storage,
      prefs: () => prefs,
      onAgents: vi.fn(),
      onChat: vi.fn(),
      onHostedChange: vi.fn(),
      plainConversation: true,
    });
    created.push(hosts);
    await hosts.acp.attach();
    await vi.waitFor(() => expect(hosts.acp.hostedAgent?.status).toBe('idle'));

    // Start a turn, emit a thought and sentence 1 + start of sentence 2 without finishing.
    expect(hosts.acp.prompt('report status')).toBe(true);
    await vi.waitFor(() => expect(bridge.agent.prompt).not.toBeNull());
    bridge.agent.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking first. ' } });
    bridge.agent.chunk('First sentence. ');
    bridge.agent.chunk('Second');
    await vi.waitFor(() => expect(ttsInputs).toEqual(['First sentence.']));
    await vi.waitFor(() => expect(played).toHaveLength(1));

    // Finish the turn: sentence 2 is flushed and spoken, thought never was.
    bridge.agent.chunk(' sentence.');
    bridge.agent.finish();
    await vi.waitFor(() => expect(ttsInputs).toEqual(['First sentence.', 'Second sentence.']));
    await vi.waitFor(() => expect(played).toHaveLength(2));

    // Cancelled turn drops its unflushed tail and never speaks it.
    expect(hosts.acp.prompt('another one')).toBe(true);
    await vi.waitFor(() => expect(bridge.agent.prompt).not.toBeNull());
    bridge.agent.chunk('Pending fragment');
    bridge.agent.finish('cancelled');
    await vi.waitFor(() => expect(hosts.acp.hostedAgent?.status).toBe('idle'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ttsInputs).toEqual(['First sentence.', 'Second sentence.']);

    await hosts.dispose();
    created.pop();
    federation.dispose();
  });
});
