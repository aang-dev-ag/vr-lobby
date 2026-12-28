import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOSE_BAD_TOKEN,
  CLOSE_REPLACED,
  DEFAULT_BRIDGE_URL,
  MAX_SPEECH_B64_CHARS,
  createAgentLink,
  loadAgentPairing,
  parseAgentFragment,
  parseAgentPairing,
  saveAgentPairing,
  stripAgentFragment,
  type AgentLinkOptions,
} from './agentLink';
import {
  DEFAULT_PHYSICS,
  WorldError,
  type EntitySpec,
  type PhysicsConfig,
  type WorldChange,
  type WorldEntity,
  type WorldStore,
} from './types';

const URL_ = 'ws://127.0.0.1:47810/page';

/** Just enough of a store: entities by id, and changes reported to listeners. */
function fakeStore() {
  const entities = new Map<string, WorldEntity>();
  const listeners = new Set<(change: WorldChange) => void>();
  let physics: PhysicsConfig = DEFAULT_PHYSICS;
  const notify = (change: WorldChange): void => listeners.forEach((l) => l(change));
  const store = {
    localPeerId: 0,
    get physics() {
      return physics;
    },
    get size() {
      return entities.size;
    },
    entities: () => entities.values(),
    spawn(spec: EntitySpec) {
      const id = spec.id ?? 'box-1';
      if (entities.has(id)) throw new WorldError('exists', `entity "${id}" already exists`);
      const entity: WorldEntity = { pos: [0, 0, 0], rot: [0, 0, 0, 1], ...spec, id, nid: 1, creator: 0, owner: 0 };
      entities.set(id, entity);
      notify({ kind: 'spawn', entity, remote: false });
      return entity;
    },
    update(id: string, patch: object) {
      const entity = entities.get(id);
      if (!entity) throw new WorldError('not_found', `no entity "${id}"`);
      Object.assign(entity, patch);
      notify({ kind: 'update', entity, patch, remote: false });
      return entity;
    },
    remove(id: string) {
      const entity = entities.get(id);
      if (!entity) return false;
      entities.delete(id);
      notify({ kind: 'remove', entity, remote: false });
      return true;
    },
    clear: () => entities.clear(),
    setPhysics(next: PhysicsConfig) {
      physics = next;
      notify({ kind: 'physics', physics, remote: false });
    },
    subscribe(listener: (change: WorldChange) => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return { store: store as unknown as WorldStore, notify, listeners };
}

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  sent: unknown[] = [];
  closed = false;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  /** The bridge accepts: its first frame is the agent count. */
  accept(agents = 0): void {
    this.readyState = 1;
    this.receive({ event: 'agents', count: agents });
  }

  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  }

  end(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }
}

const last = (): FakeSocket => FakeSocket.all[FakeSocket.all.length - 1]!;

function setup(overrides: Partial<AgentLinkOptions> = {}) {
  const world = fakeStore();
  const onSay = vi.fn();
  const onStatus = vi.fn();
  const link = createAgentLink({
    store: world.store,
    getPlayers: () => [{ peer_id: 0 }],
    listEngines: () => ['none', 'simple'],
    onSay,
    onStatus,
    WebSocket: FakeSocket,
    ...overrides,
  });
  return { ...world, link, onSay, onStatus };
}

function connected(overrides: Partial<AgentLinkOptions> = {}) {
  const ctx = setup(overrides);
  ctx.link.connect(URL_, 'secret');
  last().accept(1);
  const socket = last();
  /** Runs an op and gives back its reply. */
  const op = (name: string, args: object = {}): unknown => {
    socket.receive({ id: 7, op: name, args });
    return socket.sent.find((m) => (m as { id?: number }).id === 7);
  };
  return { ...ctx, socket, op };
}

beforeEach(() => {
  FakeSocket.all = [];
  vi.useFakeTimers();
});
afterEach(() => void vi.useRealTimers());

describe('connecting', () => {
  it('opens nothing until asked, then presents the token', () => {
    const { link, onStatus } = setup();
    expect(FakeSocket.all).toHaveLength(0);
    link.connect(URL_, ' secret ');
    expect(last().url).toBe(`${URL_}?token=secret`);
    expect(onStatus.mock.calls).toEqual([['connecting', 0]]);
    last().accept(2);
    expect(onStatus).toHaveBeenLastCalledWith('connected', 2);
    last().receive({ event: 'agents', count: 1 });
    expect(onStatus).toHaveBeenLastCalledWith('connected', 1);
  });

  it('retries with growing pauses while the bridge is not there, and starts over once it was', () => {
    const { link } = setup();
    link.connect(URL_, 't');
    for (const wait of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
      const before = FakeSocket.all.length;
      last().end();
      expect(link.state).toBe('unreachable');
      vi.advanceTimersByTime(wait - 1);
      expect(FakeSocket.all).toHaveLength(before);
      vi.advanceTimersByTime(1);
      expect(FakeSocket.all).toHaveLength(before + 1);
    }
    last().accept();
    last().end();
    expect(link.state).toBe('connecting');
    vi.advanceTimersByTime(1000);
    last().accept();
    expect(link.state).toBe('connected');
  });

  it.each([
    [CLOSE_BAD_TOKEN, 'unauthorized'],
    [CLOSE_REPLACED, 'off'],
  ])('does not retry after close code %i', (code, state) => {
    const { link } = setup();
    link.connect(URL_, 't');
    last().end(code);
    expect(link.state).toBe(state);
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('stays off after disconnect and dispose', () => {
    const { link, listeners } = setup();
    link.connect(URL_, 't');
    last().end();
    link.disconnect();
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(link.state).toBe('off');
    link.connect(URL_, 't');
    link.dispose();
    expect(last().closed).toBe(true);
    expect(listeners.size).toBe(0);
    link.connect(URL_, 't');
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('reports an address no socket can be opened to, without retrying', () => {
    const { link } = setup();
    link.connect('not an address', 't');
    expect(link.state).toBe('unreachable');
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.all).toHaveLength(0);
  });
});

describe('ops', () => {
  it('spawns, updates, removes and clears through the store', () => {
    const { op, store, socket } = connected();
    expect(op('spawn', { spec: { id: 'ball', pos: [0, 1, 0] } })).toMatchObject({ ok: true, result: { entity: { id: 'ball', nid: 1 } } });
    socket.sent = [];
    expect(op('update', { id: 'ball', patch: { pos: [1, 1, 0] } })).toMatchObject({ ok: true, result: { entity: { pos: [1, 1, 0] } } });
    socket.sent = [];
    expect(op('remove', { id: 'ball' })).toEqual({ id: 7, ok: true, result: { removed: 'ball' } });
    store.spawn({ id: 'a' });
    store.spawn({ id: 'b' });
    socket.sent = [];
    expect(op('clear')).toEqual({ id: 7, ok: true, result: { removed: 2 } });
    expect(store.size).toBe(0);
  });

  it('answers get with the whole room', () => {
    const { op, store } = connected();
    store.spawn({ id: 'a' });
    expect(op('get')).toMatchObject({
      ok: true,
      result: { local_peer_id: 0, entities: [{ id: 'a' }], physics: DEFAULT_PHYSICS, engines: ['none', 'simple'], players: [{ peer_id: 0 }] },
    });
  });

  it('sets the physics', () => {
    const { op, store } = connected();
    const physics = { engine: 'none', gravity: [0, 0, 0] };
    expect(op('set_physics', { physics })).toEqual({ id: 7, ok: true, result: { physics } });
    expect(store.physics.engine).toBe('none');
  });

  it('shows what the agent says', () => {
    const { op, onSay, socket } = connected();
    expect(op('say', { text: 'done' })).toMatchObject({ ok: true });
    expect(onSay).toHaveBeenCalledWith('done', undefined);
    socket.sent = [];
    expect(op('say', { text: 'x'.repeat(501) })).toMatchObject({ ok: false, error: { code: 'invalid' } });
    expect(onSay).toHaveBeenCalledTimes(1);
  });

  it('says who said it, and reads the list of agents and the conversation from the bridge', () => {
    const onAgents = vi.fn();
    const onChat = vi.fn();
    const seen: unknown[] = [];
    const made: { link?: { agentList: readonly unknown[] } } = {};
    const { link, op, onSay, socket } = connected({
      onAgents,
      onChat,
      // What a status callback reads has to be of one piece with the status.
      onStatus: () => seen.push(made.link?.agentList.length),
    });
    made.link = link;
    expect(link.agentList).toEqual([]);
    const agents = [
      { id: 'a1', name: 'Agent 1', client: 'claude-code', listening: true },
      { id: 'a2', name: 'Builder', listening: false },
    ];
    socket.receive({ event: 'agents', count: 2, agents: [...agents, { id: 'a2', name: 'twice' }, { name: 'no id' }, 7] });
    expect(link.agentList).toEqual(agents);
    expect(onAgents).toHaveBeenLastCalledWith(agents);
    expect(seen.at(-1)).toBe(2);
    socket.receive({ event: 'agents', count: 2, agents });
    expect(onAgents).toHaveBeenCalledTimes(1);

    op('say', { text: 'done', agent: { id: 'a2', name: 'Builder' } });
    expect(onSay).toHaveBeenLastCalledWith('done', { id: 'a2', name: 'Builder' });

    const asked = { id: 1, at_ms: 5, from: 'player', text: 'a ball', agent: { id: 'a2', name: 'Builder' } };
    socket.receive({ event: 'chat_history', messages: [asked, { id: 'x' }, null] });
    expect(link.chat).toEqual([asked]);
    socket.receive({ event: 'chat', message: { ...asked, taken_by: { id: 'a2', name: 'Builder' } } });
    socket.receive({ event: 'chat', message: { id: 2, at_ms: 6, from: 'agent', text: 'Here.', agent: { id: 'a2', name: 'Builder' } } });
    expect(link.chat.map((m) => [m.id, m.taken_by?.id])).toEqual([[1, 'a2'], [2, undefined]]);
    expect(onChat).toHaveBeenCalledTimes(3);

    // The bridge went away: nobody to choose from, but what was said can still be read.
    socket.end();
    expect(link.agentList).toEqual([]);
    expect(link.chat).toHaveLength(2);
  });

  it('addresses a typed and a spoken request to the chosen agent', () => {
    const { link, socket } = connected();
    socket.sent = [];
    link.sendRequest('a ball', { to: 'a2' });
    link.sendRequest('anyone');
    link.sendSpeech('UklGRg==', { to: 'a2' });
    expect(socket.sent).toMatchObject([
      { event: 'request', request: { text: 'a ball', to: 'a2' } },
      { event: 'request', request: { text: 'anyone' } },
      { event: 'speech', audio_b64: 'UklGRg==', to: 'a2' },
    ]);
    expect((socket.sent[1] as { request: object }).request).not.toHaveProperty('to');
  });

  it('passes on what a rule set wakes an agent with, and only while it is connected', () => {
    const { link, socket } = connected();
    socket.sent = [];
    expect(link.sendWake(' your turn ', { rules: 'oxo', convo: 'c2' })).toBe(true);
    expect(link.sendWake('your turn', { rules: 'oxo', to: 'a1' })).toBe(true);
    expect(link.sendWake('  ', { rules: 'oxo' })).toBe(false);
    expect(socket.sent).toMatchObject([
      { event: 'wake', wake: { text: 'your turn', rules: 'oxo', convo: 'c2', peer_id: 0 } },
      { event: 'wake', wake: { text: 'your turn', rules: 'oxo', to: 'a1' } },
    ]);
    link.disconnect();
    expect(link.sendWake('your turn', { rules: 'oxo' })).toBe(false);
  });

  it('passes a WorldError on word for word', () => {
    const { op, store } = connected();
    store.spawn({ id: 'ball' });
    expect(op('spawn', { spec: { id: 'ball' } })).toEqual({
      id: 7,
      ok: false,
      error: { code: 'exists', message: 'entity "ball" already exists' },
    });
  });

  it.each([
    ['remove', { id: 'ghost' }, 'not_found'],
    ['spawn', {}, 'invalid'],
    ['update', { id: 'a', patch: null }, 'invalid'],
    ['set_physics', {}, 'invalid'],
    ['dance', {}, 'unknown_op'],
  ])('refuses %s %j as %s', (name, args, code) => {
    expect(connected().op(name, args)).toMatchObject({ ok: false, error: { code } });
  });

  it('answers even when something in the page breaks', () => {
    const { op } = connected({
      getPlayers: () => {
        throw new Error('no avatar yet');
      },
    });
    expect(op('get')).toEqual({ id: 7, ok: false, error: { code: 'internal', message: 'no avatar yet' } });
  });

  it('ignores frames it cannot read', () => {
    const { socket, link } = connected();
    socket.onmessage?.({ data: '{' } as MessageEvent);
    socket.onmessage?.({ data: new ArrayBuffer(4) } as MessageEvent);
    socket.receive([1]);
    socket.receive({ event: 'later' });
    expect(socket.sent).toEqual([]);
    expect(link.state).toBe('connected');
  });
});

describe('world notices', () => {
  it('says what happened and whose side it came from', () => {
    const { op, store, notify, socket } = connected();
    op('spawn', { spec: { id: 'ball' } });
    const ball = [...store.entities()][0]!;
    store.remove('ball');
    notify({ kind: 'event', event: { name: 'grab', id: 'ball' }, remote: true });
    notify({ kind: 'reset', remote: true });
    expect(socket.sent.filter((m) => 'event' in (m as object))).toEqual([
      { event: 'world', change: { kind: 'spawn', source: 'agent', entity: ball } },
      { event: 'world', change: { kind: 'remove', source: 'local', id: 'ball' } },
      { event: 'world', change: { kind: 'event', source: 'friend', event: { name: 'grab', id: 'ball' } } },
      { event: 'world', change: { kind: 'reset', source: 'friend' } },
    ]);
  });

  it('leaves out motion, and everything while the connection is behind or down', () => {
    const { store, notify, socket } = connected();
    const entity = store.spawn({ id: 'ball' });
    socket.sent = [];
    store.update('ball', { pos: [0, 2, 0] });
    notify({ kind: 'owner', entity, previous: 1 });
    socket.bufferedAmount = 2 * 1024 * 1024;
    notify({ kind: 'reset', remote: true });
    socket.bufferedAmount = 0;
    socket.end();
    notify({ kind: 'reset', remote: true });
    expect(socket.sent).toEqual([]);
  });
});

describe('player requests', () => {
  it('sends the text with its context', () => {
    const { link, socket } = connected();
    vi.setSystemTime(1000);
    const head = { pos: [0, 1.6, 0.8] as [number, number, number], rot: [0, 0, 0, 1] as [number, number, number, number] };
    expect(link.sendRequest('  make this blue ', { pointing_at: 'ball', head })).toBe(true);
    expect(socket.sent).toEqual([
      { event: 'request', request: { text: 'make this blue', peer_id: 0, at_ms: 1000, pointing_at: 'ball', head } },
    ]);
    expect(link.sendRequest('   ')).toBe(false);
  });

  it('holds requests made before the bridge answers, and refuses them when off', () => {
    const { link } = setup();
    expect(link.sendRequest('a ball')).toBe(false);
    link.connect(URL_, 't');
    for (let i = 0; i < 10; i++) expect(link.sendRequest(`r${i}`)).toBe(true);
    expect(link.sendRequest('one too many')).toBe(false);
    last().end();
    vi.advanceTimersByTime(1000);
    last().accept();
    expect(last().sent).toHaveLength(10);
    expect(last().sent[0]).toMatchObject({ event: 'request', request: { text: 'r0' } });
  });
});

describe('speech', () => {
  it('sends a recording with its context, and only while connected', () => {
    const { link, socket } = connected();
    vi.setSystemTime(1000);
    expect(link.sendSpeech('UklGRg==', { pointing_at: 'ball' })).toBe(true);
    expect(socket.sent).toEqual([{ event: 'speech', audio_b64: 'UklGRg==', peer_id: 0, at_ms: 1000, pointing_at: 'ball' }]);
    expect(link.sendSpeech('')).toBe(false);
    expect(link.sendSpeech('A'.repeat(MAX_SPEECH_B64_CHARS + 1))).toBe(false);
    socket.end();
    expect(link.sendSpeech('UklGRg==')).toBe(false);
    vi.advanceTimersByTime(1000);
    last().accept();
    expect(last().sent).toEqual([]);
  });

  it('passes on what the bridge heard, or why it heard nothing', () => {
    const onTranscript = vi.fn();
    const { socket } = connected({ onTranscript });
    socket.receive({ event: 'transcript', text: 'a red ball' });
    socket.receive({ event: 'transcript', error: { code: 'stt_not_configured', message: 'set it up' } });
    socket.receive({ event: 'transcript' });
    expect(onTranscript.mock.calls).toEqual([
      [{ text: 'a red ball' }],
      [{ error: { code: 'stt_not_configured', message: 'set it up' } }],
    ]);
  });
});

describe('screenshots', () => {
  const shot = { mime: 'image/jpeg' as const, data_b64: '/9j/', width: 768, height: 576, view: 'player' as const };
  const flush = () => vi.advanceTimersByTimeAsync(0);

  it('answers with the picture once it is there', async () => {
    const takeScreenshot = vi.fn(async () => shot);
    const { op, socket } = connected({ takeScreenshot });
    expect(op('screenshot')).toBeUndefined();
    await flush();
    expect(socket.sent).toEqual([{ id: 7, ok: true, result: shot }]);
    // With the op's arguments, which say which puppet the view `puppet` is from.
    expect(takeScreenshot).toHaveBeenCalledWith('player', 768, {});
  });

  it.each([{ view: 'desktop' }, { width: 255 }, { width: 1025 }, { width: 300.5 }, { width: '512' }])('refuses %j', async (args) => {
    const takeScreenshot = vi.fn(async () => shot);
    const { op, socket } = connected({ takeScreenshot });
    op('screenshot', args);
    await flush();
    expect(socket.sent).toMatchObject([{ id: 7, ok: false, error: { code: 'invalid' } }]);
    expect(takeScreenshot).not.toHaveBeenCalled();
  });

  it('takes three a second at most, one at a time, and says when it failed', async () => {
    let fail = (_err: Error): void => {};
    const takeScreenshot = vi.fn(() => new Promise<typeof shot>((_resolve, reject) => (fail = reject)));
    const { op, socket } = connected({ takeScreenshot });
    op('screenshot');
    vi.advanceTimersByTime(1000);
    op('screenshot');
    await flush();
    expect(socket.sent).toMatchObject([{ ok: false, error: { code: 'limit' } }]);
    fail(new Error('no context'));
    await flush();
    expect(socket.sent[1]).toEqual({ id: 7, ok: false, error: { code: 'internal', message: 'no context' } });
    op('screenshot');
    expect(takeScreenshot).toHaveBeenCalledTimes(2);
    fail(new Error('again'));
    await flush();
    op('screenshot');
    await flush();
    expect(socket.sent.at(-1)).toMatchObject({ error: { code: 'limit' } });
    expect(takeScreenshot).toHaveBeenCalledTimes(2);
  });

  it('is an unknown op on a page that cannot draw', () => {
    expect(connected().op('screenshot')).toMatchObject({ ok: false, error: { code: 'unknown_op' } });
  });
});

describe('pairing', () => {
  const token = 'A'.repeat(43);
  const fragment = `#agent=${encodeURIComponent(`${URL_}?token=${token}`)}`;

  it('reads the fragment the bridge prints', () => {
    expect(parseAgentFragment(fragment)).toEqual({ url: URL_, token });
    expect(parseAgentFragment(`#invite=tcABC&${fragment.slice(1)}`)).toEqual({ url: URL_, token });
    expect(parseAgentFragment('#invite=tcABC')).toBeNull();
    expect(parseAgentFragment('')).toBeNull();
  });

  it.each([
    'ws://evil.example/page?token=x',
    'ws://127.0.0.1.evil.example/page?token=x',
    'ws://127.0.0.1@evil.example/page?token=x',
    'https://127.0.0.1/page?token=x',
    `${URL_}?token=`,
    'nonsense',
  ])('refuses %s', (address) => {
    expect(parseAgentFragment(`#agent=${encodeURIComponent(address)}`)).toBeNull();
  });

  it('takes its part out of the fragment and leaves the rest as it was', () => {
    expect(stripAgentFragment(fragment)).toBe('');
    expect(stripAgentFragment(`#invite=tcA%2BB&${fragment.slice(1)}`)).toBe('#invite=tcA%2BB');
    expect(stripAgentFragment('#agents=1')).toBe('#agents=1');
    expect(stripAgentFragment('')).toBe('');
  });

  it('accepts a pasted link, address or bare token', () => {
    expect(parseAgentPairing(` https://example.github.io/vr-lobby/${fragment} `)).toEqual({ url: URL_, token });
    expect(parseAgentPairing(`${URL_}?token=${token}`)).toEqual({ url: URL_, token });
    expect(parseAgentPairing(token)).toEqual({ url: DEFAULT_BRIDGE_URL, token });
    expect(parseAgentPairing('hello')).toBeNull();
  });

  it('survives storage that is empty, broken or unavailable', () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    };
    expect(loadAgentPairing(storage)).toBeNull();
    saveAgentPairing(storage, { url: URL_, token });
    expect(loadAgentPairing(storage)).toEqual({ url: URL_, token });
    data.set([...data.keys()][0]!, '{"url":1}');
    expect(loadAgentPairing(storage)).toBeNull();
    saveAgentPairing(storage, null);
    expect(data.size).toBe(0);
    const blocked = () => {
      throw new Error('blocked');
    };
    const none = { getItem: blocked, setItem: blocked, removeItem: blocked };
    expect(loadAgentPairing(none)).toBeNull();
    expect(() => saveAgentPairing(none, null)).not.toThrow();
  });
});

describe('ops that take a while', () => {
  it('answer when they are done, or with their error', async () => {
    const { op, socket } = connected({
      asyncOps: {
        asset_put: async ({ data_b64 }) => ({ hash: `of ${String(data_b64)}` }),
        asset_list: async () => {
          throw new WorldError('limit', 'too many');
        },
      },
    });
    expect(op('asset_put', { data_b64: 'QQ==' })).toBeUndefined();
    await vi.waitFor(() => expect(socket.sent).toContainEqual({ id: 7, ok: true, result: { hash: 'of QQ==' } }));
    socket.receive({ id: 8, op: 'asset_list', args: {} });
    await vi.waitFor(() =>
      expect(socket.sent).toContainEqual({ id: 8, ok: false, error: { code: 'limit', message: 'too many' } }),
    );
  });

  it('do not answer on another connection, where the id means something else', async () => {
    let finish: (value: unknown) => void = () => {};
    const { op, link, socket } = connected({ asyncOps: { asset_put: () => new Promise((resolve) => (finish = resolve)) } });
    op('asset_put');
    link.disconnect();
    link.connect(URL_, 'secret');
    last().accept(1);
    const before = last().sent.length;
    finish({});
    await vi.advanceTimersByTimeAsync(1);
    expect(last().sent).toHaveLength(before);
    expect(socket.sent.some((m) => (m as { id?: number }).id === 7)).toBe(false);
  });

  it('are not needed for a spawn to be refused over its assets', () => {
    const { op, store } = connected({
      requireAssets: () => {
        throw new WorldError('not_found', 'upload it first');
      },
    });
    expect(op('spawn', { spec: { id: 'a' } })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(store.size).toBe(0);
  });
});

describe('rule set ops', () => {
  const INFO = { name: 'game', kind: 'table' as const, state: 'running' as const, vars: {}, log: [] };

  /** Past what waits for a promise; the timers here are fake. */
  const soon = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  function linked(rules?: AgentLinkOptions['rules']) {
    FakeSocket.all = [];
    const { store } = fakeStore();
    const link = createAgentLink({
      store, ...(rules !== undefined ? { rules } : {}), getPlayers: () => null, listEngines: () => [], onSay: () => undefined, onStatus: () => undefined, WebSocket: FakeSocket,
    });
    link.connect(URL_, 't');
    const socket = FakeSocket.all[0];
    socket.accept();
    return { link, socket };
  }

  it('go to the host, and a script is answered when it runs or has failed', async () => {
    let settle!: { yes: (v: typeof INFO) => void; no: (e: Error) => void };
    const load = vi.fn((args: { script?: unknown }) =>
      args.script ? new Promise<typeof INFO>((yes, no) => (settle = { yes, no })) : INFO,
    );
    const { link, socket } = linked({ load, unload: (name) => name === 'game', list: () => [INFO], friendSets: () => ['theirs'] });
    socket.receive({ id: 1, op: 'rules_load', args: { name: 'game', rules: [] } });
    socket.receive({ id: 2, op: 'rules_list', args: {} });
    socket.receive({ id: 3, op: 'rules_unload', args: { name: 'game' } });
    socket.receive({ id: 4, op: 'rules_unload', args: { name: 'nope' } });
    expect(socket.sent).toEqual([
      { id: 1, ok: true, result: INFO },
      { id: 2, ok: true, result: { sets: [INFO], friend: ['theirs'] } },
      { id: 3, ok: true, result: { unloaded: 'game' } },
      { id: 4, ok: false, error: { code: 'not_found', message: expect.stringContaining('"nope"') } },
    ]);
    socket.sent = [];
    socket.receive({ id: 5, op: 'rules_load', args: { name: 'game', script: 'x' } });
    expect(socket.sent).toEqual([]);
    settle.yes(INFO);
    await soon();
    socket.receive({ id: 6, op: 'rules_load', args: { name: 'game', script: 'x' } });
    settle.no(new WorldError('invalid', 'the script does not run: SyntaxError'));
    await soon();
    expect(socket.sent).toEqual([
      { id: 5, ok: true, result: INFO },
      { id: 6, ok: false, error: { code: 'invalid', message: 'the script does not run: SyntaxError' } },
    ]);
    link.dispose();
  });

  it('are unknown to a page without a host', () => {
    const { link, socket } = linked();
    socket.receive({ id: 1, op: 'rules_list', args: {} });
    expect(socket.sent).toMatchObject([{ id: 1, ok: false, error: { code: 'unknown_op' } }]);
    link.dispose();
  });
});

describe('a hosted agent', () => {
  const AGENT = { name: 'Claude Code', status: 'waiting-permission', permission: { id: 'p1', title: 'Run it', kind: 'execute', detail: [], options: [] } };
  const CHANGE = { label: 'Added the timer widget', changes: [{ kind: 'added', what: 'widget', id: 'timer' }] };

  function hosted(overrides: Partial<AgentLinkOptions> = {}) {
    const on = { onHostedAgent: vi.fn(), onAgentReply: vi.fn(), onAgentChange: vi.fn(), onUi: vi.fn() };
    const s = setup({ ...on, ...overrides });
    s.link.connect(URL_, 't');
    last().accept(1);
    return { ...s, ...on };
  }

  it('is passed on with its panel, its change and what it says', () => {
    const { link, onHostedAgent, onAgentReply, onAgentChange, onUi } = hosted();
    last().receive({ event: 'agent', agent: AGENT });
    last().receive({ event: 'agent_change', change: CHANGE });
    last().receive({ event: 'ui', revision: 3, panel: { version: 1 }, state: { a: 1 }, errors: ['x'] });
    last().receive({ event: 'ui', revision: 3, state: { a: 2 } });
    last().receive({ event: 'agent_reply', turn: 1, text: ' and\u202e so', done: false, thought: true });
    last().receive({ event: 'agent_reply', turn: 1, text: 'Done.', done: true, stop: 'end_turn' });
    expect(link.hostedAgent).toMatchObject(AGENT);
    expect(onHostedAgent).toHaveBeenLastCalledWith(link.hostedAgent);
    expect(link.agentChange).toEqual(CHANGE);
    expect(onAgentChange).toHaveBeenLastCalledWith(link.agentChange);
    expect(onUi.mock.calls[0][0]).toEqual({ revision: 3, panel: { version: 1 }, state: { a: 1 }, errors: ['x'] });
    // Without `panel` the panel stays: the property must not be there at all.
    expect('panel' in onUi.mock.calls[1][0]).toBe(false);
    expect(onAgentReply.mock.calls).toEqual([
      [{ turn: 1, text: ' and so', done: false, thought: true }],
      [{ turn: 1, text: 'Done.', done: true, stop: 'end_turn' }],
    ]);
    last().receive({ event: 'agent_change', change: null });
    expect(link.agentChange).toBeNull();
  });

  it('ignores frames that make no sense', () => {
    const { link, onAgentReply, onUi } = hosted();
    last().receive({ event: 'agent', agent: { name: 'x', status: 'dancing' } });
    last().receive({ event: 'agent_reply', text: 'no turn' });
    last().receive({ event: 'ui', panel: null });
    expect(link.hostedAgent).toBeNull();
    expect(onAgentReply).not.toHaveBeenCalled();
    expect(onUi).not.toHaveBeenCalled();
  });

  it('is gone with the connection, and all of it before any callback', () => {
    const seen: unknown[] = [];
    let ready = false;
    const look = (): void => {
      if (ready) seen.push([link.state, link.agentList.length, link.hostedAgent, link.agentChange]);
    };
    const { link, onHostedAgent, onAgentChange, onUi } = hosted({ onStatus: () => look(), onAgents: look });
    last().receive({ event: 'agents', count: 1, agents: [{ id: 'acp', name: 'Claude Code', listening: true }] });
    last().receive({ event: 'agent', agent: AGENT });
    last().receive({ event: 'agent_change', change: CHANGE });
    last().receive({ event: 'ui', revision: 3, panel: { version: 1 }, state: {} });
    ready = true;
    last().end();
    expect(seen).toEqual([
      ['connecting', 0, null, null],
      ['connecting', 0, null, null],
    ]);
    expect(onHostedAgent).toHaveBeenLastCalledWith(null);
    expect(onAgentChange).toHaveBeenLastCalledWith(null);
    expect(onUi).toHaveBeenLastCalledWith({ revision: 0, panel: null, state: {}, errors: [] });
  });

  it('is also gone when the player turns the link off, and a bridge without one causes no callback', () => {
    const a = hosted();
    last().receive({ event: 'agent', agent: AGENT });
    a.link.disconnect();
    expect(a.link.hostedAgent).toBeNull();
    expect(a.onHostedAgent).toHaveBeenLastCalledWith(null);
    expect(a.onUi).not.toHaveBeenCalled();
    const b = hosted();
    last().end();
    b.link.dispose();
    for (const fn of [b.onHostedAgent, b.onAgentChange, b.onUi, b.onAgentReply]) expect(fn).not.toHaveBeenCalled();
  });

  it('gets what the player does, and only while connected', () => {
    const { link } = hosted();
    const socket = last();
    expect(link.sendUiInput({ revision: 3, widget: 'timer', node: 'start' })).toBe(true);
    link.sendUiInput({ revision: 3, widget: 'p', node: 'loop', value: false });
    link.cancelAgent();
    link.restartAgent();
    link.answerPermission('p1', 'allow');
    link.answerPermission('p1');
    link.resolveChange('undo');
    link.setAutoApprove({ on: true });
    link.setAutoApprove({ on: true, id: 'c1', permissionId: 'p1' });
    link.setAutoApprove({ on: false });
    expect(socket.sent).toEqual([
      { event: 'ui_input', revision: 3, widget: 'timer', node: 'start' },
      { event: 'ui_input', revision: 3, widget: 'p', node: 'loop', value: false },
      { event: 'agent_cancel' },
      { event: 'agent_restart' },
      { event: 'permission_answer', id: 'p1', option_id: 'allow' },
      { event: 'permission_answer', id: 'p1' },
      { event: 'change_action', action: 'undo' },
      { event: 'agent_auto_approve', on: true },
      { event: 'agent_auto_approve', on: true, id: 'c1', permission_id: 'p1' },
      { event: 'agent_auto_approve', on: false },
    ]);
    socket.end();
    expect(link.cancelAgent()).toBe(false);
    expect(link.restartAgent()).toBe(false);
    expect(link.answerPermission('p1', 'allow')).toBe(false);
  });

  it('tracks configured providers and sends provider_select and agent_config', () => {
    const onProviders = vi.fn();
    const { link } = hosted({ onProviders });
    const socket = last();
    socket.receive({
      event: 'providers',
      active: 'oc',
      providers: [
        { id: 'oc', name: 'OpenCode', transport: 'relay' },
        { id: 'pi', name: 'Pi', transport: 'relay' },
      ],
    });
    expect(link.providers.active).toBe('oc');
    expect(link.providers.providers).toHaveLength(2);
    expect(onProviders).toHaveBeenLastCalledWith(link.providers);
    expect(link.selectProvider('pi')).toBe(true);
    expect(link.setAgentConfig('model', 'm2')).toBe(true);
    expect(link.setAgentConfig('effort', 'high')).toBe(true);
    expect(socket.sent).toEqual([
      { event: 'provider_select', id: 'pi' },
      { event: 'agent_config', kind: 'model', value: 'm2' },
      { event: 'agent_config', kind: 'effort', value: 'high' },
    ]);
    socket.end();
    expect(link.providers).toEqual({ active: null, providers: [] });
    expect(link.selectProvider('oc')).toBe(false);
    expect(link.setAgentConfig('effort', 'low')).toBe(false);
  });

  it('gets a picture of its panel, or the reason why not', () => {
    const shot = { mime: 'image/png', data_b64: 'AA==', width: 512, height: 300 };
    const takeUiScreenshot = vi.fn().mockReturnValueOnce(shot).mockReturnValue(null);
    hosted({ takeUiScreenshot });
    last().receive({ id: 1, op: 'ui_screenshot', args: { width: 512 } });
    last().receive({ id: 2, op: 'ui_screenshot', args: {} });
    last().receive({ id: 3, op: 'ui_screenshot', args: { width: 5000 } });
    expect(takeUiScreenshot.mock.calls).toEqual([[512], [768]]);
    expect(last().sent).toMatchObject([
      { id: 1, ok: true, result: shot },
      { id: 2, ok: false, error: { code: 'unavailable' } },
      { id: 3, ok: false, error: { code: 'invalid' } },
    ]);
    hosted();
    last().receive({ id: 1, op: 'ui_screenshot', args: {} });
    expect(last().sent).toMatchObject([{ id: 1, ok: false, error: { code: 'unknown_op' } }]);
  });
});
