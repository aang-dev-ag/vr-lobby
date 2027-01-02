import { NO_VOICE } from '../../speech/ttsClient.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASSISTANT_ID } from '../../persona/instances.ts';
import { ASSISTANT_GREETING, assistantPersona } from '../../persona/host/assistant/template.ts';
import type { AgentLink, AgentLinkOptions, AgentLinkState } from '../agentLink.ts';
import { DEFAULT_PHYSICS, type WorldChange, type WorldStore } from '../../world/types.ts';
import { FakeAgent, FakeBridge, MANIFEST, memoryStorage } from './acp/fake.testhelper.ts';
import { createMinimalAgentLink } from './adapter.ts';
import type { MinimalBridgePrefs, MinimalStorage, RequestBody, RequestType } from '../../minimalBridge/contracts.ts';
import { POLL_MS } from './t3/watcher.ts';
import { threadReply, type FakeThread } from './t3/fake.testhelper.ts';
import type { BridgeFrame, Manifest, PageFrame } from '../../minimalBridge/wire.ts';

const FULL: Manifest = {
  ...MANIFEST,
  endpoints: [{ id: 'whisper', protocol: 'http' }],
  video: [{ id: 'mac', control: true }],
  features: { web_fetch: false, open_url: false, file_read: true },
};

/** The fake bridge, as a transport that is connected when asked to. */
class Bridge extends FakeBridge {
  override state: AgentLinkState = 'off';
  override manifest: Manifest | null = FULL;
  readonly version = 3;
  readonly sent: PageFrame[] = [];
  readonly asked: Array<{ type: string; path?: string }> = [];
  readonly urls: string[] = [];
  disposed = false;
  private readonly listening = new Set<(frame: BridgeFrame) => void>();
  private readonly watching = new Set<(state: AgentLinkState) => void>();

  private set(next: AgentLinkState): void {
    if (next === this.state) return;
    this.state = next;
    for (const listener of [...this.watching]) listener(next);
  }

  override connect(url = ''): void {
    this.urls.push(url);
    this.set('connecting');
    queueMicrotask(() => this.set('connected'));
  }

  override disconnect(): void {
    this.set('off');
  }

  override send(frame: Parameters<FakeBridge['send']>[0]): boolean {
    this.sent.push(frame);
    return super.send(frame);
  }

  override request<T extends RequestType>(frame: RequestBody<T>): Promise<never> {
    const asked = frame as unknown as { type: string; path?: string };
    this.asked.push(asked);
    if (asked.type === 'fs.read') {
      return Promise.resolve({ type: 'fs.read_result', req_id: 0, ok: true, body_b64: btoa('not a png'), size_bytes: 9 } as never);
    }
    return super.request(frame);
  }

  /** A frame from the bridge. */
  say(frame: BridgeFrame): void {
    for (const listener of [...this.listening]) listener(frame);
  }

  override onFrame(listener: (frame: BridgeFrame) => void): () => void {
    this.listening.add(listener);
    const off = super.onFrame(listener);
    return () => {
      this.listening.delete(listener);
      off();
    };
  }

  override onState(listener: (state: AgentLinkState) => void): () => void {
    this.watching.add(listener);
    return () => this.watching.delete(listener);
  }

  override dispose(): void {
    this.disposed = true;
    this.disconnect();
  }
}

function fakeStore(): { store: WorldStore; listeners: Set<(change: WorldChange) => void> } {
  const listeners = new Set<(change: WorldChange) => void>();
  const store = {
    localPeerId: 1,
    physics: DEFAULT_PHYSICS,
    size: 0,
    entities: () => [].values(),
    subscribe(listener: (change: WorldChange) => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return { store: store as unknown as WorldStore, listeners };
}

const links: AgentLink[] = [];

afterEach(() => {
  for (const link of links.splice(0)) link.dispose();
});

/** Every caller has its puppet, as the page sees to it (agents/body/agentBodies.ts `bodyOp`). */
const embodied = { agent_body: async () => ({ puppet: 'p1' }) };

/** With a plain conversation to talk to, which the app itself does not keep. */
async function setup(more: Partial<AgentLinkOptions> = {}, manifest: Manifest = FULL) {
  const bridge = new Bridge();
  bridge.manifest = manifest;
  const inner = memoryStorage();
  const close = vi.fn();
  const storage: MinimalStorage = { ...inner, close };
  const { store, listeners } = fakeStore();
  const onSay = vi.fn();
  const onStatus = vi.fn();
  const link = createMinimalAgentLink(
    { store, getPlayers: () => ({}), listEngines: () => ['simple'], onSay, onStatus, ...more, asyncOps: { ...embodied, ...more.asyncOps } },
    { openStorage: async () => storage, createTransport: () => bridge, plainConversation: true },
  );
  links.push(link);
  link.connect('ws://127.0.0.1:47815/minimal/v1', 'token');
  await vi.waitFor(() => expect(link.state).toBe('connected'));
  const prefs = async (): Promise<MinimalBridgePrefs | undefined> => storage.get('prefs', 'prefs');
  const agent = async () => {
    await vi.waitFor(() => expect(link.hostedAgent?.status).toBe('idle'));
    return bridge.agent;
  };
  /** An MCP call of a session, and its answer. */
  let call = 0;
  const mcp = async (session: string, method: string, params: Record<string, unknown> = {}) => {
    const id = ++call;
    bridge.say({ type: 'mcp.request', session_id: session, call_id: id, payload: { jsonrpc: '2.0', id, method, params } });
    return vi.waitFor(() => {
      const frame = bridge.sent.find((f) => f.type === 'mcp.response' && f.call_id === id);
      if (frame?.type !== 'mcp.response') throw new Error('no answer yet');
      return (frame.payload as { result: { content?: Array<{ text: string }>; tools?: Array<{ name: string }>; isError?: boolean } }).result;
    });
  };
  return { bridge, link, storage, close, listeners, onSay, onStatus, prefs, agent, mcp };
}

describe('the Minimal Bridge link', () => {
  it('connects and shows the manifest as the configuration', async () => {
    const { link, onStatus } = await setup();
    expect(onStatus.mock.calls.map(([state]) => state)).toContain('connecting');
    expect(link.hasSettings).toBe(true);
    const config = link.bridgeConfig!;
    expect(config.facts.find((f) => f.label === 'Programs')?.value).toBe('claude, codex, say');
    expect(config.facts.find((f) => f.label === 'Endpoints')?.value).toBe('whisper (http)');
    expect(config.facts.find((f) => f.label === 'Screens')?.value).toBe('mac (control)');
    expect(config.facts.find((f) => f.label === 'MCP address')?.value).toBe(FULL.mcp_ingress?.url);
    expect(config.settings.map((s) => s.key)).toEqual([
      'agent',
      'video.quality',
      'video.sound',
      'stt',
      'tts',
      'mcp.whisper',
      'permissions',
    ]);
    expect(config.settings.find((s) => s.key === 'permissions')).toMatchObject({ label: 'Permissions', value: 'default' });
    expect(link.video.sources.map((s) => s.id)).toEqual(['mac']);
  });

  it('keeps a setting in the browser and tells the bridge nothing', async () => {
    const { bridge, link, prefs } = await setup();
    const before = bridge.sent.length;
    expect(link.setBridgeSetting('video.sound', 'on')).toBe(true);
    expect(link.setBridgeSetting('video.quality', 'low')).toBe(true);
    expect(link.setBridgeSetting('video.quality', 'ultra')).toBe(true);
    expect(link.bridgeConfig?.settings.find((s) => s.key === 'video.quality')?.value).toBe('ultra');
    expect(link.setBridgeSetting('video.quality', 'max')).toBe(true);
    expect(link.bridgeConfig?.settings.find((s) => s.key === 'video.quality')?.value).toBe('max');
    expect(link.setBridgeSetting('video.quality', 'low')).toBe(true);
    expect(link.setBridgeSetting('stt', 'openai-batch:whisper')).toBe(true);
    expect(link.setBridgeSetting('tts', 'oneshot-file:say')).toBe(true);
    expect(link.setBridgeSetting('video.sound', 'maybe')).toBe(false);
    expect(link.setBridgeSetting('nothing', 'on')).toBe(false);
    await vi.waitFor(async () => expect((await prefs())?.tts).toEqual({ protocol: 'oneshot-file', source: 'say' }));
    expect(await prefs()).toMatchObject({ screen_sound: true, video: { mac: { width: 1280, fps: 30 } }, stt: { source: 'whisper' } });
    expect(link.bridgeConfig?.settings.find((s) => s.key === 'video.sound')?.value).toBe('on');
    expect(link.canListen).toBe(true);
    expect(bridge.sent.slice(before).filter((f) => f.type !== 'exec.write')).toEqual([]);
  });

  it('takes a permission mode from the owner’s menu or voice only, after a yes', async () => {
    FakeAgent.extraModes = [{ id: 'auto', name: 'Auto' }];
    try {
      const { link, agent } = await setup();
      await agent();
      const setting = () => link.bridgeConfig?.settings.find((s) => s.key === 'permissions');
      const shown = (): string | undefined => setting()?.value;
      // What the agent itself offers, with what each does.
      await vi.waitFor(() => expect(setting()?.options.map((o) => o.name)).toEqual([
        'default: asks every time',
        'acceptEdits: edits files without asking',
        'plan: plans only',
        'Auto: decides routine things itself, asks about the rest',
      ]));
      // The friend's words are words for the agent, whatever they say.
      link.sendRequest('auto mode on', { source: 'voice', player: 'friend' });
      expect(link.hostedAgent?.confirm).toBeUndefined();
      await vi.waitFor(() => expect(link.hostedAgent?.status).toBe('working'));
      expect(shown()).toBe('default');

      expect(link.setBridgeSetting('permissions', 'auto')).toBe(true);
      expect(shown()).toBe('default');
      const id = link.hostedAgent?.confirm?.id ?? '';
      expect(link.setPermissionMode({ on: true, id })).toBe(true);
      await vi.waitFor(() => expect(shown()).toBe('auto'));
      expect(link.setBridgeSetting('permissions', 'default')).toBe(true);
      await vi.waitFor(() => expect(shown()).toBe('default'));
      expect(link.setBridgeSetting('permissions', 'bypassPermissions')).toBe(false);

      link.sendRequest('auto mode on', { source: 'voice' });
      await vi.waitFor(() => expect(link.hostedAgent?.confirm).toBeDefined());
    } finally {
      FakeAgent.reset();
    }
  });

  it('says in the menu why a setting was not taken', async () => {
    const { link } = await setup();
    expect(link.setBridgeSetting('video.sound', 'maybe')).toBe(false);
    expect(link.bridgeConfig?.problem).toContain('could not be set');
    expect(link.setBridgeSetting('video.sound', 'on')).toBe(true);
    expect(link.bridgeConfig?.problem).toBe('');
  });

  it('does not lose its own settings when the agent host stores its choice', async () => {
    const { link, prefs, agent } = await setup();
    await agent();
    link.setBridgeSetting('video.sound', 'on');
    expect(link.setBridgeSetting('agent', 'codex')).toBe(true);
    await vi.waitFor(async () => expect(await prefs()).toMatchObject({ agent: 'codex', screen_sound: true }));
  });

  it('keeps one choice of what the Assistant runs on, from its page and from Bridge, Configure', async () => {
    const onPersona = vi.fn();
    const { link, prefs, agent } = await setup({ onPersona });
    await agent();
    const assistant = () => onPersona.mock.calls.map(([f]) => f as { type: string; assistant?: { agent: { offer: string } } }).filter((f) => f.type === 'persona.state').at(-1)?.assistant?.agent;
    const chosen = () => link.bridgeConfig?.settings.find((s) => s.key === 'agent')?.value;
    await vi.waitFor(() => expect(assistant()).toEqual({ owner: 'self', offer: 'claude' }));
    // On its page.
    link.sendPersona({ type: 'persona.assistant', agent: { offer: 'codex' } } as never);
    await vi.waitFor(async () => expect(await prefs()).toMatchObject({ agent: 'codex' }));
    await vi.waitFor(() => expect(assistant()).toEqual({ owner: 'self', offer: 'codex' }));
    expect(chosen()).toBe('codex');
    // A model that the agent does not offer is not kept as its model.
    link.sendPersona({ type: 'persona.assistant', agent: { offer: 'codex', model: 'no-such-model' } } as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await prefs())?.model).toBeUndefined();
    expect(assistant()).toEqual({ owner: 'self', offer: 'codex' });
    // Under Bridge, Configure: the same choice, and the last agent's model goes.
    expect(link.setBridgeSetting('agent', 'claude')).toBe(true);
    await vi.waitFor(() => expect(assistant()).toEqual({ owner: 'self', offer: 'claude' }));
    await vi.waitFor(async () => expect((await prefs())?.model).toBeUndefined());
    // An agent this bridge does not have is not chosen.
    link.sendPersona({ type: 'persona.assistant', agent: { offer: 'nothing' } } as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await prefs())?.agent).toBe('claude');
  });

  it('passes the bridge’s MCP frames on to the room server, without panel_* for outside agents', async () => {
    const { bridge, link, mcp, agent } = await setup();
    await agent();
    bridge.say({ type: 'mcp.session_open', session_id: 's1' });
    await mcp('s1', 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'outside' } });
    const { tools } = await mcp('s1', 'tools/list');
    expect(tools!.map((t) => t.name)).toContain('world_get');
    expect(tools!.some((t) => t.name.startsWith('ui_'))).toBe(false);
    expect(tools!.some((t) => t.name.startsWith('wake_'))).toBe(false);
    expect(link.agentList.map((a) => a.id)).toContain('acp');
    // It has only connected: a program with the lobby among its servers does that without meaning to.
    expect(link.agentList).toHaveLength(1);
    await mcp('s1', 'tools/call', { name: 'agent_set_name', arguments: { name: 'Builder' } });
    expect(link.agentList).toHaveLength(2);
    bridge.say({ type: 'mcp.session_close', session_id: 's1' });
    await vi.waitFor(() => expect(link.agentList).toHaveLength(1));
  });

  it('reads a file for an upload only where the bridge allows it', async () => {
    const allowed = await setup();
    await allowed.mcp('s1', 'tools/call', { name: 'asset_upload', arguments: { path: 'a.png' } });
    expect(allowed.bridge.asked).toContainEqual({ type: 'fs.read', path: 'a.png' });
    const closed = await setup({}, { ...FULL, features: { ...FULL.features, file_read: false } });
    const refused = await closed.mcp('s1', 'tools/call', { name: 'asset_upload', arguments: { path: 'a.png' } });
    expect(refused.isError).toBe(true);
    expect(refused.content?.[0].text).toContain('disabled');
    expect(closed.bridge.asked.some((a) => a.type === 'fs.read')).toBe(false);
  });

  it('hands the bridge’s files to the games folder while it is connected, where it reads any', async () => {
    const attach = vi.fn();
    const gamesFolder = { attach } as unknown as NonNullable<AgentLinkOptions['gamesFolder']>;
    const { link } = await setup({ gamesFolder });
    expect(attach).toHaveBeenLastCalledWith(expect.objectContaining({ list: expect.any(Function) }));
    link.disconnect();
    expect(attach).toHaveBeenLastCalledWith(null);
    await setup({ gamesFolder }, { ...FULL, features: { ...FULL.features, file_read: false } });
    expect(attach).toHaveBeenLastCalledWith(null);
  });

  it('lists the games of the folder after looking, and does not forget one', async () => {
    const unload = vi.fn((name: string) => name === 'toss');
    const rules = {
      load: vi.fn(),
      unload,
      list: () => [],
      friendSets: () => [],
      forget: () => false,
      saved: async () => [{ name: 'toss', title: 'Ring toss', running: true, in: 'games', folder: true as const }, { name: 'gone', title: 'Gone', running: false, in: 'games', folder: true as const }],
      problems: () => ['games/broken/game.json: it is not JSON'],
      pageStalls: () => [{ ago_s: 12.4, for_s: 3.2, what: 'page' as const }],
    };
    const { mcp } = await setup({ rules });
    const answer = async (name: string, args: Record<string, unknown> = {}) => (await mcp('s1', 'tools/call', { name, arguments: args })).content?.[0].text ?? '';
    expect(JSON.parse(await answer('rules_list'))).toEqual({
      sets: [],
      friend: [],
      saved: [{ name: 'toss', title: 'Ring toss', running: true, in: 'games', folder: true }, { name: 'gone', title: 'Gone', running: false, in: 'games', folder: true }],
      games_folder_problems: ['games/broken/game.json: it is not JSON'],
      page_stalls: [{ ago_s: 12.4, for_s: 3.2, what: 'page' }],
    });
    expect(JSON.parse(await answer('rules_unload', { name: 'toss', forget: true }))).toEqual({ unloaded: 'toss', note: expect.stringContaining('games folder') });
    expect(JSON.parse(await answer('rules_unload', { name: 'toss' }))).toEqual({ unloaded: 'toss' });
    expect(await answer('rules_unload', { name: 'gone', forget: true })).toContain('deleting its folder');
    expect(await answer('rules_unload', { name: 'none', forget: true })).toMatch(/^not_found/);
  });

  it('gives a request to the agent, keeps both lines, and says the answer', async () => {
    const { link, agent, onSay } = await setup();
    const fake = await agent();
    expect(link.sendRequest('make a cube', { pointing_at: 'box-1' })).toBe(true);
    await vi.waitFor(() => expect(fake.prompt).not.toBeNull());
    expect(fake.prompt!.text).toContain('make a cube');
    expect(fake.prompt!.text).toContain('pointing at the entity "box-1"');
    expect(fake.prompt!.text).toContain('panel_help');
    expect(fake.prompt!.text).not.toContain('ui_get_guide');
    fake.chunk('Done.');
    fake.finish();
    // No voice is chosen here: the player is told once why the answer was not heard.
    await vi.waitFor(() => expect(link.chat.map((m) => m.text)).toEqual(['make a cube', 'Done.', NO_VOICE]));
    expect(link.chat[2]).toMatchObject({ from: 'player', event: 'Lobby', convo: 'c1' });
    expect(onSay).toHaveBeenCalledWith('Done.', { id: 'acp', name: 'Fake' }, { convo: 'c1', reply: true });
  });

  it('carries out a spoken command, and passes on one that does not apply', async () => {
    const { link, agent } = await setup();
    const fake = await agent();
    link.sendRequest('stop talking', { source: 'voice' });
    expect(link.chat.at(-1)).toMatchObject({ text: 'stop talking', host: 'quiet' });
    expect(fake.prompt).toBeNull();
    link.sendRequest('keep', { source: 'voice' });
    await vi.waitFor(() => expect(fake.prompt?.text).toContain('keep'));
    expect(link.chat.at(-1)?.host).toBeUndefined();
  });

  it('holds a request while the link is being made', async () => {
    const { bridge, link } = await setup();
    link.disconnect();
    expect(link.state).toBe('off');
    expect(link.sendRequest('lost')).toBe(false);
    link.connect('ws://127.0.0.1:47815/?bridge=minimal', 't');
    expect(link.sendRequest('later')).toBe(true);
    await vi.waitFor(() => expect(link.state).toBe('connected'));
    await vi.waitFor(() => expect(bridge.agents.some((a) => a.prompt?.text.includes('later'))).toBe(true));
  });

  it('dials the socket path for an address that leaves it out', async () => {
    const { bridge, link } = await setup();
    link.connect('ws://127.0.0.1:47815/?bridge=minimal', 't');
    await vi.waitFor(() => expect(bridge.urls.at(-1)).toContain('/minimal/v1'));
  });

  it('runs a persona in a conversation of its own, and ends it', async () => {
    const onPersona = vi.fn();
    const onPersonaBridge = vi.fn();
    const { bridge, link, agent } = await setup({ onPersona, onPersonaBridge });
    await agent();
    expect(onPersonaBridge).toHaveBeenLastCalledWith(true);
    const persona = { id: 'pirate', rev: 1, name: 'Pirate', instructions: 'Say arr.', agent: { owner: 'self', offer: 'claude' }, room_tools: [], mcp: [] };
    expect(link.sendPersona({ type: 'persona.people', self: 'me' })).toBe(true);
    link.sendPersona({ type: 'persona.ask', persona, for_friend: false });
    const frame = <T extends string>(type: T) => onPersona.mock.calls.map(([f]) => f as { type: string; prompt?: { id: number } | null; running?: Array<{ convo?: string }> }).filter((f) => f.type === type);
    await vi.waitFor(() => expect(frame('persona.prompt').at(-1)?.prompt).toBeTruthy());
    link.sendPersona({ type: 'persona.answer', id: frame('persona.prompt').at(-1)!.prompt!.id, allow: true, session: true });
    await vi.waitFor(() => expect(frame('persona.state').at(-1)?.running?.[0]?.convo).toBeDefined());
    const convo = frame('persona.state').at(-1)!.running![0].convo!;
    expect(link.sessions?.front).toBe(convo);
    link.sendRequest('ahoy');
    await vi.waitFor(() => expect(bridge.agent.prompt?.text).toContain('Say arr.'));
    const pirate = bridge.agent;
    link.sendPersona({ type: 'persona.stop', persona_id: 'pirate' });
    await vi.waitFor(() => expect(bridge.agents).not.toContain(pirate));
    await vi.waitFor(() => expect(link.sessions?.front).not.toBe(convo));
  });

  it('refreshes an instance from the edited persona, with the memory and history the player picks', async () => {
    const frames: Array<Record<string, any>> = [];
    const { bridge, link, mcp, agent } = await setup({ onPersona: (frame) => void frames.push(frame) });
    await agent();
    const last = (type: string) => frames.filter((f) => f['type'] === type).at(-1);
    const approve = async () => {
      await vi.waitFor(() => expect(last('persona.prompt')?.['prompt']).toBeTruthy());
      link.sendPersona({ type: 'persona.answer', id: last('persona.prompt')!['prompt'].id, allow: true, session: true });
    };
    const persona = { id: 'pirate', rev: 1, name: 'Pirate', instructions: 'Say arr.', agent: { owner: 'self', offer: 'claude' }, room_tools: [], mcp: [] };
    link.sendPersona({ type: 'persona.people', self: 'me' });
    link.sendPersona({ type: 'persona.ask', persona, for_friend: false });
    await approve();
    await vi.waitFor(() => expect(last('persona.state')?.['running']?.[0]?.convo).toBeDefined());
    const first: string = last('persona.state')!['running'][0].convo;
    const home = link.sessions!.open.find((o) => o.key === first)!.home;

    /** The MCP session of the agent in front, which has the page's tools under its tag. */
    const sessionOf = async (id: string) => {
      const opened = await vi.waitFor(() => {
        const found = bridge.agent.received.find((m) => m.method === 'session/new' || m.method === 'session/load');
        expect(found).toBeDefined();
        return found!;
      });
      const [server] = (opened.params as { mcpServers: Array<{ url: string }> }).mcpServers;
      bridge.say({ type: 'mcp.session_open', session_id: id, tag: new URL(server.url).searchParams.get('tag')! });
      return (name: string, args: Record<string, unknown> = {}) => mcp(id, 'tools/call', { name, arguments: args });
    };

    link.sendRequest('where is the treasure?');
    await vi.waitFor(() => expect(bridge.agent.prompt?.text).toContain('save what you should know next time'));
    const old = await sessionOf('s1');
    // Its own notes need no room tools picked.
    expect((await old('memory_save', { name: 'treasure', about: 'where it is', text: 'under the table' })).isError).toBeFalsy();
    const offered = async (id: string) => (await mcp(id, 'tools/list')).tools!.map((t) => t.name);
    expect(await offered('s1')).toContain('memory_list');
    expect(await offered('s1')).toContain('wake_schedule');
    expect(await offered('s1')).toContain('wake_list');
    expect(await offered('s1')).toContain('wake_cancel');
    expect(await offered('s1')).not.toContain('history_read');
    await vi.waitFor(() => expect(last('persona.state')?.['memories']).toMatchObject([{ instance: first, name: 'Pirate' }]));

    const edited = { ...persona, rev: 2, instructions: 'Say ahoy.' };
    link.sendPersona({ type: 'persona.start', persona: edited, fresh: true, refresh: first, bring: { memory: true, history: true } } as never);
    // The new version is asked about first, and the old one goes on meanwhile.
    await vi.waitFor(() => expect(last('persona.prompt')?.['prompt']).toBeTruthy());
    expect(last('persona.state')!['running']).toMatchObject([{ convo: first, rev: 1 }]);
    await approve();
    const next = await vi.waitFor(() => {
      const running = last('persona.state')!['running'];
      expect(running).toMatchObject([{ rev: 2, name: 'Pirate' }]);
      expect(running[0].convo).not.toBe(first);
      return running[0].convo as string;
    });
    // The same name and spot; the old one is put away.
    expect(link.sessions!.open.find((o) => o.key === next)!.home).toBe(home);
    expect(last('persona.state')!['put_away']).toMatchObject([{ instance: first, name: 'Pirate' }]);
    expect(link.chat.filter((m) => m.convo === next).map((m) => m.text)).toEqual(expect.arrayContaining(['where is the treasure?', expect.stringContaining('earlier version')]));

    link.sendRequest('and now?');
    await vi.waitFor(() => expect(bridge.agent.prompt?.text).toContain('Say ahoy.'));
    expect(bridge.agent.prompt?.text).toContain('You have: treasure');
    expect(bridge.agent.prompt?.text).toContain('history_read gives what was said');
    const successor = await sessionOf('s2');
    expect((await successor('memory_read', { name: 'treasure' })).content?.[0].text).toContain('under the table');
    expect((await successor('history_read')).content?.[0].text).toContain('where is the treasure?');

    // The owner deletes a note; the old instance keeps its own.
    link.sendPersona({ type: 'persona.forget', instance: next, note: 'treasure' } as never);
    await vi.waitFor(() => expect(last('persona.state')!['memories']).toMatchObject([{ instance: first }]));
    expect((await successor('memory_read', { name: 'treasure' })).isError).toBe(true);
  });

  it('says a greeting once, though the assistant also writes it', async () => {
    const onPersona = vi.fn();
    const onSay = vi.fn();
    const { bridge, link, agent, mcp } = await setup({ onPersona, onSay });
    await agent();
    link.sendPersona({ type: 'persona.people', self: 'me' });
    link.sendPersona({ type: 'persona.ask', persona: assistantPersona({ offer: 'claude' }, []), for_friend: false });
    const last = () => onPersona.mock.calls.map(([f]) => f as { type: string; prompt?: { id: number } | null }).filter((f) => f.type === 'persona.prompt').at(-1)?.prompt;
    await vi.waitFor(() => expect(last()).toBeTruthy());
    link.sendPersona({ type: 'persona.answer', id: last()!.id, allow: true, session: true });
    await vi.waitFor(() => expect(bridge.agent.prompt?.text).toContain(ASSISTANT_GREETING));
    bridge.say({ type: 'mcp.session_open', session_id: 's1', tag: mcpServerOf(bridge).tag });
    await mcp('s1', 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude' } });
    await mcp('s1', 'tools/call', { name: 'chat_say', arguments: { text: 'Ready.' } });
    bridge.agent.chunk('I’m ready.');
    bridge.agent.finish();
    await vi.waitFor(() => expect(link.chat.map((m) => m.text)).toContain('I’m ready.'));
    expect(onSay).not.toHaveBeenCalledWith('I’m ready.', expect.anything(), expect.anything());
  });

  it('says the written answer too, however much its agent said before, unless it only repeats that', async () => {
    const onSaying = vi.fn((_text: string) => () => {});
    const { bridge, link, agent, mcp } = await setup({ onSaying });
    await agent();
    const turn = async (said: string[], answer: string): Promise<string[]> => {
      onSaying.mockClear();
      link.sendRequest(`status, please: ${answer.length}`);
      await vi.waitFor(() => expect(bridge.agent.prompt?.text).toContain(`status, please: ${answer.length}`));
      for (const text of said) await mcp('s1', 'tools/call', { name: 'chat_say', arguments: { text } });
      bridge.agent.chunk(answer);
      bridge.agent.finish();
      await vi.waitFor(() => expect(link.chat.map((m) => m.text)).toContain(answer));
      await vi.waitFor(() => expect(link.hostedAgent?.status).toBe('idle'));
      return onSaying.mock.calls.map(([text]) => text);
    };
    bridge.say({ type: 'mcp.session_open', session_id: 's1', tag: mcpServerOf(bridge).tag });
    await mcp('s1', 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude' } });
    const before = ['Acknowledged.', 'Checking sensors.'];
    expect(await turn(before, 'Three items open. Top priority: the relay.')).toEqual([...before, 'Three items open. Top priority: the relay.']);
    expect(await turn(['Acknowledged.', 'The relay is fixed now.'], 'Fixed: the relay is now fixed.')).toEqual(['Acknowledged.', 'The relay is fixed now.']);
    expect(await turn(['Items open: three.'], 'Items open: 3.')).toEqual(['Items open: three.', 'Items open: 3.']);
  });

  it('moves another agent’s body only once the player says yes', async () => {
    const frames: Array<Record<string, any>> = [];
    const moved = vi.fn(async () => ({ id: 'b2' }));
    const { bridge, link, mcp, agent } = await setup({
      onPersona: (frame) => void frames.push(frame),
      asyncOps: { puppet_target: async () => ({ id: 'b2', others: { id: 'b2', name: 'Builder' } }), puppet_move: moved },
    });
    await agent();
    bridge.say({ type: 'mcp.session_open', session_id: 's1' });
    await mcp('s1', 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'outside' } });
    const asked = () => vi.waitFor(() => {
      const prompt = frames.filter((f) => f['type'] === 'persona.prompt').at(-1)?.['prompt'];
      expect(prompt).toBeTruthy();
      return prompt;
    });

    const call = mcp('s1', 'tools/call', { name: 'puppet_move_to', arguments: { id: 'b2', pos: [0, 1, 0] } });
    const prompt = await asked();
    const guest = link.agentList.find((a) => a.id !== 'acp')!;
    expect(prompt).toMatchObject({ title: `Let "${guest.name}" move "Builder"?`, moves: 'guest' });
    expect(moved).not.toHaveBeenCalled();
    link.sendPersona({ type: 'persona.answer', id: prompt.id, allow: true, session: true });
    expect((await call).isError).toBeFalsy();
    expect(moved).toHaveBeenCalledOnce();

    // A script of its cannot wait: it is refused while the player is asked, and tries again.
    expect(link.mayMove!({ by: guest.id }, { id: 'b3', name: 'Helper' })).toBe(false);
    const second = await vi.waitFor(async () => {
      const next = await asked();
      expect(next.title).toContain('"Helper"');
      return next;
    });
    link.sendPersona({ type: 'persona.answer', id: second.id, allow: true, session: true });
    await vi.waitFor(() => expect(link.mayMove!({ by: guest.id }, { id: 'b3', name: 'Helper' })).toBe(true));
  });

  it('names the screens watched while it tells the page that the link dropped', async () => {
    const seen: string[][] = [];
    let link: AgentLink | null = null;
    const onStatus = (): void => {
      if (link) seen.push([...link.video.wanted]);
    };
    const made = await setup({ onStatus });
    link = made.link;
    expect(link.startVideo('mac')).toBe(true);
    made.bridge.disconnect();
    expect(seen).toContainEqual(['mac']);
    expect(link.video.wanted).toEqual([]);
    expect(link.sendRequest('nobody hears')).toBe(false);
  });

  it('takes a screen asked for again as soon as the bridge lists it, as after an update', async () => {
    let link: AgentLink | null = null;
    let resume = false;
    const onVideo = (): void => {
      if (resume && link!.video.sources.some((s) => s.id === 'mac')) resume = !link!.startVideo('mac');
    };
    const made = await setup({ onVideo });
    link = made.link;
    link.disconnect();
    resume = true;
    link.connect('ws://127.0.0.1:47815/minimal/v1', 'token');
    await vi.waitFor(() => expect(made.bridge.sent.some((f) => f.type === 'video.start')).toBe(true));
    expect(link.video.wanted).toEqual(['mac']);
  });

  it('gives an agent in the middle of a turn another model as soon as the turn ends, by itself', async () => {
    FakeAgent.models = ['opus', 'haiku'];
    try {
      const { link, agent } = await setup();
      const fake = await agent();
      const asked = (): unknown[] => fake.received.filter((m) => m.method === 'session/set_model');
      await vi.waitFor(() => expect(link.hostedAgent?.model?.current).toBe('opus'));
      link.sendRequest('count to a hundred');
      await vi.waitFor(() => expect(fake.prompt).not.toBeNull());
      expect(link.hostedAgent?.status).toBe('working');

      expect(link.setAgentConfig('model', 'haiku')).toBe(true);
      // Not into the turn that runs: the menu says what it waits for.
      expect(asked()).toEqual([]);
      expect(link.settingNote).toContain('takes the new model when its turn ends');
      // What it does not offer is not kept.
      expect(link.setAgentConfig('model', 'nothing')).toBe(true);
      expect(link.settingNote).toContain('model');

      fake.finish();
      await vi.waitFor(() => expect(link.hostedAgent?.model?.current).toBe('haiku'));
      expect(asked()).toHaveLength(1);
      expect(fake.model).toBe('haiku');
      expect(link.settingNote).toBe('');

      // Idle, it is asked at once, as before.
      expect(link.setAgentConfig('model', 'opus')).toBe(true);
      await vi.waitFor(() => expect(fake.model).toBe('opus'));
    } finally {
      FakeAgent.reset();
    }
  });

  it('makes a screen that plays follow a changed setting at once, with nothing read again', async () => {
    vi.stubGlobal('MediaStream', class { constructor(readonly tracks: unknown[]) {} });
    const peers: Array<{ ontrack: ((ev: unknown) => void) | null; closed: boolean }> = [];
    const createPeer = (): RTCPeerConnection => {
      const peer = {
        ontrack: null,
        onconnectionstatechange: null,
        connectionState: 'new',
        closed: false,
        localDescription: { type: 'answer', sdp: 'answer' },
        setRemoteDescription: async () => {},
        createAnswer: async () => ({ type: 'answer', sdp: 'answer' }),
        setLocalDescription: async () => {},
        close: () => void (peer.closed = true),
      };
      peers.push(peer);
      return peer as unknown as RTCPeerConnection;
    };
    try {
      const { bridge, link } = await setup({ createPeer });
      expect(link.startVideo('mac')).toBe(true);
      await vi.waitFor(() => expect(bridge.sent.some((f) => f.type === 'video.start')).toBe(true));
      bridge.say({ type: 'video.offer', source_id: 'mac', sdp: 'offer' });
      await vi.waitFor(() => expect(bridge.sent.some((f) => f.type === 'video.answer')).toBe(true));
      const video = { kind: 'video', contentHint: '' };
      const audio = { kind: 'audio' };
      peers[0]!.ontrack!({ receiver: {}, track: video });
      peers[0]!.ontrack!({ receiver: {}, track: audio });
      expect(link.video.pictures[0]?.audio).toBeUndefined();
      const before = bridge.sent.length;
      const connects = bridge.urls.length;

      // The sound: heard, and silent again, on the picture that is there.
      expect(link.setBridgeSetting('video.sound', 'on')).toBe(true);
      expect(link.video.pictures[0]).toMatchObject({ track: video, audio });
      expect(link.setBridgeSetting('video.sound', 'here')).toBe(true);
      expect(link.video.pictures[0]).toMatchObject({ track: video, audio, audioHere: true });
      expect(link.setBridgeSetting('video.sound', 'off')).toBe(true);
      expect(link.video.pictures[0]?.track).toBe(video);
      expect(link.video.pictures[0]?.audio).toBeUndefined();
      expect(bridge.sent.slice(before).filter((f) => f.type.startsWith('video.'))).toEqual([]);
      expect(peers[0]!.closed).toBe(false);
      expect(link.settingNote).toBe('');

      // The quality is part of the stream: that one is asked for anew by itself, and the menu says so meanwhile.
      expect(link.setBridgeSetting('video.quality', 'low')).toBe(true);
      await vi.waitFor(() => expect(bridge.sent.slice(before).map((f) => f.type).filter((t) => t.startsWith('video.'))).toEqual(['video.stop', 'video.start']));
      expect(bridge.sent.at(-1)).toMatchObject({ type: 'video.start', source_id: 'mac', width: 1280, height: 720, fps: 30 });
      expect(link.video.wanted).toEqual(['mac']);
      expect(link.video.pictures[0]?.track).toBe(video);
      expect(link.settingNote).toContain('mac');
      bridge.say({ type: 'video.offer', source_id: 'mac', sdp: 'offer' });
      await vi.waitFor(() => expect(peers).toHaveLength(2));
      await vi.waitFor(() => expect(bridge.sent.filter((f) => f.type === 'video.answer')).toHaveLength(2));
      const next = { kind: 'video', contentHint: '' };
      peers[1]!.ontrack!({ receiver: {}, track: next });
      expect(link.video.pictures.map((p) => p.track)).toEqual([next]);
      expect(link.settingNote).toBe('');
      // The link to the bridge was never made again.
      expect(bridge.urls).toHaveLength(connects);
      expect(link.state).toBe('connected');

      // A screen shown right after a change is asked for with it, before the browser has stored it.
      link.stopVideo('mac');
      link.setBridgeSetting('video.sound', 'on');
      link.startVideo('mac');
      bridge.say({ type: 'video.offer', source_id: 'mac', sdp: 'offer' });
      await vi.waitFor(() => expect(peers).toHaveLength(3));
      await vi.waitFor(() => expect(bridge.sent.filter((f) => f.type === 'video.answer')).toHaveLength(3));
      peers[2]!.ontrack!({ receiver: {}, track: video });
      peers[2]!.ontrack!({ receiver: {}, track: audio });
      expect(link.video.pictures[0]).toMatchObject({ track: video, audio });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('tears everything down on dispose', async () => {
    const { bridge, link, close, listeners, onStatus, agent } = await setup();
    await agent();
    link.dispose();
    expect(link.state).toBe('off');
    expect(onStatus).toHaveBeenLastCalledWith('off', 0);
    expect(bridge.disposed).toBe(true);
    expect(listeners.size).toBe(0);
    expect(link.hostedAgent).toBeNull();
    expect(link.sendRequest('x')).toBe(false);
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
  });
});

const MSI: Manifest = {
  executables: [],
  endpoints: [{ id: 'mac-bridge', protocol: 'ws' }],
  video: [],
  mcp_ingress: { url: 'http://127.0.0.1:1/mcp', mcp_stdio: '/msi/bridge' },
  features: { web_fetch: false, open_url: false, file_read: false },
};
const MAC: Manifest = {
  executables: ['opencode', 'antigravity', 'pi'].map((id) => ({ id, kind: 'stdio-lines' as const })),
  endpoints: [
    { id: 'fluidvoice-stt', protocol: 'http' },
    { id: 'kokoro-tts', protocol: 'http' },
  ],
  video: [],
  mcp_ingress: { url: 'http://127.0.0.1:2/mcp', mcp_stdio: '/mac/bridge' },
  features: { web_fetch: false, open_url: false, file_read: false },
};

async function twoBridges(
  primaryManifest: Manifest = MSI,
  stored?: MinimalBridgePrefs,
  more: Partial<AgentLinkOptions> = {},
  setupRemote?: (remote: Bridge) => void,
) {
  const primary = new Bridge();
  primary.manifest = primaryManifest;
  const remotes: Bridge[] = [];
  const storage = memoryStorage();
  if (stored) await storage.put('prefs', 'prefs', stored);
  let made = 0;
  const link = createMinimalAgentLink(
    { store: fakeStore().store, getPlayers: () => ({}), listEngines: () => ['simple'], onSay: vi.fn(), onStatus: vi.fn(), ...more, asyncOps: { ...embodied, ...more.asyncOps } },
    {
      openStorage: async () => storage,
      plainConversation: true,
      createTransport: () => {
        if (made++ === 0) return primary;
        const remote = new Bridge();
        remote.manifest = MAC;
        setupRemote?.(remote);
        remotes.push(remote);
        return remote;
      },
    },
  );
  links.push(link);
  link.connect('ws://127.0.0.1:47815/minimal/v1', 'token');
  await vi.waitFor(() => expect(link.state).toBe('connected'));
  const setting = (key: string) => link.bridgeConfig?.settings.find((s) => s.key === key);
  const values = (key: string): string[] => setting(key)?.options.map((o) => o.value) ?? [];
  const idle = (provider: string) =>
    vi.waitFor(() => expect(link.hostedAgent).toMatchObject({ status: 'idle', provider_id: provider }));
  return { primary, remotes, link, storage, setting, values, idle };
}

/** The `?tag=` the agent was given for the page's MCP server, and the server's address. */
function mcpServerOf(bridge: Bridge): { url: string; tag: string } {
  const opened = bridge.agent.received.find((m) => m.method === 'session/new' || m.method === 'session/load');
  const [server] = (opened!.params as { mcpServers: Array<{ url: string }> }).mcpServers;
  return { url: server.url, tag: new URL(server.url).searchParams.get('tag')! };
}

describe('the agents and voices of a second bridge', () => {
  it('come with its switch, speak with the room through it, and go with it', async () => {
    const { primary, remotes, link, storage, setting, values, idle } = await twoBridges();
    expect(link.providers.providers).toEqual([]);
    expect(setting('remote.mac-bridge')).toMatchObject({ label: 'Bridge: mac-bridge', value: 'off' });
    expect(values('stt')).toEqual(['off', 'deepgram:mac-bridge', 'openai-realtime:mac-bridge']);

    expect(link.setBridgeSetting('remote.mac-bridge', 'on')).toBe(true);
    await idle('mac-bridge/opencode');
    expect(link.providers.providers.map((p) => p.id)).toEqual(['mac-bridge/opencode', 'mac-bridge/antigravity', 'mac-bridge/pi']);
    expect(setting('remote.mac-bridge')?.value).toBe('on');
    expect(values('stt')).toEqual(['off', 'openai-batch:mac-bridge/fluidvoice-stt']);
    expect(values('tts')).toContain('openai-http:mac-bridge/kokoro-tts');
    expect(link.bridgeConfig?.facts.find((f) => f.label === 'Bridges')?.value).toBe('mac-bridge (connected)');
    expect((await storage.get('prefs', 'prefs'))?.remotes).toEqual([{ id: 'mac-bridge', kind: 'tunneled', endpoint_id: 'mac-bridge', token: '' }]);
    expect(link.setBridgeSetting('stt', 'openai-batch:mac-bridge/fluidvoice-stt')).toBe(true);
    expect(link.canListen).toBe(true);

    const mac = remotes[0];
    const server = mcpServerOf(mac);
    expect(server.url.startsWith('http://127.0.0.1:2/mcp?')).toBe(true);
    let call = 0;
    const mcp = async (method: string, params: Record<string, unknown>) => {
      const id = ++call;
      mac.say({ type: 'mcp.request', session_id: 'r1', call_id: id, payload: { jsonrpc: '2.0', id, method, params } });
      return vi.waitFor(() => {
        const frame = mac.sent.find((f) => f.type === 'mcp.response' && f.call_id === id);
        if (frame?.type !== 'mcp.response') throw new Error('no answer yet');
        return (frame.payload as { result: { isError?: boolean; tools?: Array<{ name: string }> } }).result;
      });
    };
    mac.say({ type: 'mcp.session_open', session_id: 'r1', tag: server.tag });
    await mcp('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'opencode' } });
    expect((await mcp('tools/list', {})).tools?.map((t) => t.name)).toContain('panel_help');
    expect((await mcp('tools/call', { name: 'panel_help', arguments: {} })).isError).toBeFalsy();
    expect((await mcp('tools/call', { name: 'world_get', arguments: {} })).isError).toBeFalsy();
    expect(primary.sent.some((f) => f.type === 'mcp.response')).toBe(false);

    expect(link.setBridgeSetting('remote.mac-bridge', 'off')).toBe(true);
    await vi.waitFor(() => expect(link.providers.providers).toEqual([]));
    expect(link.hostedAgent).toBeNull();
    expect(link.canListen).toBe(false);
    await vi.waitFor(async () => expect((await storage.get('prefs', 'prefs'))?.remotes).toEqual([]));
  });

  const chosen: MinimalBridgePrefs = {
    version: 1,
    video: {},
    auto_approve: false,
    lend: false,
    agent: 'mac-bridge/pi',
    remotes: [{ id: 'mac-bridge', kind: 'tunneled', endpoint_id: 'mac-bridge', token: '' }],
  };

  it('takes the chosen agent once its bridge is there, in place of a local one', async () => {
    const local: Manifest = { ...MSI, executables: [{ id: 'claude', kind: 'stdio-lines' }] };
    const { primary, storage, idle } = await twoBridges(local, chosen);
    await idle('mac-bridge/pi');
    await vi.waitFor(() => expect(primary.agents).toHaveLength(0));
    expect((await storage.get('prefs', 'prefs'))?.agent).toBe('mac-bridge/pi');
  });

  it('goes on with the same process after the second bridge was away', async () => {
    const { remotes, link, idle } = await twoBridges(MSI, chosen);
    await idle('mac-bridge/pi');
    const mac = remotes[0];
    const agent = mac.agent;
    expect(link.sendRequest('first')).toBe(true);
    await vi.waitFor(() => expect(agent.prompt?.text).toContain('first'));
    mac.disconnect();
    await vi.waitFor(() => expect(link.providers.providers).toEqual([]));
    link.sendRequest('second');
    mac.connect();
    await vi.waitFor(() => expect(link.providers.active).toBe('mac-bridge/pi'));
    agent.finish();
    await vi.waitFor(() => expect(agent.prompt?.text).toContain('second'));
    expect(mac.agents).toEqual([agent]);
  });

  it('probes federated voice offers once the remote bridge connects', async () => {
    const personaFrames: BridgeFrame[] = [];
    const withVoice: MinimalBridgePrefs = {
      ...chosen,
      tts: { protocol: 'openai-http', source: 'mac-bridge/kokoro-tts' },
    };
    const { idle } = await twoBridges(
      MSI,
      withVoice,
      { onPersona: (frame) => personaFrames.push(frame as unknown as BridgeFrame) },
      (remote) => {
        const base = remote.request.bind(remote);
        remote.request = <T extends RequestType>(frame: RequestBody<T>) => {
          const asked = frame as unknown as { type: string; id?: string; path_suffix?: string };
          if (asked.type === 'http.request' && asked.id === 'kokoro-tts' && asked.path_suffix === 'voices') {
            return Promise.resolve({
              type: 'http.response',
              req_id: 0,
              ok: true,
              status: 200,
              body_b64: btoa(JSON.stringify({ voices: ['af_heart', 'am_fenrir', 'am_onyx'] })),
            } as never);
          }
          return base(frame);
        };
      },
    );
    await idle('mac-bridge/pi');
    await vi.waitFor(() => {
      const offerFrames = personaFrames.filter((f) => (f as unknown as { type: string }).type === 'persona.offers') as unknown as Array<{
        offers: { voices: Array<{ id: string; voices: string[] }> };
      }>;
      const voices = offerFrames.flatMap((f) => f.offers.voices.flatMap((v) => v.voices));
      expect(voices).toContain('am_fenrir');
      expect(voices).toContain('am_onyx');
    });
  });

  it('auto-offers extra federated tts endpoints without toggling voice.*', async () => {
    const personaFrames: BridgeFrame[] = [];
    const withVoice: MinimalBridgePrefs = {
      ...chosen,
      tts: { protocol: 'openai-http', source: 'mac-bridge/kokoro-tts' },
    };
    const { idle } = await twoBridges(
      MSI,
      withVoice,
      { onPersona: (frame) => personaFrames.push(frame as unknown as BridgeFrame) },
      (remote) => {
        remote.manifest = {
          ...MAC,
          endpoints: [
            { id: 'fluidvoice-stt', protocol: 'http', provides: ['stt'] },
            { id: 'kokoro-tts', protocol: 'http', provides: ['tts'] },
            { id: 'guppi-tts', protocol: 'http', provides: ['tts'] },
          ],
        };
        const base = remote.request.bind(remote);
        remote.request = <T extends RequestType>(frame: RequestBody<T>) => {
          const asked = frame as unknown as { type: string; id?: string; path_suffix?: string };
          if (asked.type === 'http.request' && asked.path_suffix === 'voices') {
            const voices = asked.id === 'guppi-tts' ? ['guppi'] : ['bm_lewis'];
            return Promise.resolve({
              type: 'http.response',
              req_id: 0,
              ok: true,
              status: 200,
              body_b64: btoa(JSON.stringify({ voices })),
            } as never);
          }
          return base(frame);
        };
      },
    );
    await idle('mac-bridge/pi');
    await vi.waitFor(() => {
      const offerFrames = personaFrames.filter((f) => (f as unknown as { type: string }).type === 'persona.offers') as unknown as Array<{
        offers: { voices: Array<{ id: string; name: string; voices: string[] }> };
      }>;
      const latest = offerFrames.at(-1);
      const found = latest?.offers.voices.find((v) => v.name === 'mac-bridge/guppi-tts');
      expect(found?.voices).toEqual(['guppi']);
    });
  });
});

describe('T3 Code threads', () => {
  const answer = (result: unknown) => ({
    type: 'http.response',
    req_id: 0,
    ok: true,
    status: 200,
    headers: [{ name: 'content-type', value: 'application/json' }],
    body_b64: btoa(JSON.stringify({ jsonrpc: '2.0', id: 0, result })),
  });

  it('wakes the agent that asked, through the bridge’s endpoint for T3 Code', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const thread: FakeThread = { status: 'running' };
      const manifest: Manifest = { ...FULL, endpoints: [{ id: 't3', protocol: 'http' }] };
      const { bridge, link, agent, mcp, prefs } = await setup({}, manifest);
      const request = bridge.request.bind(bridge);
      vi.spyOn(bridge, 'request').mockImplementation((frame) => {
        const asked = frame as unknown as { type: string; id?: string; body_b64?: string };
        if (asked.type !== 'http.request' || asked.id !== 't3') return request(frame);
        const { method } = JSON.parse(atob(asked.body_b64!)) as { method: string };
        const result = method === 'tools/call' ? { content: [{ type: 'text', text: threadReply(thread) }] } : {};
        return Promise.resolve(answer(result) as never);
      });

      const fake = await agent();
      link.sendRequest('start on the door');
      await vi.waitFor(() => expect(fake.prompt).not.toBeNull());
      expect(fake.prompt!.text).toContain('call thread_watch');
      const opened = fake.received.find((m) => m.method === 'session/new')!.params as { mcpServers: Array<{ url: string }> };
      const tag = new URL(opened.mcpServers[0]!.url).searchParams.get('tag')!;
      bridge.say({ type: 'mcp.session_open', session_id: 's1', tag });
      await mcp('s1', 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'hosted' } });
      expect((await mcp('s1', 'tools/list')).tools!.map((t) => t.name)).toContain('thread_watch');
      const watched = await mcp('s1', 'tools/call', { name: 'thread_watch', arguments: { thread_id: 'a' } });
      expect(watched.content![0]!.text).toContain('"now":"working"');
      fake.finish();
      await vi.waitFor(async () => expect((await prefs())?.thread_watches).toHaveLength(1));

      thread.status = 'completed';
      thread.said = 'Shall I open a pull request?';
      await vi.advanceTimersByTimeAsync(POLL_MS);
      await vi.waitFor(() => expect(fake.prompt).not.toBeNull());
      expect(fake.prompt!.text).toContain('Shall I open a pull request?');
      expect(fake.prompt!.text).toContain('This is not from the player');
      expect(link.chat.find((m) => m.event === 'T3 Code')?.text).toContain('finished its turn');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { id: 'pirate' },
    { id: ASSISTANT_ID },
  ])('offers watching to every persona the page hosts ($id)', async ({ id }) => {
    const onPersona = vi.fn();
    const manifest: Manifest = { ...FULL, endpoints: [{ id: 't3', protocol: 'http' }] };
    const { bridge, link, agent, mcp } = await setup({ onPersona }, manifest);
    await agent();
    const persona = { id, rev: 1, name: 'Pirate', instructions: 'Say arr.', agent: { owner: 'self' as const, offer: 'claude' }, room_tools: [], mcp: [] };
    link.sendPersona({ type: 'persona.people', self: 'me' });
    link.sendPersona({ type: 'persona.ask', persona, for_friend: false });
    type Frame = { type: string; prompt?: { id: number } | null; running?: Array<{ convo?: string }> };
    const last = (type: string) => onPersona.mock.calls.map(([f]) => f as Frame).filter((f) => f.type === type).at(-1);
    await vi.waitFor(() => expect(last('persona.prompt')?.prompt).toBeTruthy());
    link.sendPersona({ type: 'persona.answer', id: last('persona.prompt')!.prompt!.id, allow: true, session: true });
    await vi.waitFor(() => expect(last('persona.state')?.running?.[0]?.convo).toBeDefined());
    link.sendRequest('ahoy');
    await vi.waitFor(() => expect(bridge.agent.prompt).not.toBeNull());
    expect(bridge.agent.prompt!.text.includes('call thread_watch')).toBe(true);
    const opened = bridge.agent.received.find((m) => m.method === 'session/new')!.params as { mcpServers: Array<{ url: string }> };
    bridge.say({ type: 'mcp.session_open', session_id: 'p1', tag: new URL(opened.mcpServers[0]!.url).searchParams.get('tag')! });
    await mcp('p1', 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'hosted' } });
    const names = (await mcp('p1', 'tools/list')).tools!.map((t) => t.name);
    expect(names.includes('thread_watch')).toBe(true);
  });
});
