import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostedAgent } from '../../agentUi/types.ts';
import type { AgentSessions } from '../../world/agentChat.ts';
import type { AgentReply } from '../../world/agentLink.ts';
import type { MinimalStorage } from '../contracts.ts';
import { FakeBridge, memoryStorage, type FakeAgent } from './fake.testhelper.ts';
import { createAcpHost, MAX_OPEN, MAX_WAITING, type AcpHostOptions, type MinimalAcpHost } from './slots.ts';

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
    const agent = await ask(p, 'run it');
    const run = { kind: 'execute', title: 'Run', rawInput: { command: 'make' } };
    const first = agent.ask(run);
    await wait(() => expect(p.seen.agent?.status).toBe('waiting-permission'));
    const question = p.seen.agent?.permission;
    expect(question?.detail).toEqual(['command: make']);
    p.host.setAutoApprove({ on: true });
    const confirm = p.host.hostedAgent?.confirm?.id ?? '';
    expect(agent.answerTo(first)).toBeUndefined();
    p.host.setAutoApprove({ on: true, id: confirm, permissionId: question?.id ?? '' });
    await wait(() => expect(agent.answerTo(first)).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } }));
    const second = agent.ask(run);
    await wait(() => expect(agent.answerTo(second)).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } }));
    p.host.setAutoApprove({ on: false });
    const third = agent.ask(run);
    await wait(() => expect(p.host.hostedAgent?.permission).toBeDefined());
    p.host.answerPermission(p.host.hostedAgent?.permission?.id ?? '', 'o2');
    await wait(() => expect(agent.answerTo(third)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } }));
  });
});

describe('conversations', () => {
  it('runs several at once, and keeps no more than four', async () => {
    const p = await opened();
    const busy: FakeAgent[] = [await ask(p, 'job 0')];
    for (let i = 1; i < MAX_OPEN; i++) {
      expect(p.host.openSession(null)).toBe(true);
      await ready(p);
      busy.push(await ask(p, `job ${i}`));
    }
    expect(p.seen.sessions?.open).toHaveLength(MAX_OPEN);
    expect(p.seen.sessions?.open.map((o) => o.state)).toEqual(Array(MAX_OPEN).fill('working'));
    expect(p.host.openSession(null)).toBe(false);
    expect(p.said.at(-1)).toContain('open and busy');
    // One that finishes makes room, and is still listed.
    await answer(p, busy[0] as FakeAgent);
    expect(p.host.openSession(null)).toBe(true);
    await ready(p);
    expect(p.seen.sessions?.open).toHaveLength(MAX_OPEN);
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
    const question = agent.ask({ kind: 'execute', title: 'Run', rawInput: { command: 'make' } });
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
    expect(p.host.selectProvider('codex')).toBe(true);
    await ready(p);
    expect(p.host.providers.active).toBe('codex');
    expect(p.bridge.agents).toHaveLength(1);
    expect(p.seen.sessions?.sessions).toEqual([]);
    expect(p.host.selectProvider('nobody')).toBe(false);
    await prompted(await ask(p, 'hello'));
  });
});
