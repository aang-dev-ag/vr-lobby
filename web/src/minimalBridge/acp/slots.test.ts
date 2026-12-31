import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostedAgent } from '../../agentUi/types.ts';
import { HOSTED_AGENT_ID, type AgentSessions } from '../../world/agentChat.ts';
import { talkables } from '../../world/agentBodies.ts';
import type { AgentReply } from '../../world/agentLink.ts';
import { knowPlayers } from '../../ui/guest.ts';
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

async function opened(bridge?: FakeBridge, storage?: MinimalStorage, extra?: Partial<AcpHostOptions>): Promise<Page> {
  const p = page(bridge, storage, extra);
  await p.host.attach();
  await ready(p);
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
    expect(p.host.providers).toEqual({
      active: 'claude',
      providers: [
        { id: 'claude', name: 'claude', transport: 'stdio' },
        { id: 'codex', name: 'codex', transport: 'stdio' },
      ],
    });

    await ask(p, 'turn the lamp on');
    expect(agent.prompt?.text).toContain('You are hosted in a VR lobby');
    agent.update({ sessionUpdate: 'something_new', whatever: [1] });
    agent.update({ sessionUpdate: 'tool_call', toolCallId: 't', title: 'Read a file' });
    await wait(() => expect(p.seen.agent?.activity).toBe('Read a file'));
    agent.chunk('It is ');
    agent.chunk('on.');
    agent.finish();
    await wait(() => expect(p.said).toEqual(['It is on.']));
    expect(p.replies.map((r) => [r.text, r.done])).toEqual([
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

  it('asks the player, and answers for them only when auto-approve was confirmed', async () => {
    const p = await opened();
    const agent = await ask(p, 'edit it');
    const edit = { kind: 'edit', title: 'Edit notes', locations: [{ path: '/work/notes.txt' }], rawInput: { file_path: '/work/notes.txt', new_string: 'hi' } };
    const first = agent.ask(edit);
    await wait(() => expect(p.seen.agent?.status).toBe('waiting-permission'));
    const question = p.seen.agent?.permission;
    expect(question?.detail).toContain('file: notes.txt');
    p.host.setAutoApprove({ on: true });
    const confirm = p.host.hostedAgent?.confirm?.id ?? '';
    expect(agent.answerTo(first)).toBeUndefined();
    p.host.setAutoApprove({ on: true, id: confirm, permissionId: question?.id ?? '' });
    await wait(() => expect(agent.answerTo(first)).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } }));
    const second = agent.ask(edit);
    await wait(() => expect(agent.answerTo(second)).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } }));
    // Sandbox denials still reject immediately even with auto-approve confirmed on.
    const blockedCmd = agent.ask({ kind: 'execute', title: 'Run', rawInput: { command: 'rm -rf /' } });
    const blockedRead = agent.ask({ kind: 'read', locations: [{ path: '/etc/passwd' }] });
    await wait(() => expect(agent.answerTo(blockedCmd)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } }));
    await wait(() => expect(agent.answerTo(blockedRead)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } }));
    p.host.setAutoApprove({ on: false });
    const third = agent.ask(edit);
    await wait(() => expect(p.host.hostedAgent?.permission).toBeDefined());
    p.host.answerPermission(p.host.hostedAgent?.permission?.id ?? '', 'o2');
    await wait(() => expect(agent.answerTo(third)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } }));
  });
});

describe('the owner’s switch for auto-approve and personas', () => {
  const EDIT = { kind: 'edit', title: 'Edit notes', locations: [{ path: '/work/notes.txt' }], rawInput: { file_path: '/work/notes.txt', new_string: 'hi' } };
  const allowed = { outcome: { outcome: 'selected', optionId: 'yes' } };
  const stored = (storage: MinimalStorage, auto_approve: boolean): Promise<void> =>
    storage.put('prefs', 'prefs', { version: 1, video: {}, auto_approve, lend: false, remotes: [] });
  const turnOn = (p: Page): void => {
    p.host.setAutoApprove({ on: true });
    p.host.setAutoApprove({ on: true, id: p.host.hostedAgent?.confirm?.id ?? '' });
  };
  const agentWith = (p: Page, text: string): Promise<FakeAgent> =>
    wait(() => {
      const found = p.bridge.agents.find((a) => a.prompt?.text.includes(text));
      expect(found).toBeDefined();
      return found as FakeAgent;
    });
  /** A question of the persona's that the player is asked. */
  const asked = async (p: Page, agent: FakeAgent): Promise<void> => {
    const question = agent.ask(EDIT);
    await wait(() => expect(p.host.hostedAgent?.permission).toBeDefined());
    expect(agent.answerTo(question)).toBeUndefined();
    p.host.answerPermission(p.host.hostedAgent?.permission?.id ?? '', 'o2');
    await wait(() => expect(agent.answerTo(question)).toBeDefined());
  };

  it('answers for every persona while it is on, and leaves each to its own while it is off', async () => {
    const p = await opened();
    const convo = await p.host.openPersona('claude', scout(), true);
    const agent = await ask(p, 'edit it');
    await asked(p, agent);
    turnOn(p);
    expect(p.host.autoApprove).toBe(true);
    const unasked = agent.ask(EDIT);
    await wait(() => expect(agent.answerTo(unasked)).toEqual(allowed));
    // What the sandbox denies stays denied.
    const blocked = agent.ask({ kind: 'execute', title: 'Run', rawInput: { command: 'rm -rf /' } });
    await wait(() => expect(agent.answerTo(blocked)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } }));
    p.host.setAutoApprove({ on: false });
    await asked(p, agent);
    agent.finish();

    // Off: the one its owner lets run without asking still does.
    p.host.closePersona(convo);
    await p.host.openPersona('claude', { ...scout('v2'), id: 'trusted', autoApprove: true }, true);
    expect(p.host.prompt('now yours')).toBe(true);
    const trusted = await agentWith(p, 'now yours');
    const own = trusted.ask(EDIT);
    await wait(() => expect(trusted.answerTo(own)).toEqual(allowed));
  });

  it('is honoured as it was stored, and shown also with nobody in the room', async () => {
    const storage = memoryStorage();
    await stored(storage, true);
    const p = page(new FakeBridge(), storage, { personasOnly: true });
    await p.host.attach();
    expect(p.host.hostedAgent).toBeNull();
    expect(p.host.autoApprove).toBe(true);
    await p.host.openPersona('claude', scout(), true);
    expect(p.host.hostedAgent?.auto_approve).toBe(true);
    const agent = await ask(p, 'edit it');
    const unasked = agent.ask(EDIT);
    await wait(() => expect(agent.answerTo(unasked)).toEqual(allowed));
  });

  it('never answers in a turn of the friend’s, also one that was running when the page was left', async () => {
    const bridge = new FakeBridge();
    const storage = memoryStorage();
    await stored(storage, true);
    const first = await opened(bridge, storage);
    const convo = await first.host.openPersona('claude', scout(), true);
    expect(first.host.prompt('theirs', { player: 'friend' })).toBe(true);
    const agent = await agentWith(first, 'theirs');
    await asked(first, agent);
    first.host.dispose();
    const second = await opened(bridge, storage);
    await second.host.openPersona('claude', scout(), true, { instance: convo });
    await asked(second, agent);
  });
});

describe('whom a request is from', () => {
  afterEach(() => knowPlayers(() => ({ mine: '', friend: '' })));

  it('says so by name, also for one that waited, and the friend’s does not get the owner’s auto-approve', async () => {
    knowPlayers(() => ({ mine: 'Kim', friend: 'Sam' }));
    const turns: Array<string | undefined> = [];
    const p = await opened(undefined, undefined, { onTurn: (_convo, phase, player) => {
      if (phase === 'begin') turns.push(player);
    } });
    expect(p.host.prompt('mine first', { player: 'mine' })).toBe(true);
    const agent = await wait(() => {
      const found = p.bridge.agents.find((a) => a.prompt?.text.includes('mine first'));
      expect(found).toBeDefined();
      return found as FakeAgent;
    });
    expect(agent.prompt?.text).toContain('From Kim, your owner.');
    p.host.setAutoApprove({ on: true });
    p.host.setAutoApprove({ on: true, id: p.host.hostedAgent?.confirm?.id ?? '' });
    const edit = { kind: 'edit', title: 'Edit notes', locations: [{ path: '/work/notes.txt' }], rawInput: { file_path: '/work/notes.txt', new_string: 'hi' } };
    const own = agent.ask(edit);
    await wait(() => expect(agent.answerTo(own)).toBeDefined());
    // It waits behind the owner's turn, and is still the friend's when its own turn comes.
    expect(p.host.prompt('then theirs', { player: 'friend' })).toBe(true);
    agent.finish();
    await wait(() => expect(agent.prompt?.text).toContain('From Sam, the other player, not your owner.'));
    expect(turns).toEqual(['mine', 'friend']);
    const theirs = agent.ask(edit);
    await wait(() => expect(p.host.hostedAgent?.permission).toBeDefined());
    expect(agent.answerTo(theirs)).toBeUndefined();
  });
});

describe('conversations', () => {
  it('runs several at once, and keeps no more than the room takes', async () => {
    const p = await opened();
    const busy: FakeAgent[] = [await ask(p, 'job 0')];
    for (let i = 1; i < MAX_INSTANCES; i++) {
      expect(p.host.openSession(null)).toBe(true);
      await ready(p);
      busy.push(await ask(p, `job ${i}`));
    }
    expect(p.seen.sessions?.open).toHaveLength(MAX_INSTANCES);
    expect(p.seen.sessions?.open.map((o) => o.state)).toEqual(Array(MAX_INSTANCES).fill('working'));
    expect(p.host.openSession(null)).toBe(false);
    expect(p.said.at(-1)).toContain('The room is full');
    // One that finishes makes room, and is still listed.
    await answer(p, busy[0] as FakeAgent);
    expect(p.host.openSession(null)).toBe(true);
    await ready(p);
    expect(p.seen.sessions?.open).toHaveLength(MAX_INSTANCES);
    expect(p.seen.sessions?.sessions.map((s) => s.title)).toContain('job 0');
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

  it('goes on with what waited once its turn is stopped, as by a slap on its puppet', async () => {
    const p = await opened();
    const agent = await ask(p, 'tell me a very long story');
    p.host.prompt('never mind, you are lovely');
    p.host.cancelConvo(p.host.sessions!.front!);
    await vi.waitFor(() => expect(agent.prompt?.text).toContain('never mind, you are lovely'));
    expect(agent.received.map((m) => m.method)).toContain('session/cancel');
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

  it('puts one away and brings it back', async () => {
    const p = await opened();
    await answer(p, await ask(p, 'keep me'));
    const id = p.seen.sessions?.current ?? '';
    expect(p.host.archiveSession(id, true)).toBe(true);
    await ready(p);
    expect(p.seen.sessions?.archived.map((s) => s.title)).toEqual(['keep me']);
    expect(p.seen.sessions?.sessions.map((s) => s.id)).not.toContain(id);
    expect(p.host.archiveSession(id, false)).toBe(true);
    expect(p.seen.sessions?.sessions.map((s) => s.id)).toContain(id);
  });

  it('parks an idle one and opens its session again when it is chosen', async () => {
    const past: string[] = [];
    const p = await opened(undefined, undefined, { idleParkMs: 20, onPast: (_c, lines) => past.push(...lines.map((l) => l.text)) });
    await answer(p, await ask(p, 'one'));
    p.host.openSession(null);
    await ready(p);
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

    const second = await (async () => {
      const p = page(bridge, storage);
      await p.host.attach();
      return p;
    })();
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
    const second = await opened(bridge, storage);
    expect(second.seen.sessions?.sessions.map((s) => s.title)).toEqual(['remember']);
    expect(bridge.agent.received.some((m) => m.method === 'session/load')).toBe(true);
  });

  it('switches to another agent', async () => {
    const p = await opened();
    await answer(p, await ask(p, 'with claude'));
    const claude = p.seen.sessions?.front ?? '';
    expect(p.host.selectProvider('codex')).toBe(true);
    await ready(p);
    expect(p.host.providers.active).toBe('codex');
    expect(p.seen.sessions?.sessions).toEqual([]);
    expect(p.host.selectProvider('nobody')).toBe(false);
    await prompted(await ask(p, 'hello'));
    // The other one stays in the room, and whom the player turns to says which agent is in use.
    expect(p.bridge.agents).toHaveLength(2);
    expect(p.seen.sessions?.open).toHaveLength(2);
    expect(p.host.frontConvo(claude)).toBe(true);
    expect(p.host.providers.active).toBe('claude');
    expect(p.seen.sessions?.sessions.map((s) => s.title)).toEqual(['with claude']);
    expect(p.host.selectProvider('codex')).toBe(true);
    expect(p.bridge.agents).toHaveLength(2);
    expect(p.seen.sessions?.front).not.toBe(claude);
  });

  it('takes up the conversations of every agent that stood in the room', async () => {
    const bridge = new FakeBridge();
    const storage = memoryStorage();
    const first = await opened(bridge, storage);
    await answer(first, await ask(first, 'with claude'));
    first.host.selectProvider('codex');
    await ready(first);
    await prompted(await ask(first, 'with codex'));
    first.host.dispose();
    const second = page(bridge, storage);
    await second.host.attach();
    await wait(() => expect(second.seen.sessions?.open).toHaveLength(2));
    expect(second.host.providers.active).toBe('codex');
    expect(bridge.agents).toHaveLength(2);
  });
});

const scout = (version = 'v1') => ({ id: 'scout', version, name: 'Scout', instructions: 'Be brief.', autoApprove: false });

describe('the id of a conversation', () => {
  const front = (p: Page): string => p.seen.sessions?.front ?? '';

  it('is never given to another, also after the page was loaded again', async () => {
    const bridge = new FakeBridge();
    const storage = memoryStorage();
    const first = await opened(bridge, storage);
    await answer(first, await ask(first, 'keep me'));
    first.host.openSession(null);
    await ready(first);
    expect(front(first)).toBe('c2');
    first.host.dispose();
    // Loaded again much later: the processes are gone.
    bridge.exit('h1');
    bridge.exit('h2');
    const second = await opened(bridge, storage);
    expect(front(second)).toBe('c1');
    second.host.openSession(null);
    await ready(second);
    // What was filed under `c2` (a panel, lines, a place) is not the new one's.
    expect(front(second)).toBe('c3');
  });

  it('stays its own when it is opened again', async () => {
    const p = await opened();
    await answer(p, await ask(p, 'keep me'));
    const id = p.seen.sessions?.current ?? '';
    p.host.archiveSession(id, true);
    await ready(p);
    p.host.archiveSession(id, false);
    expect(p.host.openSession(id)).toBe(true);
    await ready(p);
    expect(front(p)).toBe('c1');
  });
});

describe('names', () => {
  const names = (p: Page): Array<string | undefined> | undefined => p.seen.sessions?.open.map((o) => o.name);

  it('numbers the instances in the room, whatever their conversations are called', async () => {
    const p = await opened();
    const agent = await ask(p, 'fix the lamp');
    agent.update({ sessionUpdate: 'session_info_update', title: 'Fixing the lamp' });
    await wait(() => expect(p.seen.sessions?.open[0]?.title).toBe('Fixing the lamp'));
    p.host.openSession(null);
    await ready(p);
    expect(names(p)).toEqual(['Fake', 'Fake 2']);
    expect(p.host.agentOf('c2')?.name).toBe('Fake 2');
  });
});

describe('a persona', () => {
  const sessionsOpened = (agent: FakeAgent): unknown[] => agent.received.filter((m) => m.method === 'session/load' || m.method === 'session/new').map((m) => m.method);

  it('comes back to its conversation, which is not among the agent\'s own', async () => {
    const p = await opened();
    const convo = await p.host.openPersona('claude', scout(), true);
    await answer(p, await ask(p, 'remember this'));
    const row = p.seen.sessions?.open.find((o) => o.key === convo);
    expect(row).toMatchObject({ persona: true, name: 'Scout', home: `instance:${convo}` });
    expect(p.seen.sessions?.sessions.map((s) => s.id)).not.toContain(row?.id);
    p.host.closePersona(convo);
    expect(await p.host.openPersona('claude', scout(), true)).toBe(convo);
    expect(sessionsOpened(p.bridge.agent)).toEqual(['session/load']);
    expect(p.seen.sessions?.open.find((o) => o.key === convo)?.id).toBe(row?.id);
    // It was introduced before.
    expect((await ask(p, 'and now')).prompt?.text).toBe('and now');
  });

  it('starts another once it was changed', async () => {
    const p = await opened();
    const before = await p.host.openPersona('claude', scout(), true);
    await answer(p, await ask(p, 'old ways'));
    p.host.closePersona(before);
    const after = await p.host.openPersona('claude', scout('v2'), true);
    expect(after).not.toBe(before);
    expect(sessionsOpened(p.bridge.agent)).toEqual(['session/new']);
  });

  it('is not the conversation a loaded page starts with, and goes on with its running turn when it stands again', async () => {
    const bridge = new FakeBridge();
    const storage = memoryStorage();
    const first = await opened(bridge, storage);
    const convo = await first.host.openPersona('claude', scout(), true);
    const agent = await ask(first, 'long work');
    first.host.dispose();
    const second = await opened(bridge, storage);
    expect(second.seen.sessions?.front).not.toBe(convo);
    expect(second.seen.sessions?.sessions).toEqual([]);
    const running = bridge.agents.length;
    expect(await second.host.openPersona('claude', scout(), false)).toBe(convo);
    expect(bridge.agents).toHaveLength(running);
    agent.chunk('Finished.');
    agent.finish();
    await wait(() => expect(second.said).toContain('Finished.'));
  });

  it('has as many instances as are asked for, each with a name and a conversation of its own', async () => {
    const p = await opened();
    const first = await p.host.openPersona('claude', scout(), true);
    await answer(p, await ask(p, 'the north door'));
    const second = await p.host.openPersona('claude', scout(), true, { fresh: true });
    await answer(p, await ask(p, 'the south door'), 'Also done.');
    const third = await p.host.openPersona('claude', scout('v2'), true, { fresh: true });
    expect(p.seen.sessions?.open.filter((o) => o.persona).map((o) => o.name)).toEqual(['Scout', 'Scout 2', 'Scout 3']);
    p.host.closePersona(first);
    p.host.closePersona(second);
    p.host.closePersona(third);
    // The third was never asked anything: nothing to bring back.
    expect(p.host.putAway()).toEqual([]);
    expect(await p.host.openPersona('claude', scout(), true, { instance: first })).toBe(first);
    expect(await p.host.openPersona('claude', scout(), true, { instance: first })).toBe(first);
    await expect(p.host.openPersona('claude', scout('v2'), true, { instance: second })).rejects.toThrow('cannot be brought back');
    expect(await p.host.openPersona('claude', scout(), true)).toBe(second);
    expect(p.seen.sessions?.open.filter((o) => o.persona).map((o) => o.name)).toEqual(['Scout', 'Scout 2']);
  });

  it('is deleted for good, in the room or put away, and stays so after the page was loaded again', async () => {
    const p = await opened();
    const first = await p.host.openPersona('claude', scout(), true);
    await answer(p, await ask(p, 'remember the door'));
    const second = await p.host.openPersona('claude', scout(), true, { fresh: true });
    p.host.closePersona(first);
    expect(p.host.forget(first).keys).toEqual([first]);
    expect(p.host.agentOf(second)).not.toBeNull();
    const gone = p.host.forget();
    expect(gone.keys).toContain(second);
    expect(gone.places).toContain(`instance:${second}`);
    expect(p.host.agentOf(second)).toBeNull();
    expect(p.host.putAway()).toEqual([]);
    // A blank conversation stands in front again.
    await ready(p);
    await expect(p.host.openPersona('claude', scout(), true, { instance: first })).rejects.toThrow('cannot be brought back');
    p.host.dispose();
    const later = page(p.bridge, p.storage);
    await later.host.attach();
    expect(later.host.putAway()).toEqual([]);
  });

  it('offers what is put away with what it was made of', async () => {
    const p = await opened();
    const recipe = { id: 'scout', rev: 3, name: 'Scout', instructions: 'Be brief.', agent: { owner: 'me', offer: 'claude' }, room_tools: [], mcp: [] };
    const convo = await p.host.openPersona('claude', { ...scout(), recipe }, true);
    await answer(p, await ask(p, 'the north door'));
    expect(p.host.putAway()).toEqual([]);
    p.host.closePersona(convo);
    expect(p.host.putAway()).toEqual([{ instance: convo, persona: recipe, name: 'Scout', title: 'the north door' }]);
  });

  it('is parked like any idle one, and is not put away to make room', async () => {
    const p = await opened(undefined, undefined, { idleParkMs: 20 });
    const convo = await p.host.openPersona('claude', scout(), false);
    await wait(() => expect(p.bridge.agents).toHaveLength(1));
    // The room has the agent's own conversation and this one already.
    for (let i = 2; i < MAX_INSTANCES; i++) await p.host.openPersona('claude', scout(), false, { fresh: true });
    await expect(p.host.openPersona('claude', scout(), false, { fresh: true })).rejects.toThrow('no room');
    expect(p.seen.sessions?.open.map((o) => o.key)).toContain(convo);
  });

  it('keeps its name, whatever title its agent gives the conversation', async () => {
    const p = await opened();
    const convo = await p.host.openPersona('claude', scout(), true);
    const name = (): string | undefined => p.seen.sessions?.open.find((o) => o.key === convo)?.name;
    await wait(() => expect(name()).toBe('Scout'));
    const agent = await ask(p, 'the lamp is broken');
    agent.update({ sessionUpdate: 'session_info_update', title: 'Fixing the lamp' });
    await wait(() => expect(p.seen.sessions?.open.find((o) => o.key === convo)?.title).toBe('Fixing the lamp'));
    expect(name()).toBe('Scout');
    expect(p.host.agentOf(convo)?.name).toBe('Scout');
  });
});

describe('a page where players meet only personas', () => {
  const only = { personasOnly: true };
  // With its recipe, as the persona host has it: what can be listed as put away.
  const whole = { ...scout(), recipe: { id: 'scout', name: 'Scout' } as never };

  it('keeps no conversation that is no persona’s', async () => {
    const p = page(undefined, undefined, only);
    await p.host.attach();
    expect(p.host.openSession(null)).toBe(false);
    expect(p.host.prompt('anyone there?')).toBe(false);
    expect(p.seen.sessions?.open ?? []).toEqual([]);
  });

  it('gives what was said before there were personas to one of them', async () => {
    const bridge = new FakeBridge();
    const storage = memoryStorage();
    const before = await opened(bridge, storage);
    await answer(before, await ask(before, 'remember this'));
    before.host.dispose();

    const p = page(bridge, storage, only);
    await p.host.attach();
    expect(p.host.plain()).toEqual(['claude']);
    p.host.adopt('claude', whole);
    expect(p.host.plain()).toEqual([]);
    expect(p.host.putAway()).toMatchObject([{ name: 'Scout', persona: { id: scout().id } }]);
  });

  // The page gives a body to each of `talkables`: the agent program is never one of them, not for a moment.
  it('has a body for the instance alone while the first one is starting', async () => {
    const bodies: string[] = [];
    const look = (): void => {
      const agent = p.host.hostedAgent;
      const agents = agent ? [{ id: HOSTED_AGENT_ID, name: agent.name, listening: agent.status === 'idle' }] : [];
      bodies.push(...talkables(agents, p.host.sessions, agent?.status).map((t) => t.key));
    };
    const p = page(undefined, undefined, { ...only, callbacks: { onSay: () => {}, onHostedAgent: () => look(), onSessions: () => look() } });
    await p.host.attach();
    const convo = await p.host.openPersona('claude', whole, true);
    expect([...new Set(bodies)]).toEqual([convo]);
  });

  it('calls an instance by the name the player gave it, until the name is taken back', async () => {
    const p = page(undefined, undefined, only);
    await p.host.attach();
    const convo = await p.host.openPersona('claude', whole, true);
    await ready(p);
    await answer(p, await ask(p, 'mind the lamps'));
    p.host.rename(convo, 'Lamp keeper');
    expect(p.host.agentOf(convo)?.name).toBe('Lamp keeper');
    p.host.closePersona(convo);
    expect(p.host.putAway()[0]?.name).toBe('Lamp keeper');
    p.host.rename(convo, '');
    expect(p.host.putAway()[0]?.name).toBe('Scout');
  });
});

describe('a persona on a page that is loaded again', () => {
  const only = { personasOnly: true };
  const whole = { ...scout(), recipe: { id: 'scout', name: 'Scout' } as never };
  const back = (p: Page, instance: string) => p.host.openPersona('claude', whole, true, { instance, quiet: true });

  /** Two instances, the first one turned to last, and the page left at once. */
  async function left(storage: MinimalStorage = memoryStorage(), leaving: () => void = () => {}) {
    const bridge = new FakeBridge();
    const first = page(bridge, storage, only);
    await first.host.attach();
    const a = await first.host.openPersona('claude', whole, true);
    await ready(first);
    await answer(first, await ask(first, 'the north door'), 'north');
    const b = await first.host.openPersona('claude', whole, true, { fresh: true });
    await ready(first);
    await answer(first, await ask(first, 'the south door'), 'south');
    leaving();
    first.host.frontConvo(a);
    first.host.dispose();
    return { bridge, storage, a, b };
  }

  async function loaded(bridge: FakeBridge, storage: MinimalStorage): Promise<Page> {
    const p = page(bridge, storage, only);
    await p.host.attach();
    return p;
  }

  it('has asked for every write by the time it is gone', async () => {
    const storage = memoryStorage();
    const put = storage.put.bind(storage);
    const written: unknown[] = [];
    let record = false;
    storage.put = (store, key, value) => {
      if (record && store === 'sessions') written.push(value);
      return put(store, key, value);
    };
    const { a, b } = await left(storage, () => (record = true));
    expect(written).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: a, front: true, standing: true }), expect.objectContaining({ key: b, front: false, standing: true })]),
    );
  });

  it.each([[['a', 'b']], [['b', 'a']]])('stands them as they were listed, the same one in front, asked for in the order %s', async (order) => {
    const { bridge, storage, a, b } = await left();
    const p = await loaded(bridge, storage);
    expect(p.host.putAway().map((x) => x.live)).toEqual([true, true]);
    for (const which of order) await back(p, which === 'a' ? a : b);
    expect(p.seen.sessions?.open.map((o) => o.key)).toEqual([a, b]);
    expect(p.seen.sessions?.front).toBe(a);
    expect(p.host.returning).toBeNull();
  });

  it('has what is said wait for the one that was in front', async () => {
    const { bridge, storage, a, b } = await left();
    const p = await loaded(bridge, storage);
    let arrived = false;
    void p.host.returning?.then(() => (arrived = true));
    await back(p, b);
    expect(arrived).toBe(false);
    await back(p, a);
    expect(arrived).toBe(true);
  });

  it('waits no longer once the player turns to another', async () => {
    const { bridge, storage, a, b } = await left();
    const p = await loaded(bridge, storage);
    await back(p, b);
    p.host.frontConvo(b);
    expect(p.host.returning).toBeNull();
    await back(p, a);
    expect(p.seen.sessions?.front).toBe(b);
  });

  it('stands them again when the bridge has lost their processes', async () => {
    const { storage, a, b } = await left();
    const p = await loaded(new FakeBridge(), storage);
    expect(Object.fromEntries(p.host.putAway().map((x) => [x.instance, x.live ?? false]))).toEqual({ [a]: true, [b]: true });
  });

  it('does not stand one that was put away', async () => {
    const { bridge, storage, a, b } = await left();
    const p = await loaded(bridge, storage);
    await back(p, a);
    await back(p, b);
    p.host.closePersona(b);
    p.host.dispose();
    const next = await loaded(bridge, storage);
    expect(Object.fromEntries(next.host.putAway().map((x) => [x.instance, x.live ?? false]))).toEqual({ [a]: true, [b]: false });
  });
});
