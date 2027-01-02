import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostedAgent } from '../../../agentUi/types.ts';
import { HOSTED_AGENT_ID, type AgentSessions } from '../../agentChat.ts';
import { talkables } from '../../body/agentBodies.ts';
import type { AgentReply } from '../../agentLink.ts';
import { knowPlayers } from '../../../ui/guest.ts';
import type { MinimalStorage } from '../../../minimalBridge/contracts.ts';
import { FakeAgent, FakeBridge, memoryStorage } from './fake.testhelper.ts';
import type { AcpHostOptions, MinimalAcpHost } from './hostContract.ts';
import { MAX_WAITING } from './requests.ts';
import { createAcpHost, MAX_INSTANCES } from './slots.ts';

const hosts: MinimalAcpHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose();
  FakeAgent.reset();
});

const AUTO = [{ id: 'auto', name: 'Auto', description: 'Claude handles permission decisions' }];
/** Every mode the agent was asked for, in order. */
const modesAsked = (agent: FakeAgent): unknown[] => agent.received.filter((m) => m.method === 'session/set_mode').map((m) => (m.params as { modeId: unknown }).modeId);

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

  it('lists the modes the agent offers, and takes the one chosen only after a yes', async () => {
    FakeAgent.extraModes = AUTO;
    const p = await opened();
    const agent = p.bridge.agent;
    expect(p.host.hostedAgent?.permissions).toEqual({
      current: 'default',
      options: [
        { value: 'default', name: 'default', note: 'asks every time' },
        { value: 'acceptEdits', name: 'acceptEdits', note: 'edits files without asking' },
        { value: 'plan', name: 'plan', note: 'plans only' },
        { value: 'auto', name: 'Auto', note: 'decides routine things itself, asks about the rest' },
      ],
    });
    // One that does not ask about everything is asked about first, in words that say what it does.
    expect(p.host.setPermissionMode({ on: true, mode: 'auto' })).toBe(true);
    const confirm = p.host.hostedAgent?.confirm;
    expect(confirm?.title).toBe('In the mode "Auto", Fake will decide routine things itself, using its own safety check, and ask you about the rest. Turn it on?');
    expect(agent.mode).toBe('default');
    // A no leaves it as it was.
    p.host.setPermissionMode({ on: false });
    expect(p.host.hostedAgent?.confirm).toBeUndefined();
    expect(p.host.setPermissionMode({ on: true, id: confirm?.id ?? '' })).toBe(false);
    expect(agent.mode).toBe('default');
    p.host.setPermissionMode({ on: true, mode: 'auto' });
    p.host.setPermissionMode({ on: true, id: p.host.hostedAgent?.confirm?.id ?? '' });
    await wait(() => expect(agent.mode).toBe('auto'));
    await wait(() => expect(p.host.hostedAgent?.permissions?.current).toBe('auto'));
    expect(p.host.hostedAgent?.permission_note).toBeUndefined();
    // One that asks about everything, or only plans, needs no question.
    expect(p.host.setPermissionMode({ on: true, mode: 'plan' })).toBe(true);
    expect(p.host.hostedAgent?.confirm).toBeUndefined();
    await wait(() => expect(agent.mode).toBe('plan'));
    p.host.setPermissionMode({ on: true, mode: 'default' });
    await wait(() => expect(agent.mode).toBe('default'));
    // Only what the agent itself offers.
    expect(p.host.setPermissionMode({ on: true, mode: 'bypassPermissions' })).toBe(false);
    expect(modesAsked(agent)).toEqual(['auto', 'plan', 'default']);
  });

  it('answers nothing in the player’s place, in whichever mode the agent is', async () => {
    FakeAgent.extraModes = AUTO;
    const p = await opened();
    const agent = await ask(p, 'edit it');
    const edit = { kind: 'edit', title: 'Edit notes', locations: [{ path: '/work/notes.txt' }], rawInput: { file_path: '/work/notes.txt', new_string: 'hi' } };
    const first = agent.ask(edit);
    await wait(() => expect(p.seen.agent?.status).toBe('waiting-permission'));
    const question = p.seen.agent?.permission;
    expect(question?.detail).toContain('file: notes.txt');
    // Chosen while a question waits: the player may have that one allowed with it, once.
    p.host.setPermissionMode({ on: true, mode: 'auto' });
    expect(agent.answerTo(first)).toBeUndefined();
    p.host.setPermissionMode({ on: true, id: p.host.hostedAgent?.confirm?.id ?? '', permissionId: question?.id ?? '' });
    await wait(() => expect(agent.answerTo(first)).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } }));
    // In a running turn too: the agent is in its auto mode from here.
    await wait(() => expect(agent.mode).toBe('auto'));
    // What it still asks is the player's to answer.
    const second = agent.ask(edit);
    await wait(() => expect(p.host.hostedAgent?.permission).toBeDefined());
    expect(agent.answerTo(second)).toBeUndefined();
    p.host.answerPermission(p.host.hostedAgent?.permission?.id ?? '', 'o2');
    await wait(() => expect(agent.answerTo(second)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } }));
    // What the sandbox denies stays denied, and is not asked about.
    const blockedCmd = agent.ask({ kind: 'execute', title: 'Run', rawInput: { command: 'rm -rf /' } });
    const blockedRead = agent.ask({ kind: 'read', locations: [{ path: '/etc/passwd' }] });
    await wait(() => expect(agent.answerTo(blockedCmd)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } }));
    await wait(() => expect(agent.answerTo(blockedRead)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } }));
  });

  it('puts the agent back into the mode chosen when it leaves it', async () => {
    FakeAgent.extraModes = AUTO;
    const p = await opened();
    const agent = p.bridge.agent;
    p.host.setPermissionMode({ on: true, mode: 'auto' });
    p.host.setPermissionMode({ on: true, id: p.host.hostedAgent?.confirm?.id ?? '' });
    await wait(() => expect(agent.mode).toBe('auto'));
    agent.mode = 'acceptEdits';
    agent.update({ sessionUpdate: 'current_mode_update', currentModeId: 'acceptEdits' });
    await wait(() => expect(modesAsked(agent)).toEqual(['auto', 'auto']));
    await wait(() => expect(p.host.hostedAgent?.mode).toBe('Auto'));
  });

  it('falls back to the mode that asks, and says so, when the agent does not take the one chosen', async () => {
    FakeAgent.extraModes = AUTO;
    FakeAgent.refuses = 'auto';
    const p = await opened();
    const agent = p.bridge.agent;
    const choose = (): void => {
      p.host.setPermissionMode({ on: true, mode: 'auto' });
      p.host.setPermissionMode({ on: true, id: p.host.hostedAgent?.confirm?.id ?? '' });
    };
    choose();
    await wait(() => expect(p.host.hostedAgent?.permission_note).toContain('did not go into the mode "auto"'));
    expect(p.host.hostedAgent?.permission_note).toContain('so it asks you every time');
    expect(agent.mode).toBe('default');
    expect(p.host.hostedAgent?.permissions?.current).toBe('default');
    expect(p.host.hostedAgent?.status).toBe('idle');

    // One that answers with another mode is not left there: Claude Code takes "Accept edits" on a model without Auto.
    FakeAgent.refuses = null;
    FakeAgent.lands = { auto: 'acceptEdits' };
    p.host.setPermissionMode({ on: true, mode: 'default' });
    choose();
    await wait(() => expect(p.host.hostedAgent?.permission_note).toContain('it went into "acceptEdits" instead'));
    await wait(() => expect(agent.mode).toBe('default'));
    expect(p.host.hostedAgent?.status).toBe('idle');
    // Asked once, not at every turn.
    const asked = modesAsked(agent).length;
    const turn = await ask(p, 'go on');
    turn.finish();
    await wait(() => expect(p.host.hostedAgent?.status).toBe('idle'));
    expect(modesAsked(agent)).toHaveLength(asked);
  });

  it('says so for an agent that has not got the mode chosen, which then asks every time', async () => {
    const storage = memoryStorage();
    await storage.put('prefs', 'prefs', { version: 1, video: {}, auto_approve: false, lend: false, remotes: [], permission_modes: { claude: 'auto' } });
    const p = await opened(undefined, storage);
    const agent = p.bridge.agent;
    expect(agent.mode).toBe('default');
    expect(modesAsked(agent)).toEqual([]);
    expect(p.host.hostedAgent?.permission_note).toBe('Fake has no mode "auto", so it asks you every time.');
    expect(p.host.hostedAgent?.permissions?.current).toBe('default');
    // The old switch stands for that mode alone: with none, there is nothing to switch on.
    expect(p.host.setPermissionMode({ on: true })).toBe(false);
  });
});

describe('the mode chosen for an agent, and personas', () => {
  const EDIT = { kind: 'edit', title: 'Edit notes', locations: [{ path: '/work/notes.txt' }], rawInput: { file_path: '/work/notes.txt', new_string: 'hi' } };
  const stored = (storage: MinimalStorage, auto_approve: boolean, permission_modes?: Record<string, string>): Promise<void> =>
    storage.put('prefs', 'prefs', { version: 1, video: {}, auto_approve, lend: false, remotes: [], ...(permission_modes ? { permission_modes } : {}) });
  const choose = (p: Page, mode: string): void => {
    p.host.setPermissionMode({ on: true, mode });
    p.host.setPermissionMode({ on: true, id: p.host.hostedAgent?.confirm?.id ?? '' });
  };
  const agentWith = (p: Page, text: string): Promise<FakeAgent> =>
    wait(() => {
      const found = p.bridge.agents.find((a) => a.prompt?.text.includes(text));
      expect(found).toBeDefined();
      return found as FakeAgent;
    });
  /** A question that the player is asked. */
  const asked = async (p: Page, agent: FakeAgent): Promise<void> => {
    const question = agent.ask(EDIT);
    await wait(() => expect(p.host.hostedAgent?.permission).toBeDefined());
    expect(agent.answerTo(question)).toBeUndefined();
    p.host.answerPermission(p.host.hostedAgent?.permission?.id ?? '', 'o2');
    await wait(() => expect(agent.answerTo(question)).toBeDefined());
  };

  it('holds for every persona on that agent, and a persona keeps the mode its owner allowed it', async () => {
    FakeAgent.extraModes = AUTO;
    const p = await opened();
    const convo = await p.host.openPersona('claude', scout(), true);
    const agent = await ask(p, 'edit it');
    expect(agent.mode).toBe('default');
    choose(p, 'auto');
    expect(p.host.anyUnasked).toBe(true);
    await wait(() => expect(agent.mode).toBe('auto'));
    // Asked all the same where it asks.
    await asked(p, agent);
    // Every agent asks again: the old switch, off.
    p.host.setPermissionMode({ on: false });
    expect(p.host.anyUnasked).toBe(false);
    await wait(() => expect(agent.mode).toBe('default'));
    agent.finish();

    // Nothing chosen for the agent: the one its owner allowed a mode still runs in it.
    p.host.closePersona(convo);
    await p.host.openPersona('claude', { ...scout('v2'), id: 'trusted', mode: 'acceptEdits' }, true);
    expect(p.host.prompt('now yours')).toBe(true);
    const trusted = await agentWith(p, 'now yours');
    expect(trusted.mode).toBe('acceptEdits');
    await asked(p, trusted);
  });

  it('is kept for each agent, shown with nobody in the room, and taken again at the next start', async () => {
    FakeAgent.extraModes = AUTO;
    const bridge = new FakeBridge();
    const storage = memoryStorage();
    const first = await opened(bridge, storage);
    choose(first, 'auto');
    await wait(() => expect(first.bridge.agent.mode).toBe('auto'));
    await wait(async () => expect((await storage.get('prefs', 'prefs'))?.permission_modes).toEqual({ claude: 'auto' }));
    first.host.dispose();
    for (const [handle] of bridge.processes) bridge.exit(handle);

    const p = page(new FakeBridge(), storage, { personasOnly: true });
    await p.host.attach();
    expect(p.host.hostedAgent).toBeNull();
    expect(p.host.anyUnasked).toBe(true);
    // What it offered last, before it has started again; and nothing of it for another agent.
    expect(p.host.permissionsOf('claude')).toMatchObject({ current: 'auto' });
    expect(p.host.permissionsOf('codex')).toEqual({ current: 'default', options: [{ value: 'default', name: 'Ask every time', note: 'asks every time' }] });
    await p.host.openPersona('claude', scout(), true);
    const agent = await ask(p, 'edit it');
    expect(agent.mode).toBe('auto');
    expect(modesAsked(agent)).toEqual(['auto']);
    await asked(p, agent);
  });

  it('takes the old switch as the agent’s auto mode, and as nothing more', async () => {
    FakeAgent.extraModes = AUTO;
    const storage = memoryStorage();
    await stored(storage, true);
    const p = await opened(undefined, storage);
    expect(p.bridge.agent.mode).toBe('auto');
    expect(modesAsked(p.bridge.agent)).toEqual(['auto']);
    expect(p.host.hostedAgent?.permissions?.current).toBe('auto');
    p.host.dispose();

    // An agent without that mode asks, whatever else it offers.
    FakeAgent.extraModes = [{ id: 'bypassPermissions', name: 'Bypass permissions' }, { id: 'yolo' }];
    const other = await opened(undefined, storage);
    expect(other.bridge.agent.mode).toBe('default');
    expect(modesAsked(other.bridge.agent)).toEqual([]);
    expect(other.host.hostedAgent?.permission_note).toContain('has no mode "auto"');

    // Off was off.
    FakeAgent.extraModes = AUTO;
    const off = memoryStorage();
    await stored(off, false);
    const asking = await opened(undefined, off);
    expect(asking.bridge.agent.mode).toBe('default');
    expect(asking.host.anyUnasked).toBe(false);
  });

  it('asks in a turn of the friend’s, also one that was running when the page was left', async () => {
    FakeAgent.extraModes = AUTO;
    const bridge = new FakeBridge();
    const storage = memoryStorage();
    await stored(storage, false, { claude: 'auto' });
    const first = await opened(bridge, storage);
    const convo = await first.host.openPersona('claude', { ...scout(), mode: 'auto' }, true);
    expect(first.host.prompt('theirs', { player: 'friend' })).toBe(true);
    const agent = await agentWith(first, 'theirs');
    // Its owner's choice, and a mode given to the persona as it is, are for its owner's turns.
    expect(agent.mode).toBe('default');
    await asked(first, agent);
    first.host.dispose();
    const second = await opened(bridge, storage);
    await second.host.openPersona('claude', { ...scout(), mode: 'auto' }, true, { instance: convo });
    expect(agent.mode).toBe('default');
    await asked(second, agent);
    // The owner's next turn is in the mode they chose again.
    agent.finish();
    await wait(() => expect(second.host.stateOfConvo(convo)).toBe('ready'));
    expect(second.host.prompt('mine again', { convo })).toBe(true);
    await agentWith(second, 'mine again');
    expect(agent.mode).toBe('auto');
  });
});

describe('whom a request is from', () => {
  afterEach(() => knowPlayers(() => ({ mine: '', friend: '' })));

  it('says so by name, also for one that waited, and the friend’s is not in the mode its owner chose', async () => {
    FakeAgent.extraModes = AUTO;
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
    // The old switch, by voice: the agent's auto mode, after a yes.
    p.host.setPermissionMode({ on: true });
    p.host.setPermissionMode({ on: true, id: p.host.hostedAgent?.confirm?.id ?? '' });
    const edit = { kind: 'edit', title: 'Edit notes', locations: [{ path: '/work/notes.txt' }], rawInput: { file_path: '/work/notes.txt', new_string: 'hi' } };
    await wait(() => expect(agent.mode).toBe('auto'));
    // It waits behind the owner's turn, and is still the friend's when its own turn comes.
    expect(p.host.prompt('then theirs', { player: 'friend' })).toBe(true);
    agent.finish();
    await wait(() => expect(agent.prompt?.text).toContain('From Sam, the other player, not your owner.'));
    expect(turns).toEqual(['mine', 'friend']);
    expect(agent.mode).toBe('default');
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

  it('stops a busy agent for what a player says, and gives it that at once with what it was at', async () => {
    const open = vi.fn((_convo: string) => ['Your conversation is still open.']);
    const p = await opened(undefined, undefined, { stillOpen: open });
    const agent = await ask(p, 'go and compliment Carl');
    p.host.prompt('the timer');
    const say = (text: string, player: 'mine' | 'friend' = 'mine'): boolean => p.host.prompt(text, { said: true, player });
    const told = (text: string): Promise<void> => vi.waitFor(() => expect(agent.prompt?.text.startsWith(text)).toBe(true));
    say('start a conversation');
    await told('start a conversation');
    expect(agent.received.filter((m) => m.method === 'session/cancel')).toHaveLength(1);
    expect(agent.prompt?.text).toContain('You were at: "go and compliment Carl".');
    expect(agent.prompt?.text).toContain('Your conversation is still open.');
    // Stopped once more: nothing of before is lost, and what comes in pieces is one request.
    say('and then');
    say('build a tower');
    await told('and then\n\nbuild a tower');
    expect(agent.prompt?.text).toContain('You were at: "go and compliment Carl start a conversation".');
    agent.finish();
    await told('the timer');
    expect(agent.prompt?.text).toBe('the timer');
    agent.finish();
    expect(p.host.hostedAgent?.status).not.toBe('error');
  });

  it('gives an agent as one request what was said before it had read the first of it', async () => {
    const p = await opened();
    for (const text of ['go to Carl', 'start a conversation', 'and be kind']) expect(p.host.prompt(text, { said: true, player: 'mine' })).toBe(true);
    const agent = p.bridge.agent;
    await wait(() => expect(agent.prompt?.text).toContain('go to Carl\n\nstart a conversation\n\nand be kind'));
    expect(agent.prompt?.text).not.toContain('You were stopped');
    expect(agent.received.filter((m) => m.method === 'session/prompt')).toHaveLength(1);
  });

  it('goes on as the friend’s turn where it was theirs that an owner’s words stopped', async () => {
    const turns: unknown[] = [];
    const p = await opened(undefined, undefined, { onTurn: (_convo, phase, player) => { if (phase === 'begin') turns.push(player); } });
    expect(p.host.prompt('theirs', { said: true, player: 'friend' })).toBe(true);
    const agent = p.bridge.agent;
    await wait(() => expect(agent.prompt?.text).toContain('theirs'));
    // Kept while it waits for an OK, and joined by what stops it after that.
    const question = agent.ask({ kind: 'edit', title: 'Edit notes', locations: [{ path: '/work/notes.txt' }], rawInput: { file_path: '/work/notes.txt', new_string: 'hi' } });
    await wait(() => expect(p.host.hostedAgent?.permission).toBeDefined());
    p.host.prompt('wait', { said: true, player: 'mine' });
    p.host.answerPermission(p.host.hostedAgent!.permission!.id);
    await wait(() => expect(agent.answerTo(question)).toBeDefined());
    p.host.prompt('do it in blue', { said: true, player: 'mine' });
    await wait(() => expect(agent.prompt?.text).toMatch(/^wait\n\ndo it in blue/));
    expect(turns).toEqual(['friend', 'friend']);
  });

  it('does not stop an agent that waits for an OK', async () => {
    const p = await opened();
    const agent = await ask(p, 'change the file');
    agent.ask({ kind: 'edit', title: 'Edit notes', locations: [{ path: '/work/notes.txt' }], rawInput: { file_path: '/work/notes.txt', new_string: 'hi' } });
    await wait(() => expect(p.host.hostedAgent?.permission).toBeDefined());
    p.host.prompt('be careful', { said: true, player: 'mine' });
    expect(p.host.hostedAgent?.permission).toBeDefined();
    expect(agent.received.map((m) => m.method)).not.toContain('session/cancel');
    agent.finish();
    await wait(() => expect(agent.prompt?.text).toContain('said during the turn before this one'));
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

const scout = (version = 'v1') => ({ id: 'scout', version, name: 'Scout', instructions: 'Be brief.', mode: null as string | null });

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

  it('goes on as the one that stood there when it is started with no instance named', async () => {
    const { bridge, storage, a } = await left();
    const p = await loaded(bridge, storage);
    // The one that had the front, whichever was changed last.
    expect(await p.host.openPersona('claude', whole, true)).toBe(a);
    expect(p.seen.sessions?.open.map((o) => o.name)).toEqual(['Scout']);
  });

  it('leaves no second one standing where a changed one is started in place of those that could not come back', async () => {
    const { bridge, storage, a, b } = await left();
    const p = await loaded(bridge, storage);
    const changed = { ...whole, version: 'v2' };
    const next = await p.host.openPersona('claude', changed, true, { instead: [a, b] });
    expect([a, b]).not.toContain(next);
    await ready(p);
    await answer(p, await ask(p, 'the west door'), 'west');
    expect(p.seen.sessions?.open.map((o) => o.name)).toEqual(['Scout']);
    // They are put away, to be brought back by whoever wants them: nothing is deleted.
    expect(Object.fromEntries(p.host.putAway().map((x) => [x.instance, x.live ?? false]))).toEqual({ [a]: false, [b]: false });
    p.host.dispose();
    const after = await loaded(bridge, storage);
    expect(after.host.putAway().filter((x) => x.live).map((x) => x.instance)).toEqual([next]);
  });

  it('puts away the earlier of two that are marked as standing under one number, as a page from before left them', async () => {
    const { bridge, storage, a, b } = await left();
    const records = (await storage.list('sessions')) as Array<{ id: string; key?: string; nth?: number }>;
    const second = records.find((r) => r.key === b)!;
    expect(second.nth).toBe(2);
    await storage.put('sessions', second.id, { ...second, nth: 1 } as never);
    const p = await loaded(bridge, storage);
    expect(Object.fromEntries(p.host.putAway().map((x) => [x.instance, x.live ?? false]))).toEqual({ [a]: false, [b]: true });
  });
});
