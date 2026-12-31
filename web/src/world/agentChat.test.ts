import { describe, expect, it } from 'vitest';
import {
  MAX_CHAT_MESSAGES,
  agentActivity,
  agentLabel,
  chatLine,
  chatOf,
  chatOfAgent,
  currentSessionName,
  PERSONA_CHOICE,
  withPersonas,
  mergeChat,
  nextTarget,
  readAgents,
  readChatHistory,
  readChatMessage,
  readSessions,
  talkTargetName,
  type AgentInfo,
  type ChatMessage,
} from './agentChat.ts';

const builder = { id: 'a2', name: 'Builder' };
const agents: AgentInfo[] = [
  { id: 'a1', name: 'Agent 1', client: 'claude-code', listening: true },
  { ...builder, listening: false },
];
const player = (id: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, at_ms: id, from: 'player', text: `ask ${id}`, ...extra });

describe('agent chat', () => {
  it('reads agents, dropping what is malformed and keeping names to one short line', () => {
    expect(readAgents(undefined)).toEqual([]);
    expect(
      readAgents([
        { id: 'a1', name: 'Agent 1', client: 'claude-code', listening: true },
        { id: 'a1', name: 'again' },
        { id: 'a3', name: `line\nbreak ${'x'.repeat(40)}`, listening: 'yes' },
        { id: 'a4', name: '' },
        { id: '', name: 'nobody' },
      ]),
    ).toEqual([
      { id: 'a1', name: 'Agent 1', client: 'claude-code', listening: true },
      { id: 'a3', name: 'line break xxxxxxxxxxxxx', listening: false },
      { id: 'a4', name: 'a4', listening: false },
    ]);
  });

  it('reads messages, and keeps the player-only parts off what an agent said', () => {
    expect(readChatMessage({ id: 1, from: 'friend', text: 'x' })).toBeNull();
    expect(readChatMessage({ id: 1, from: 'agent' })).toBeNull();
    expect(readChatMessage({ id: 3, at_ms: 9, from: 'agent', text: 'hi', agent: builder, spoken: true, panel: true, undelivered: true })).toEqual({
      id: 3, at_ms: 9, from: 'agent', text: 'hi', agent: builder,
    });
    expect(readChatMessage({ id: 4, from: 'player', text: 'x', spoken: true, taken_by: builder })).toEqual({
      id: 4, at_ms: 0, from: 'player', text: 'x', spoken: true, taken_by: builder,
    });
    expect(readChatMessage({ id: 5, from: 'player', text: 'x', panel: true })).toMatchObject({ panel: true });
    expect(readChatMessage({ id: 5, from: 'player', text: 'x', spoken: true, host: 'auto-approve\nis off' })).toMatchObject({ host: 'auto-approve is off' });
    expect(readChatMessage({ id: 5, from: 'agent', text: 'x', host: 'y' })).not.toHaveProperty('host');
    expect(readChatMessage({ id: 5, from: 'player', text: 'x', panel: 'yes' })).not.toHaveProperty('panel');
    const many = Array.from({ length: MAX_CHAT_MESSAGES + 5 }, (_, i) => player(i));
    expect(readChatHistory(many)).toHaveLength(MAX_CHAT_MESSAGES);
    expect(readChatHistory(many)[0].id).toBe(5);
  });

  it('adds a new message at the end and replaces a changed one in place', () => {
    const chat = [player(1), player(2)];
    expect(mergeChat(chat, player(3)).map((m) => m.id)).toEqual([1, 2, 3]);
    const merged = mergeChat(chat, player(1, { taken_by: builder }));
    expect(merged.map((m) => [m.id, m.taken_by?.id])).toEqual([[1, 'a2'], [2, undefined]]);
    const full = Array.from({ length: MAX_CHAT_MESSAGES }, (_, i) => player(i));
    expect(mergeChat(full, player(999))).toHaveLength(MAX_CHAT_MESSAGES);
  });

  it('names who gets the next request: the choice, else the hosted agent, else the only one', () => {
    const hosted = { id: 'acp', name: 'Claude Code', listening: true };
    expect(talkTargetName(agents, builder)).toBe('Builder');
    expect(talkTargetName([...agents, hosted], null)).toBe('Claude Code');
    expect(talkTargetName([agents[0]], null)).toBe('Agent 1');
    expect(talkTargetName(agents, null)).toBe('any agent');
    expect(talkTargetName([], null)).toBe('any agent');
  });

  it('reads the hosted agent\'s conversations, and names the one that is open', () => {
    const all = readSessions({
      sessions: [{ id: 's1', title: ' Red  ball\n spawn ', changed_ms: 5 }, { id: 's2', state: 'working' }, { id: '' }, 'x', { id: 's3', title: 7, changed_ms: 'now', state: 'dancing' }],
      current: 's2',
      can: true,
      archived: [{ id: 'a1', title: 'Put away', changed_ms: 2 }, { id: 's1' }, 5],
    });
    expect(all).toEqual({
      open: [],
      front: null,
      canArchive: true,
      // One that is listed is not also put away.
      archived: [{ id: 'a1', title: 'Put away', changedMs: 2 }],
      sessions: [{ id: 's1', title: 'Red ball spawn', changedMs: 5 }, { id: 's2', title: '', changedMs: 0, state: 'working' }, { id: 's3', title: '', changedMs: 0 }],
      current: 's2',
      can: true,
    });
    expect(currentSessionName(all)).toBe('Untitled conversation');
    expect(currentSessionName({ ...all, current: 's1' })).toBe('Red ball spawn');
    // One that is not in the list is a new one, with nothing in it yet.
    expect(readSessions({ sessions: [{ id: 's1' }], current: 'gone', can: true }).current).toBeNull();
    expect(currentSessionName(readSessions({ sessions: [], current: null, can: true }))).toBe('New conversation');
    expect(currentSessionName(readSessions({ sessions: 'no' }))).toBeNull();
    expect(currentSessionName(null)).toBeNull();
    expect(readSessions({ sessions: Array.from({ length: 20 }, (_, i) => ({ id: `s${i}` })), can: true }).sessions).toHaveLength(9);
  });

  it('reads which conversations are open, and gives each window its own lines, whole', () => {
    const all = readSessions({
      sessions: [], can: true, front: 'c2',
      open: [{ key: 'c1', id: 's1', title: ' Red  ball ', state: 'working', can_desktop: true, paused: true }, { key: 'c2', id: null, state: 'dancing', can_desktop: 'yes' }, { key: 'x' }, { key: 'c1' }, { key: 'c3', id: 's3', state: 'desktop' }, 7],
    });
    expect(all.open).toEqual([
      { key: 'c1', id: 's1', title: 'Red ball', state: 'working', canDesktop: true, paused: true },
      { key: 'c2', id: null, title: '', state: 'ready', canDesktop: false },
      { key: 'c3', id: 's3', title: '', state: 'desktop', canDesktop: false },
    ]);
    expect(all.front).toBe('c2');
    expect(readSessions({ open: [{ key: 'c1' }], front: 'c9' }).front).toBeNull();

    const line = (id: number, text: string, convo?: string): ChatMessage => readChatMessage({ id, from: 'agent', text, convo })!;
    const chat = [line(1, 'one', 'c1'), line(2, 'lobby'), line(3, 'two', 'c2'), line(4, 'bad', 'nope')];
    expect(chat[3].convo).toBeUndefined();
    expect(chatOf(chat, 'c1', 'c2').map((m) => m.text)).toEqual(['one']);
    // What is of no conversation stands with the one the player talks to.
    expect(chatOf(chat, 'c2', 'c2').map((m) => m.text)).toEqual(['lobby', 'two', 'bad']);
    expect(chatOf(chat, null, null)).toBe(chat);

    // What was said before the conversation was opened is told as that.
    const old = readChatMessage({ id: 9, from: 'player', text: 'hello', convo: 'c1', past: true, taken_by: { id: 'acp', name: 'A' } })!;
    expect(chatLine(old)).toEqual({ who: 'You', text: 'hello', status: 'earlier', failed: false });
  });

  it('steps through any agent and then each one, and back to any when the choice has left', () => {
    expect(nextTarget(agents, null)).toBe('a1');
    expect(nextTarget(agents, 'a1')).toBe('a2');
    expect(nextTarget(agents, 'a2')).toBeNull();
    expect(nextTarget(agents, 'gone')).toBeNull();
    expect(nextTarget([], null)).toBeNull();
  });

  it('says what an agent is doing, and reads a silent one as such', () => {
    const [silent] = readAgents([{ id: 'a5', name: 'Gone?', listening: false, silent: true }]);
    expect([agents[0], agents[1], silent].map((a) => agentActivity(a))).toEqual(['listening', 'busy', 'silent for a while']);
    const hosted = { id: 'acp', name: 'Mock', listening: false };
    expect([agentActivity(hosted, 'working'), agentActivity(hosted, 'error'), agentActivity(agents[1], 'error')]).toEqual(['busy', 'not running', 'busy']);
  });

  it('reads what an agent said of its task, and nothing that is not one', () => {
    const read = readAgents([
      { id: 'a1', name: 'Voice picker', listening: false, task: { status: 'finished', thread: `thread\n12 ${'x'.repeat(100)}` } },
      { id: 'a2', name: 'Golf', listening: false, task: { status: 'working' } },
      { id: 'a3', name: 'Odd', listening: false, task: { status: 'resting' } },
      { id: 'a4', name: 'Older bridge', listening: false },
    ]);
    expect(read[0].task?.status).toBe('finished');
    expect(read[0].task?.thread).toHaveLength(80);
    expect(read[0].task?.thread).toMatch(/^thread 12 x+$/);
    expect(read[1].task).toEqual({ status: 'working' });
    expect(read[2].task).toBeUndefined();
    expect(read[3].task).toBeUndefined();
    expect(read.map((a) => agentActivity(a))).toEqual(['finished', 'working', 'busy', 'busy']);
  });

  it('names an agent with its program unless the name already says it', () => {
    expect(agentLabel(agents[0])).toBe('Agent 1 (claude-code)');
    expect(agentLabel(agents[1])).toBe('Builder');
    expect(agentLabel({ id: 'a3', name: 'claude-code 2', client: 'claude-code', listening: false })).toBe('claude-code 2');
  });

  it('puts into words whom a request was for and where it is', () => {
    expect(chatLine(player(1))).toEqual({ who: 'You', text: 'ask 1', status: 'waiting to be picked up', failed: false });
    expect(chatLine(player(1, { taken_by: builder })).status).toBe('received by Builder');
    expect(chatLine(player(1, { agent: builder, taken_by: builder, spoken: true }))).toMatchObject({
      who: 'You → Builder', status: 'spoken · received',
    });
    expect(chatLine(player(1, { agent: builder, taken_by: builder, panel: true })).status).toBe('from your panel · received');
    // What a game told an agent is not put in the player's mouth.
    expect(chatLine(player(1, { agent: builder, taken_by: builder, rules: 'oxo' })).who).toBe('Game “oxo” → Builder');
    expect(chatLine(player(1, { agent: builder, undelivered: true }))).toMatchObject({
      status: 'not delivered: Builder is gone', failed: true,
    });
    // The hosted agent takes one request at a time and is still there when it refuses one.
    expect(chatLine(player(1, { agent: { id: 'acp', name: 'Mock' }, undelivered: true })).status).toBe('not delivered: Mock is not running, or too many were waiting');
    expect(chatLine(player(1, { spoken: true, host: 'auto-approve is off' }))).toMatchObject({ who: 'You → lobby', status: 'spoken · auto-approve is off', failed: false });
    expect(chatLine(player(1, { undelivered: true })).status).toBe('not delivered: too many were waiting');
    expect(chatLine({ id: 2, at_ms: 0, from: 'agent', text: 'Done.', agent: builder })).toEqual({
      who: 'Builder', text: 'Done.', status: '', failed: false,
    });
  });
});

describe('the lines of one agent', () => {
  const m = (id: number, more: Partial<ChatMessage>): ChatMessage => ({ id, at_ms: id, from: 'player', text: `${id}`, ...more });
  const chat = [
    m(1, { agent: { id: 'a1', name: 'One' } }),
    m(2, { from: 'agent', agent: { id: 'a2', name: 'Two' } }),
    m(3, { taken_by: { id: 'a2', name: 'Two' } }),
    m(4, {}),
    m(5, { convo: 'c2' }),
  ];
  const ids = (list: readonly ChatMessage[]) => list.map((x) => x.id);

  it('are those it said, was asked or took, and what waits for anyone only with the one talked to', () => {
    expect(ids(chatOfAgent(chat, { id: 'a1' }, false, null))).toEqual([1]);
    expect(ids(chatOfAgent(chat, { id: 'a2' }, true, null))).toEqual([2, 3, 4]);
  });

  it('leaves what another agent said or was told out of a conversation’s window', () => {
    const line = (id: number, more: object): ChatMessage => readChatMessage({ id, from: 'agent', text: 'x', convo: 'c1', ...more })!;
    const stored = [
      line(1, { agent: { id: 'acp', name: 'Watch Check' } }),
      line(2, { agent: { id: 'a2', name: 'Bowling Builder' } }),
      line(3, { from: 'player', taken_by: { id: 'a2', name: 'Bowling Builder' } }),
      line(4, { from: 'player' }),
    ];
    expect(ids(chatOfAgent(stored, { id: 'acp', convo: 'c1' }, true, 'c1'))).toEqual([1, 4]);
  });

  it('are its conversation’s for the hosted agent', () => {
    expect(ids(chatOfAgent(chat, { id: 'acp', convo: 'c2' }, false, 'c1'))).toEqual([5]);
    expect(ids(chatOfAgent(chat, { id: 'acp' }, true, null))).toEqual([4, 5]);
  });
});

describe('the personas among the conversations', () => {
  const all = readSessions({
    sessions: [{ id: 's1', title: 'Red ball' }],
    current: null,
    can: true,
    open: [
      { key: 'c1', id: 's1', title: 'Red ball', state: 'ready' },
      { key: 'c2', id: 'p1', title: 'Poet', state: 'ready', persona: true },
    ],
    front: 'c2',
    archived: [],
  });

  it('lists a persona by the key it is open under, and marks it when it is in front', () => {
    const choices = withPersonas(all);
    expect(choices.sessions.map((s) => s.id)).toEqual([`${PERSONA_CHOICE}c2`, 's1']);
    expect(choices.current).toBe(`${PERSONA_CHOICE}c2`);
    expect(choices.canArchive).toBe(false);
    expect(currentSessionName(choices)).toBe('Persona: Poet');
  });

  it('leaves the list alone without personas', () => {
    const plain = { ...all, open: all.open.filter((o) => !o.persona) };
    expect(withPersonas(plain)).toBe(plain);
  });
});
