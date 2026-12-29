import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOSE_BAD_TOKEN,
  CLOSE_PROTOCOL,
  CLOSE_REPLACED,
  DEFAULT_BRIDGE_URL,
  createAgentLink,
  isCurrentPairing,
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

const URL_ = 'ws://127.0.0.1:47810/v2/page';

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
  hello: unknown = null;
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(
    readonly url: string,
    readonly protocols?: string[],
  ) {
    FakeSocket.all.push(this);
  }

  send(data: string): void {
    const frame = JSON.parse(data) as { type?: string };
    // Said once at the start of every connection; the tests are about what follows.
    if (frame.type === 'sys.hello') this.hello = frame;
    else this.sent.push(frame);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  /** The bridge accepts: it welcomes the page and counts the agents. */
  accept(agents = 0, capabilities: string[] = ['streaming_stt']): void {
    this.readyState = 1;
    this.onopen?.();
    this.receive({ type: 'sys.welcome', protocol_version: 2, server_version: 't', capabilities });
    this.receive({ type: 'acp.agents', count: agents, agents: [] });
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
    socket.receive({ type: 'sys.op', id: 7, op: name, args });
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
  it('opens nothing until asked, then presents the token as a subprotocol and says hello', () => {
    const { link, onStatus } = setup();
    expect(FakeSocket.all).toHaveLength(0);
    link.connect(URL_, ' secret ');
    expect(last().url).toBe(URL_);
    expect(last().protocols).toEqual(['token', 'secret']);
    expect(onStatus.mock.calls).toEqual([['connecting', 0]]);
    last().accept(2);
    expect(last().hello).toMatchObject({ type: 'sys.hello', protocol_version: 2, client_kind: 'web' });
    expect(onStatus).toHaveBeenLastCalledWith('connected', 2);
    last().receive({ type: 'acp.agents', count: 1 });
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
    [CLOSE_PROTOCOL, 'unreachable'],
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
    expect(op('remove', { id: 'ball' })).toEqual({ type: 'sys.result', id: 7, ok: true, result: { removed: 'ball' } });
    store.spawn({ id: 'a' });
    store.spawn({ id: 'b' });
    socket.sent = [];
    expect(op('clear')).toEqual({ type: 'sys.result', id: 7, ok: true, result: { removed: 2 } });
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
    expect(op('set_physics', { physics })).toEqual({ type: 'sys.result', id: 7, ok: true, result: { physics } });
    expect(store.physics.engine).toBe('none');
  });

  it('shows what the agent says', () => {
    const { op, onSay, socket } = connected();
    expect(op('room_caption', { text: 'done' })).toMatchObject({ ok: true });
    expect(onSay).toHaveBeenCalledWith('done', undefined);
    socket.sent = [];
    expect(op('room_caption', { text: 'x'.repeat(501) })).toMatchObject({ ok: false, error: { code: 'invalid' } });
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
    socket.receive({ type: 'acp.agents', count: 2, agents: [...agents, { id: 'a2', name: 'twice' }, { name: 'no id' }, 7] });
    expect(link.agentList).toEqual(agents);
    expect(onAgents).toHaveBeenLastCalledWith(agents);
    expect(seen.at(-1)).toBe(2);
    socket.receive({ type: 'acp.agents', count: 2, agents });
    expect(onAgents).toHaveBeenCalledTimes(1);

    op('room_caption', { text: 'done', agent: { id: 'a2', name: 'Builder' } });
    expect(onSay).toHaveBeenLastCalledWith('done', { id: 'a2', name: 'Builder' });

    const asked = { id: 1, at_ms: 5, from: 'player', text: 'a ball', agent: { id: 'a2', name: 'Builder' } };
    socket.receive({ type: 'acp.chat_history', messages: [asked, { id: 'x' }, null] });
    expect(link.chat).toEqual([asked]);
    socket.receive({ type: 'acp.convo_message', message: { ...asked, taken_by: { id: 'a2', name: 'Builder' } } });
    socket.receive({ type: 'acp.convo_message', message: { id: 2, at_ms: 6, from: 'agent', text: 'Here.', agent: { id: 'a2', name: 'Builder' } } });
    expect(link.chat.map((m) => [m.id, m.taken_by?.id])).toEqual([[1, 'a2'], [2, undefined]]);
    expect(onChat).toHaveBeenCalledTimes(3);

    // The bridge went away: nobody to choose from, but what was said can still be read.
    socket.end();
    expect(link.agentList).toEqual([]);
    expect(link.chat).toHaveLength(2);
  });

  it('tells a typed request from a spoken one and addresses it to the chosen agent', () => {
    const { link, socket } = connected();
    socket.sent = [];
    link.sendRequest('a ball', { to: 'a2' });
    link.sendRequest('anyone');
    link.sendRequest('said aloud', { to: 'a2', source: 'voice' });
    expect(socket.sent).toMatchObject([
      { type: 'acp.request', request: { text: 'a ball', to: 'a2', source: 'typed' } },
      { type: 'acp.request', request: { text: 'anyone' } },
      { type: 'acp.request', request: { text: 'said aloud', to: 'a2', source: 'voice' } },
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
      { type: 'acp.wake', wake: { text: 'your turn', rules: 'oxo', convo: 'c2', peer_id: 0 } },
      { type: 'acp.wake', wake: { text: 'your turn', rules: 'oxo', to: 'a1' } },
    ]);
    link.disconnect();
    expect(link.sendWake('your turn', { rules: 'oxo' })).toBe(false);
  });

  it('passes a WorldError on word for word', () => {
    const { op, store } = connected();
    store.spawn({ id: 'ball' });
    expect(op('spawn', { spec: { id: 'ball' } })).toEqual({
      type: 'sys.result',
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
    expect(op('get')).toEqual({ type: 'sys.result', id: 7, ok: false, error: { code: 'internal', message: 'no avatar yet' } });
  });

  it('ignores frames it cannot read', () => {
    const { socket, link } = connected();
    socket.onmessage?.({ data: '{' } as MessageEvent);
    socket.onmessage?.({ data: new ArrayBuffer(4) } as MessageEvent);
    socket.receive([1]);
    socket.receive({ type: 'sys.later' });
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
    expect(socket.sent.filter((m) => (m as { type: string }).type === 'world.notice')).toEqual([
      { type: 'world.notice', change: { kind: 'spawn', source: 'agent', entity: ball } },
      { type: 'world.notice', change: { kind: 'remove', source: 'local', id: 'ball' } },
      { type: 'world.notice', change: { kind: 'event', source: 'friend', event: { name: 'grab', id: 'ball' } } },
      { type: 'world.notice', change: { kind: 'reset', source: 'friend' } },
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
      { type: 'acp.request', request: { text: 'make this blue', peer_id: 0, at_ms: 1000, source: 'typed', pointing_at: 'ball', head } },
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
    expect(last().sent[0]).toMatchObject({ type: 'acp.request', request: { text: 'r0' } });
  });
});

describe('speech', () => {
  class FakeListen {
    static all: FakeListen[] = [];
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(
      readonly url: string,
      readonly protocols: string[],
    ) {
      FakeListen.all.push(this);
    }
    send(): void {}
    close(): void {}
  }

  it('opens the listen socket of the bridge it is paired with, with the token', () => {
    FakeListen.all = [];
    const { link } = connected({ listenSocket: (url, protocols) => new FakeListen(url, protocols) });
    expect(link.canListen).toBe(true);
    const stream = link.listen();
    expect(FakeListen.all.map((s) => [s.url, s.protocols])).toEqual([['ws://127.0.0.1:47810/v1/listen', ['token', 'secret']]]);
    stream?.cancel();
  });

  it('cannot listen while off, or with a bridge that has no speech-to-text', () => {
    const { link } = setup({ listenSocket: (url, protocols) => new FakeListen(url, protocols) });
    expect(link.listen()).toBeNull();
    link.connect(URL_, 't');
    last().accept(1, []);
    expect(link.canListen).toBe(false);
    expect(link.listen()).toBeNull();
  });
});

describe('an answer of the hosted agent', () => {
  it('is announced as said in its conversation, and as a reply', () => {
    const { socket, onSay, op } = connected();
    op('room_caption', { text: 'working', convo: 'c2' });
    socket.receive({ type: 'acp.convo_reply', convo: 'c2', agent: { id: 'acp', name: 'Claude' }, text: 'Done.' });
    socket.receive({ type: 'acp.convo_reply', convo: 'nonsense', agent: { id: 'acp', name: 'Claude' }, text: 'x' });
    expect(onSay.mock.calls).toEqual([
      ['working', undefined, { convo: 'c2', reply: false }],
      ['Done.', { id: 'acp', name: 'Claude' }, { convo: 'c2', reply: true }],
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
    expect(socket.sent).toEqual([{ type: 'sys.result', id: 7, ok: true, result: shot }]);
    // With the op's arguments, which say which puppet the view `puppet` is from.
    expect(takeScreenshot).toHaveBeenCalledWith('player', 768, {});
  });

  it.each([{ view: 'desktop' }, { width: 255 }, { width: 1025 }, { width: 300.5 }, { width: '512' }])('refuses %j', async (args) => {
    const takeScreenshot = vi.fn(async () => shot);
    const { op, socket } = connected({ takeScreenshot });
    op('screenshot', args);
    await flush();
    expect(socket.sent).toMatchObject([{ type: 'sys.result', id: 7, ok: false, error: { code: 'invalid' } }]);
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
    expect(socket.sent[1]).toEqual({ type: 'sys.result', id: 7, ok: false, error: { code: 'internal', message: 'no context' } });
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

  it('accepts Minimal Bridge /minimal/v1 pairing links over ws and wss on loopback', () => {
    const minimalWs = 'ws://127.0.0.1:47815/minimal/v1';
    const minimalWss = 'wss://127.0.0.1:47815/minimal/v1';
    expect(parseAgentFragment(`#agent=${encodeURIComponent(`${minimalWs}?token=${token}`)}`)).toEqual({ url: minimalWs, token });
    expect(parseAgentFragment(`#agent=${encodeURIComponent(`${minimalWss}?token=${token}`)}`)).toEqual({ url: minimalWss, token });
    expect(isCurrentPairing({ url: minimalWs, token })).toBe(true);
    expect(isCurrentPairing({ url: minimalWss, token })).toBe(true);
    expect(parseAgentFragment(`#agent=${encodeURIComponent(`wss://evil.example/minimal/v1?token=${token}`)}`)).toBeNull();
  });

  it.each([
    'ws://evil.example/v2/page?token=x',
    'ws://127.0.0.1.evil.example/v2/page?token=x',
    'ws://127.0.0.1@evil.example/v2/page?token=x',
    'https://127.0.0.1/v2/page?token=x',
    // Wrong socket path (not /v2/page).
    'ws://127.0.0.1:47810/page?token=x',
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
    saveAgentPairing(storage, { url: 'ws://127.0.0.1:47815/minimal/v1', token });
    expect(loadAgentPairing(storage)).toEqual({ url: 'ws://127.0.0.1:47815/minimal/v1', token });
    // A stored pairing with an unknown path counts as none.
    saveAgentPairing(storage, { url: 'ws://127.0.0.1:47810/page', token });
    expect(loadAgentPairing(storage)).toBeNull();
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
    await vi.waitFor(() => expect(socket.sent).toContainEqual({ type: 'sys.result', id: 7, ok: true, result: { hash: 'of QQ==' } }));
    socket.receive({ type: 'sys.op', id: 8, op: 'asset_list', args: {} });
    await vi.waitFor(() =>
      expect(socket.sent).toContainEqual({ type: 'sys.result', id: 8, ok: false, error: { code: 'limit', message: 'too many' } }),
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
    socket.receive({ type: 'sys.op', id: 1, op: 'rules_load', args: { name: 'game', rules: [] } });
    socket.receive({ type: 'sys.op', id: 2, op: 'rules_list', args: {} });
    socket.receive({ type: 'sys.op', id: 3, op: 'rules_unload', args: { name: 'game' } });
    socket.receive({ type: 'sys.op', id: 4, op: 'rules_unload', args: { name: 'nope' } });
    expect(socket.sent).toEqual([
      { type: 'sys.result', id: 1, ok: true, result: INFO },
      { type: 'sys.result', id: 2, ok: true, result: { sets: [INFO], friend: ['theirs'] } },
      { type: 'sys.result', id: 3, ok: true, result: { unloaded: 'game' } },
      { type: 'sys.result', id: 4, ok: false, error: { code: 'not_found', message: expect.stringContaining('"nope"') } },
    ]);
    socket.sent = [];
    socket.receive({ type: 'sys.op', id: 5, op: 'rules_load', args: { name: 'game', script: 'x' } });
    expect(socket.sent).toEqual([]);
    settle.yes(INFO);
    await soon();
    socket.receive({ type: 'sys.op', id: 6, op: 'rules_load', args: { name: 'game', script: 'x' } });
    settle.no(new WorldError('invalid', 'the script does not run: SyntaxError'));
    await soon();
    expect(socket.sent).toEqual([
      { type: 'sys.result', id: 5, ok: true, result: INFO },
      { type: 'sys.result', id: 6, ok: false, error: { code: 'invalid', message: 'the script does not run: SyntaxError' } },
    ]);
    link.dispose();
  });

  it('are unknown to a page without a host', () => {
    const { link, socket } = linked();
    socket.receive({ type: 'sys.op', id: 1, op: 'rules_list', args: {} });
    expect(socket.sent).toMatchObject([{ type: 'sys.result', id: 1, ok: false, error: { code: 'unknown_op' } }]);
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
    last().receive({ type: 'acp.agent', agent: AGENT });
    last().receive({ type: 'ui.change', change: CHANGE });
    last().receive({ type: 'ui.panel', revision: 3, panel: { version: 1 }, state: { a: 1 }, errors: ['x'] });
    last().receive({ type: 'ui.panel', revision: 3, state: { a: 2 } });
    last().receive({ type: 'acp.reply', turn: 1, text: ' and\u202e so', done: false, thought: true });
    last().receive({ type: 'acp.reply', turn: 1, text: 'Done.', done: true, stop: 'end_turn' });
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
    last().receive({ type: 'ui.change', change: null });
    expect(link.agentChange).toBeNull();
  });

  it('ignores frames that make no sense', () => {
    const { link, onAgentReply, onUi } = hosted();
    last().receive({ type: 'acp.agent', agent: { name: 'x', status: 'dancing' } });
    last().receive({ type: 'acp.reply', text: 'no turn' });
    last().receive({ type: 'ui.panel', panel: null });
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
    last().receive({ type: 'acp.agents', count: 1, agents: [{ id: 'acp', name: 'Claude Code', listening: true }] });
    last().receive({ type: 'acp.agent', agent: AGENT });
    last().receive({ type: 'ui.change', change: CHANGE });
    last().receive({ type: 'ui.panel', revision: 3, panel: { version: 1 }, state: {} });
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
    last().receive({ type: 'acp.agent', agent: AGENT });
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
      { type: 'ui.input', revision: 3, widget: 'timer', node: 'start' },
      { type: 'ui.input', revision: 3, widget: 'p', node: 'loop', value: false },
      { type: 'acp.cancel' },
      { type: 'acp.restart' },
      { type: 'acp.permission_answer', id: 'p1', option_id: 'allow' },
      { type: 'acp.permission_answer', id: 'p1' },
      { type: 'ui.change_action', action: 'undo' },
      { type: 'acp.auto_approve', on: true },
      { type: 'acp.auto_approve', on: true, id: 'c1', permission_id: 'p1' },
      { type: 'acp.auto_approve', on: false },
    ]);
    socket.end();
    expect(link.cancelAgent()).toBe(false);
    expect(link.restartAgent()).toBe(false);
    expect(link.answerPermission('p1', 'allow')).toBe(false);
  });

  it('uses convo_control frames when supported and falls back on older bridges', () => {
    const modern = hosted();
    const s1 = last();
    s1.accept(1, ['streaming_stt', 'convo_control']);
    s1.sent = [];
    expect(modern.link.canControlConvo).toBe(true);
    expect(modern.link.stopConvo('c2')).toBe(true);
    expect(modern.link.stopConvo()).toBe(true);
    expect(modern.link.resumeConvo('c2')).toBe(true);
    expect(modern.link.resumeConvo()).toBe(true);
    expect(s1.sent).toEqual([
      { type: 'acp.cancel', key: 'c2', pause: true },
      { type: 'acp.cancel', pause: true },
      { type: 'acp.resume', key: 'c2' },
      { type: 'acp.resume' },
    ]);
    s1.end();
    expect(modern.link.canControlConvo).toBe(false);
    expect(modern.link.stopConvo('c2')).toBe(false);
    expect(modern.link.resumeConvo('c2')).toBe(false);

    const legacy = hosted();
    const s2 = last();
    s2.receive({
      type: 'acp.sessions',
      sessions: [],
      current: null,
      can: true,
      front: 'c1',
      open: [
        { key: 'c1', id: 's1', title: 'One', state: 'ready' },
        { key: 'c2', id: 's2', title: 'Two', state: 'working' },
      ],
    });
    s2.sent = [];
    expect(legacy.link.canControlConvo).toBe(false);
    expect(legacy.link.stopConvo('c2')).toBe(true);
    expect(legacy.link.resumeConvo('c2', true)).toBe(true);
    expect(legacy.link.resumeConvo('c1', false)).toBe(true);
    expect(s2.sent).toMatchObject([
      { type: 'acp.session_open', key: 'c2' },
      { type: 'acp.cancel' },
      { type: 'acp.session_open', key: 'c2' },
      { type: 'acp.restart' },
      { type: 'acp.request', request: { text: 'Continue where you left off.', source: 'typed' } },
    ]);
  });

  it('tracks configured providers and sends the choice of one and of its settings', () => {
    const onProviders = vi.fn();
    const { link } = hosted({ onProviders });
    const socket = last();
    socket.receive({
      type: 'acp.providers',
      active: 'oc',
      providers: [
        { id: 'oc', name: 'OpenCode', transport: 'endpoint' },
        { id: 'pi', name: 'Pi', transport: 'endpoint' },
      ],
    });
    expect(link.providers.active).toBe('oc');
    expect(link.providers.providers).toHaveLength(2);
    expect(onProviders).toHaveBeenLastCalledWith(link.providers);
    expect(link.selectProvider('pi')).toBe(true);
    expect(link.setAgentConfig('model', 'm2')).toBe(true);
    expect(link.setAgentConfig('effort', 'high')).toBe(true);
    expect(socket.sent).toEqual([
      { type: 'acp.provider_select', id: 'pi' },
      { type: 'acp.config', kind: 'model', value: 'm2' },
      { type: 'acp.config', kind: 'effort', value: 'high' },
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
    last().receive({ type: 'sys.op', id: 1, op: 'ui_screenshot', args: { width: 512 } });
    last().receive({ type: 'sys.op', id: 2, op: 'ui_screenshot', args: {} });
    last().receive({ type: 'sys.op', id: 3, op: 'ui_screenshot', args: { width: 5000 } });
    expect(takeUiScreenshot.mock.calls).toEqual([[512], [768]]);
    expect(last().sent).toMatchObject([
      { type: 'sys.result', id: 1, ok: true, result: shot },
      { type: 'sys.result', id: 2, ok: false, error: { code: 'unavailable' } },
      { type: 'sys.result', id: 3, ok: false, error: { code: 'invalid' } },
    ]);
    hosted();
    last().receive({ type: 'sys.op', id: 1, op: 'ui_screenshot', args: {} });
    expect(last().sent).toMatchObject([{ type: 'sys.result', id: 1, ok: false, error: { code: 'unknown_op' } }]);
  });

  it('says it knows the question about a script only when it can show it, and listens and answers only to a bridge that asks', () => {
    const prompt = { id: 'a'.repeat(32), name: 'extensions/x/y.lua', extension: 'x', origin: 'elsewhere', runtime: 'lua', hash: 'b'.repeat(64), waiting: 0 };
    const answer = { id: prompt.id, hash: prompt.hash, runtime: 'lua', run: true };
    const capabilitiesOf = (socket: FakeSocket): string[] => (socket.hello as { capabilities: string[] }).capabilities;

    // A page without the question says nothing of it, and a frame it does not know does nothing.
    const plain = hosted();
    expect(capabilitiesOf(last())).not.toContain('script_approval');
    last().receive({ type: 'sys.welcome', protocol_version: 2, server_version: 't', capabilities: ['script_approval'] });
    last().receive({ type: 'script.prompt', prompt });
    expect(last().sent).toEqual([]);
    plain.link.disconnect();

    // This page with a bridge from before: it never asks, a frame that claims to is not shown, and no answer leaves.
    const onScriptPrompt = vi.fn();
    const { link } = hosted({ onScriptPrompt });
    const old = last();
    expect(capabilitiesOf(old)).toContain('script_approval');
    old.receive({ type: 'script.prompt', prompt });
    expect(onScriptPrompt).not.toHaveBeenCalledWith(prompt);
    expect(link.answerScript(answer)).toBe(false);
    expect(old.sent).toEqual([]);

    // A bridge that asks: the question is passed on, the answer goes out as one frame, and the question goes with the bridge.
    old.receive({ type: 'sys.welcome', protocol_version: 2, server_version: 't', capabilities: ['script_approval'] });
    old.receive({ type: 'script.prompt', prompt });
    expect(onScriptPrompt).toHaveBeenLastCalledWith(prompt);
    old.receive({ type: 'script.prompt', prompt: null });
    expect(onScriptPrompt).toHaveBeenLastCalledWith(null);
    expect(link.answerScript(answer)).toBe(true);
    expect(old.sent).toEqual([{ type: 'script.answer', answer }]);
    onScriptPrompt.mockClear();
    old.end();
    expect(onScriptPrompt).toHaveBeenCalledWith(null);
    expect(link.answerScript(answer)).toBe(false);
  });

  it('fetches links only when the bridge advertises links capability and settles pending calls on disconnect', async () => {
    const { link } = hosted();
    const socket = last();
    expect(link.canFetchLinks).toBe(false);
    expect(await link.fetchLink('https://example.org', false)).toEqual({ ok: false, error: 'Bridge does not support reading links.' });
    expect(link.openLinkExternal('https://example.org')).toBe(false);

    socket.receive({ type: 'sys.welcome', protocol_version: 2, server_version: '0.2.0', capabilities: ['links'] });
    expect(link.canFetchLinks).toBe(true);
    const first = link.fetchLink('README.md', true);
    const sent = socket.sent.at(-1) as { type: string; id: number; url: string; allow_local: boolean };
    expect(sent).toEqual({ type: 'link.fetch', id: 1, url: 'README.md', allow_local: true });
    socket.receive({ type: 'link.result', id: 1, ok: true, kind: 'markdown', title: 'README', body: '# Hi' });
    expect(await first).toEqual({ ok: true, kind: 'markdown', title: 'README', body: '# Hi' });

    expect(link.openLinkExternal('https://example.org')).toBe(true);
    expect(socket.sent.at(-1)).toEqual({ type: 'link.open', url: 'https://example.org' });

    const dangling = link.fetchLink('https://example.org/slow', false);
    socket.end();
    expect(await dangling).toEqual({ ok: false, error: 'Bridge disconnected.' });
  });
});
