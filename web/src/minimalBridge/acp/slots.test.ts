import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostedAgent } from '../../agentUi/types.ts';
import type { AgentSessions } from '../../world/agentChat.ts';
import type { AgentReply } from '../../world/agentLink.ts';
import type { MinimalStorage } from '../contracts.ts';
import { FakeBridge, memoryStorage, type FakeAgent } from './fake.testhelper.ts';
import { createAcpHost, MAX_INSTANCES, MAX_WAITING, type AcpHostOptions, type MinimalAcpHost } from './slots.ts';

const hosts: MinimalAcpHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose();
});

function page(bridge = new FakeBridge(), storage: MinimalStorage = memoryStorage(), extra: Partial<AcpHostOptions> = {}) {
  const said: string[] = [];
  const replies: AgentReply[] = [];
  const seen: { agent: HostedAgent | null; sessions: AgentSessions | null } = { agent: null, sessions: null };
  const host = createAcpHost({
    transport: bridge,
    storage,
    callbacks: {
      onSay: (text) => said.push(text),
      onHostedAgent: (agent) => (seen.agent = agent),
      onSessions: (sessions) => (seen.sessions = sessions),
      onAgentReply: (reply) => replies.push(reply),
    },
    ...extra,
  });
  hosts.push(host);
  return { bridge, storage, host, said, replies, seen };
}

type Page = ReturnType<typeof page>;

const wait = <T>(check: () => T): Promise<T> => vi.waitFor(check, { interval: 2, timeout: 2000 });
const ready = async (p: Page): Promise<void> => {
  await wait(() => expect(p.host.hostedAgent?.status).toBe('idle'));
};
const prompted = (agent: FakeAgent): Promise<void> => wait(() => expect(agent.prompt).not.toBeNull());

const recipeOf = (id: string, name: string, offer = 'claude') => ({
  id,
  rev: 1,
  name,
  instructions: 'Be brief.',
  agent: { owner: 'me', offer },
  room_tools: [],
  mcp: [],
});

const scout = (version = 'v1') => ({ id: 'scout', version, name: 'Scout', instructions: 'Be brief.', autoApprove: false, recipe: recipeOf('scout', 'Scout') });
const pip = () => ({ id: 'pip', version: 'v1', name: 'Pip', instructions: '', autoApprove: false, recipe: recipeOf('pip', 'Pip', 'codex') });

/** Another instance of Scout, turned to. */
async function another(p: Page): Promise<string> {
  const key = await p.host.openPersona('claude', scout(), true, { fresh: true });
  await ready(p);
  return key;
}

/** A page with one instance of Scout in front, ready. */
async function opened(bridge?: FakeBridge, storage?: MinimalStorage, extra?: Partial<AcpHostOptions>): Promise<Page> {
  const p = page(bridge, storage, extra);
  await p.host.openPersona('claude', scout(), true);
  await ready(p);
  return p;
}

/** As a page does after it was loaded again: whoever stood in the room stands there again. */
async function loaded(bridge: FakeBridge, storage: MinimalStorage): Promise<Page> {
  const p = page(bridge, storage);
  await p.host.attach();
  for (const one of p.host.standing() ?? []) {
    const talk = one.recipe.id === 'pip' ? pip() : scout();
    await p.host.openPersona(one.recipe.agent.offer, talk, one.front, { instance: one.key });
  }
  return p;
}

/** Asks, and waits until the agent has it. */
async function ask(p: Page, text: string): Promise<FakeAgent> {
  const before = p.bridge.agents;
  expect(p.host.prompt(text)).toBe(true);
  return wait(() => {
    const agent = [...p.bridge.agents, ...before].find((a) => a.prompt?.text.includes(text));
    expect(agent).toBeDefined();
    return agent as FakeAgent;
  });
}

async function answer(p: Page, agent: FakeAgent, text = 'Done.'): Promise<void> {
  agent.chunk(text);
  agent.finish();
  await wait(() => expect(p.said).toContain(text));
}

describe('a turn', () => {
  it('shakes hands, gives the room server and streams the answer', async () => {
    const p = await opened();
    const agent = p.bridge.agent;
    const opening = agent.received.find((m) => m.method === 'session/new')?.params as { cwd: string; mcpServers: Array<{ url: string }> };
    expect(opening.cwd).toBe('/work');
    expect(opening.mcpServers[0]?.url).toMatch(/\/mcp\?tag=acp-/);
    const tag = new URL(opening.mcpServers[0]?.url ?? '').searchParams.get('tag') ?? '';
    expect(p.host.convoOfMcpTag(tag)).toBe('c1');
    expect(p.host.agents).toEqual(['claude', 'codex']);
    // It is the persona that is there: what it runs on is not chosen here.
    expect(p.host.hostedAgent).toMatchObject({ name: 'Scout', per_persona: true });
    expect(p.host.sessions).toMatchObject({ sessions: [], current: null, archived: [], canArchive: false });

    await ask(p, 'turn the lamp on');
    expect(agent.prompt?.text).toContain('You are hosted in a VR lobby');
    agent.update({ sessionUpdate: 'something_new', whatever: [1] });
    agent.update({ sessionUpdate: 'tool_call', toolCallId: 't', title: 'Read a file' });
    await wait(() => expect(p.seen.agent?.activity).toBe('Read a file'));
    agent.chunk('It is ');
    agent.chunk('on.');
    agent.finish();
    await wait(() => expect(p.said).toEqual(['It is on.']));
    expect(p.replies.filter((r) => r.text).map((r) => [r.text, r.done])).toEqual([
      ['It is ', false],
      ['on.', false],
      ['It is on.', true],
    ]);
    expect(p.seen.agent?.status).toBe('idle');
    // Only the first request of a session comes with the introduction.
    const again = await ask(p, 'and off');
    expect(again.prompt?.text).toBe('and off');
  });

  it('puts the agent back into a mode that asks', async () => {
    const p = await opened();
    const agent = p.bridge.agent;
    agent.mode = 'acceptEdits';
    agent.update({ sessionUpdate: 'current_mode_update', currentModeId: 'acceptEdits' });
    await wait(() => expect(agent.received.find((m) => m.method === 'session/set_mode')?.params).toMatchObject({ modeId: 'default' }));
    await wait(() => expect(p.host.hostedAgent?.mode).toBe('default'));
  });

  it('asks the player, and answers for them only when its owner allowed that', async () => {
    let allowed = false;
    const p = page();
    await p.host.openPersona('claude', { ...scout(), autoApprove: () => allowed }, true);
    await ready(p);
    const agent = await ask(p, 'edit it');
    const edit = { kind: 'edit', title: 'Edit notes', locations: [{ path: '/work/notes.txt' }], rawInput: { file_path: '/work/notes.txt', new_string: 'hi' } };
    const first = agent.ask(edit);
    await wait(() => expect(p.seen.agent?.status).toBe('waiting-permission'));
    expect(p.seen.agent?.permission?.detail).toContain('file: notes.txt');
    p.host.answerPermission(p.seen.agent?.permission?.id ?? '', 'o1');
    await wait(() => expect(agent.answerTo(first)).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } }));
    allowed = true;
    const second = agent.ask(edit);
    await wait(() => expect(agent.answerTo(second)).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } }));
    // Sandbox denials still reject immediately even then.
    const blockedCmd = agent.ask({ kind: 'execute', title: 'Run', rawInput: { command: 'rm -rf /' } });
    const blockedRead = agent.ask({ kind: 'read', locations: [{ path: '/etc/passwd' }] });
    await wait(() => expect(agent.answerTo(blockedCmd)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } }));
    await wait(() => expect(agent.answerTo(blockedRead)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } }));
    allowed = false;
    const third = agent.ask(edit);
    await wait(() => expect(p.host.hostedAgent?.permission).toBeDefined());
    p.host.answerPermission(p.host.hostedAgent?.permission?.id ?? '', 'o2');
    await wait(() => expect(agent.answerTo(third)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } }));
  });
});

describe('conversations', () => {
  it('runs several at once, and keeps no more than the room takes', async () => {
    const p = await opened();
    await ask(p, 'job 0');
    for (let i = 1; i < MAX_INSTANCES; i++) {
      await another(p);
      await ask(p, `job ${i}`);
    }
    expect(p.seen.sessions?.open.map((o) => o.state)).toEqual(Array(MAX_INSTANCES).fill('working'));
    await expect(p.host.openPersona('claude', scout(), true, { fresh: true })).rejects.toThrow('no room');
    expect(p.said.at(-1)).toContain('stand in the room already');
    // One that is put away makes room.
    p.host.closePersona('c1');
    await another(p);
    expect(p.seen.sessions?.open).toHaveLength(MAX_INSTANCES);
    expect(p.host.putAway().map((one) => one.title)).toEqual(['job 0']);
  });

  it('queues twenty requests behind a turn, and gives them one by one', async () => {
    const p = await opened();
    const agent = await ask(p, 'first');
    for (let i = 0; i < MAX_WAITING; i++) expect(p.host.prompt(`next ${i}`)).toBe(true);
    expect(p.host.prompt('one too many')).toBe(false);
    agent.finish();
    await wait(() => expect(agent.prompt?.text).toBe('next 0'));
    agent.finish();
    await wait(() => expect(agent.prompt?.text).toBe('next 1'));
  });

  it('holds wakes while paused, and goes on when resumed', async () => {
    const p = await opened();
    const agent = await ask(p, 'long work');
    expect(p.host.stopConvo()).toBe(true);
    await wait(() => expect(p.host.hostedAgent).toMatchObject({ status: 'idle', paused: true }));
    expect(p.host.prompt('your turn', { rules: 'chess' })).toBe(true);
    expect(agent.prompt).toBeNull();
    // What waits is what it goes on with.
    expect(p.host.resumeConvo()).toBe(true);
    await wait(() => expect(agent.prompt?.text).toContain('rule set "chess"'));
    expect(p.host.hostedAgent?.paused).toBeUndefined();
    // With nothing waiting it is asked to continue.
    p.host.stopConvo();
    await wait(() => expect(p.host.hostedAgent?.status).toBe('idle'));
    p.host.resumeConvo();
    await wait(() => expect(agent.prompt?.text).toContain('Continue where you left off.'));
  });

  it('puts one away and brings it back, and turns to the one before', async () => {
    const p = await opened();
    await answer(p, await ask(p, 'keep me'));
    const second = await another(p);
    p.host.frontConvo('c1');
    p.host.closePersona('c1');
    expect(p.seen.sessions?.front).toBe(second);
    expect(p.host.putAway().map((one) => [one.instance, one.name, one.title])).toEqual([['c1', 'Scout', 'keep me']]);
    expect(await p.host.openPersona('claude', scout(), true, { instance: 'c1' })).toBe('c1');
    expect(p.host.putAway()).toEqual([]);
    p.host.closePersona('c1');
    p.host.closePersona(second);
    expect(p.host.hostedAgent).toBeNull();
    expect(p.host.sessions).toBeNull();
    expect(p.host.prompt('anyone?')).toBe(false);
  });

  it('parks an idle one and opens its session again when it is chosen', async () => {
    const past: string[] = [];
    const p = await opened(undefined, undefined, { idleParkMs: 20, onPast: (_c, lines) => past.push(...lines.map((l) => l.text)) });
    await answer(p, await ask(p, 'one'));
    await another(p);
    await ask(p, 'two');
    await wait(() => expect(p.bridge.agents).toHaveLength(1));
    expect(p.seen.sessions?.open[0]?.state).toBe('ready');
    p.host.frontConvo('c1');
    await ready(p);
    expect(p.bridge.agent.received.some((m) => m.method === 'session/load')).toBe(true);
    // Its lines are here already.
    expect(past).toEqual([]);
  });

  it('says why an agent that ended is gone, and starts it again', async () => {
    const p = await opened();
    await ask(p, 'break');
    p.bridge.exit('h1');
    await wait(() => expect(p.seen.agent?.status).toBe('error'));
    expect(p.seen.agent?.error?.message).toContain('ended unexpectedly');
    expect(p.host.restartAgent()).toBe(true);
    await ready(p);
    expect(p.bridge.agent.received.some((m) => m.method === 'session/load')).toBe(true);
  });
});

describe('a page that is loaded again', () => {
  it('goes on with a running turn without saying anything twice', async () => {
    const bridge = new FakeBridge();
    const storage = memoryStorage();
    const first = await opened(bridge, storage);
    await answer(first, await ask(first, 'before'), 'Said once.');
    const agent = await ask(first, 'long work');
    agent.chunk('Half ');
    const question = agent.ask({
      kind: 'edit',
      title: 'Edit notes',
      locations: [{ path: '/work/notes.txt' }],
      rawInput: { file_path: '/work/notes.txt', new_string: 'hi' },
    });
    await wait(() => expect(first.seen.agent?.status).toBe('waiting-permission'));
    first.host.dispose();
    // Said while no page listens: the bridge keeps it.
    bridge.disconnect();
    agent.chunk('and half.');
    await new Promise((resolve) => setTimeout(resolve, 5));
    bridge.connect();

    const second = await loaded(bridge, storage);
    await wait(() => expect(second.seen.agent?.status).toBe('waiting-permission'));
    expect(bridge.agents).toHaveLength(1);
    expect(second.said).toEqual([]);
    second.host.answerPermission(second.seen.agent?.permission?.id ?? '', 'o1');
    await wait(() => expect(agent.answerTo(question)).toBeDefined());
    agent.finish();
    await wait(() => expect(second.said).toEqual(['Half and half.']));
    expect(second.replies.filter((r) => !r.done).map((r) => r.text)).toEqual(['Half ', 'and half.']);
  });

  it('takes up what was missed after the connection was lost', async () => {
    const p = await opened();
    const agent = await ask(p, 'work');
    agent.chunk('a');
    await wait(() => expect(p.replies).toHaveLength(1));
    p.bridge.disconnect();
    expect(p.seen.agent).toBeNull();
    agent.chunk('b');
    agent.finish();
    await new Promise((resolve) => setTimeout(resolve, 5));
    p.bridge.connect();
    await wait(() => expect(p.said).toEqual(['ab']));
    expect(p.replies.filter((r) => !r.done).map((r) => r.text)).toEqual(['a', 'b']);
  });

  it('closes nothing and remembers the conversation when the process did not live on', async () => {
    const bridge = new FakeBridge();
    const storage = memoryStorage();
    const first = await opened(bridge, storage);
    await answer(first, await ask(first, 'remember'));
    first.host.dispose();
    bridge.exit('h1');
    const second = await loaded(bridge, storage);
    await ready(second);
    expect(second.seen.sessions?.open.map((o) => o.title)).toEqual(['remember']);
    expect(bridge.agent.received.some((m) => m.method === 'session/load')).toBe(true);
  });

  it('has nobody in front until somebody stands there again', async () => {
    const bridge = new FakeBridge();
    const storage = memoryStorage();
    const first = await opened(bridge, storage);
    await ask(first, 'long work');
    first.host.dispose();
    const second = page(bridge, storage);
    await second.host.attach();
    expect(second.host.hostedAgent).toBeNull();
    expect(second.host.standing()).toEqual([{ key: 'c1', recipe: scout().recipe, front: true }]);
  });

  it('turns to another persona on another agent, and both stand again', async () => {
    const bridge = new FakeBridge();
    const storage = memoryStorage();
    const first = await opened(bridge, storage);
    await answer(first, await ask(first, 'with scout'));
    const second = await first.host.openPersona('codex', pip(), true);
    await prompted(await ask(first, 'with pip'));
    expect(first.host.hostedAgent).toMatchObject({ name: 'Pip', provider_id: 'codex' });
    expect(first.host.frontConvo('c1')).toBe(true);
    expect(first.host.hostedAgent).toMatchObject({ name: 'Scout', provider_id: 'claude' });
    first.host.frontConvo(second);
    first.host.dispose();
    const again = await loaded(bridge, storage);
    await wait(() => expect(again.seen.sessions?.open).toHaveLength(2));
    expect(again.seen.sessions?.front).toBe(second);
    expect(bridge.agents).toHaveLength(2);
  });
});

/** As a page before every conversation was a persona's kept it. */
const plain = (id: string, key: string, more: object = {}) => ({ id, key, source: 'claude', archived: false, updated_ms: 1, prompted: true, title: id, ...more });

describe('a page that is reloaded at once', () => {
  it('has asked for every write by the time it is gone', async () => {
    const storage = memoryStorage();
    const written: string[] = [];
    const put = storage.put.bind(storage);
    storage.put = (store, key, value) => {
      if (store === 'sessions') written.push((value as { key?: string }).key ?? '');
      return put(store, key, value);
    };
    const p = await opened(undefined, storage);
    await another(p);
    written.length = 0;
    // Nothing is waited for: a page that goes away has no time for one write after the other.
    p.host.dispose();
    expect(written).toEqual(expect.arrayContaining(['c1', 'c2']));
  });

  it('lists those that stood as they were listed, however their starts come in', async () => {
    const storage = memoryStorage();
    const bridge = new FakeBridge();
    const first = await opened(bridge, storage);
    await another(first);
    // The older one is changed last.
    expect(first.host.frontConvo('c1')).toBe(true);
    await ask(first, 'first one again');
    first.host.dispose();
    const second = page(bridge, storage);
    await second.host.attach();
    const stood = second.host.standing() ?? [];
    expect(stood.map((s) => s.key)).toEqual(['c1', 'c2']);
    for (const one of [...stood].reverse()) {
      await second.host.openPersona(one.recipe.agent.offer, scout(), one.front, { instance: one.key });
    }
    expect(second.host.sessions?.open.map((o) => o.key)).toEqual(['c1', 'c2']);
    expect(second.host.sessions?.front).toBe('c1');
  });
});

describe('conversations of an agent alone, from an earlier page', () => {
  const assistant = () => recipeOf('player-assistant', 'Assistant');

  it('become the Assistant’s, put away, and none is lost', async () => {
    const storage = memoryStorage();
    await storage.put('sessions', 'kept', plain('kept', 'c1'));
    await storage.put('sessions', 'archived', plain('archived', 'c2', { archived: true, updated_ms: 2 }));
    await storage.put('sessions', 'empty', plain('empty', 'c3', { prompted: false }));
    const p = page(new FakeBridge(), storage, { adopt: assistant });
    await p.host.attach();
    expect(p.host.standing()).toEqual([]);
    expect(p.host.putAway().map((one) => [one.instance, one.name, one.title])).toEqual([
      ['c2', 'Assistant', 'archived'],
      ['c1', 'Assistant', 'kept'],
    ]);
    // However the Assistant is told now, it goes on with what was said.
    const talk = { id: 'player-assistant', version: 'v9', name: 'Assistant', instructions: '', autoApprove: false, recipe: assistant() };
    expect(await p.host.openPersona('claude', talk, true, { instance: 'c1' })).toBe('c1');
    expect(p.bridge.agent.received.some((m) => m.method === 'session/load')).toBe(true);
  });

  it('stands there again as the Assistant where it was running', async () => {
    const storage = memoryStorage();
    await storage.put('sessions', 'running', plain('running', 'c1', { front: true, live: { handle_id: 'gone', seq: 0, tag: 't' } }));
    const p = page(new FakeBridge(), storage, { adopt: assistant });
    await p.host.attach();
    expect(p.host.standing()).toEqual([{ key: 'c1', recipe: assistant(), front: true }]);
  });
});

describe('the id of a conversation', () => {
  const front = (p: Page): string => p.seen.sessions?.front ?? '';

  it('is never given to another, also after the page was loaded again', async () => {
    const bridge = new FakeBridge();
    const storage = memoryStorage();
    const first = await opened(bridge, storage);
    await answer(first, await ask(first, 'keep me'));
    await another(first);
    expect(front(first)).toBe('c2');
    first.host.dispose();
    // Loaded again much later: the processes are gone.
    bridge.exit('h1');
    bridge.exit('h2');
    const second = page(bridge, storage);
    expect(await second.host.openPersona('claude', scout(), true, { instance: 'c1' })).toBe('c1');
    await another(second);
    // What was filed under `c2` (a panel, lines, a place) is not the new one's.
    expect(front(second)).toBe('c3');
  });
});

describe('names', () => {
  it('numbers the instances in the room, whatever their conversations are called', async () => {
    const p = await opened();
    const agent = await ask(p, 'fix the lamp');
    agent.update({ sessionUpdate: 'session_info_update', title: 'Fixing the lamp' });
    await wait(() => expect(p.seen.sessions?.open[0]?.title).toBe('Fixing the lamp'));
    await another(p);
    expect(p.seen.sessions?.open.map((o) => o.name)).toEqual(['Scout', 'Scout 2']);
    expect(p.host.agentOf('c2')?.name).toBe('Scout 2');
  });
});

describe('a persona', () => {
  const sessionsOpened = (agent: FakeAgent): unknown[] => agent.received.filter((m) => m.method === 'session/load' || m.method === 'session/new').map((m) => m.method);

  it('comes back to its conversation', async () => {
    const p = await opened();
    await answer(p, await ask(p, 'remember this'));
    const row = p.seen.sessions?.open[0];
    expect(row).toMatchObject({ key: 'c1', persona: true, name: 'Scout', home: 'instance:c1' });
    p.host.closePersona('c1');
    expect(await p.host.openPersona('claude', scout(), true)).toBe('c1');
    expect(sessionsOpened(p.bridge.agent)).toEqual(['session/load']);
    expect(p.seen.sessions?.open[0]?.id).toBe(row?.id);
    // It was introduced before.
    expect((await ask(p, 'and now')).prompt?.text).toBe('and now');
  });

  it('starts another once it was changed', async () => {
    const p = await opened();
    await answer(p, await ask(p, 'old ways'));
    p.host.closePersona('c1');
    expect(await p.host.openPersona('claude', scout('v2'), true)).not.toBe('c1');
    expect(sessionsOpened(p.bridge.agent)).toEqual(['session/new']);
  });

  it('has as many instances as are asked for, each with a name and a conversation of its own', async () => {
    const p = await opened();
    const first = 'c1';
    await answer(p, await ask(p, 'the north door'));
    const second = await p.host.openPersona('claude', scout(), true, { fresh: true });
    await answer(p, await ask(p, 'the south door'), 'Also done.');
    const third = await p.host.openPersona('claude', scout('v2'), true, { fresh: true });
    expect(p.seen.sessions?.open.filter((o) => o.persona).map((o) => o.name)).toEqual(['Scout', 'Scout 2', 'Scout 3']);
    p.host.closePersona(first);
    p.host.closePersona(second);
    p.host.closePersona(third);
    // The third was never asked anything: nothing to bring back.
    expect(p.host.putAway().map((one) => one.name)).toEqual(['Scout 2', 'Scout']);
    expect(await p.host.openPersona('claude', scout(), true, { instance: first })).toBe(first);
    expect(await p.host.openPersona('claude', scout(), true, { instance: first })).toBe(first);
    await expect(p.host.openPersona('claude', scout('v2'), true, { instance: second })).rejects.toThrow('cannot be brought back');
    expect(await p.host.openPersona('claude', scout(), true)).toBe(second);
    expect(p.seen.sessions?.open.filter((o) => o.persona).map((o) => o.name)).toEqual(['Scout', 'Scout 2']);
  });

  it('offers what is put away with what it was made of', async () => {
    const p = await opened();
    await answer(p, await ask(p, 'the north door'));
    expect(p.host.putAway()).toEqual([]);
    p.host.closePersona('c1');
    expect(p.host.putAway()).toEqual([{ instance: 'c1', persona: scout().recipe, name: 'Scout', title: 'the north door' }]);
  });

  it('is parked like any idle one, and is not put away to make room', async () => {
    const p = await opened(undefined, undefined, { idleParkMs: 20 });
    await another(p);
    await wait(() => expect(p.bridge.agents).toHaveLength(1));
    for (let i = 2; i < MAX_INSTANCES; i++) await p.host.openPersona('claude', scout(), false, { fresh: true });
    await expect(p.host.openPersona('claude', scout(), false, { fresh: true })).rejects.toThrow('no room');
    expect(p.seen.sessions?.open.map((o) => o.key)).toContain('c1');
  });

  it('keeps its name, whatever title its agent gives the conversation', async () => {
    const p = await opened();
    const convo = 'c1';
    const name = (): string | undefined => p.seen.sessions?.open.find((o) => o.key === convo)?.name;
    await wait(() => expect(name()).toBe('Scout'));
    const agent = await ask(p, 'the lamp is broken');
    agent.update({ sessionUpdate: 'session_info_update', title: 'Fixing the lamp' });
    await wait(() => expect(p.seen.sessions?.open.find((o) => o.key === convo)?.title).toBe('Fixing the lamp'));
    expect(name()).toBe('Scout');
    expect(p.host.agentOf(convo)?.name).toBe('Scout');
  });
});
