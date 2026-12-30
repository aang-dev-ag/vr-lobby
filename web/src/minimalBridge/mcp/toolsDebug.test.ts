import { afterEach, describe, expect, it } from 'vitest';
import { debugEvents } from '../../diag/debugLog.ts';
import type { AgentSessions } from '../../world/agentChat.ts';
import type { AcpRecord } from '../acp/records.ts';
import { jsonOf, memoryStorage, setup, textOf } from './mcp.testhelper.ts';
import { createDebugRecorder, createDebugTool, type DebugToolOptions } from './toolsDebug.ts';

const made: Array<{ dispose(): void }> = [];
afterEach(() => {
  for (const room of made.splice(0)) room.dispose();
});

const SECRET = 'SECRET';

const sessions: AgentSessions = {
  sessions: [],
  current: null,
  can: true,
  open: [{ key: 'c1', id: 'acp-1', name: 'Scout', title: `${SECRET} title`, state: 'ready', canDesktop: false, persona: true, home: 'instance:c1' }],
  front: 'c1',
  archived: [],
  canArchive: true,
};

async function room() {
  const storage = memoryStorage();
  const record: AcpRecord = {
    id: 'acp-1',
    source: 'opencode',
    key: 'c1',
    archived: false,
    title: `${SECRET} title`,
    updated_ms: 2,
    waiting: [{ text: `${SECRET} asked`, context: `${SECRET} context` }],
    live: { handle_id: 'h1', tag: `${SECRET}-tag` } as NonNullable<AcpRecord['live']>,
  };
  await storage.put('sessions', record.id, record);
  await storage.put('sessions', 'acp-0', { id: 'acp-0', source: 'opencode', archived: true, updated_ms: 1, forgotten: true } as AcpRecord);
  const t = await setup({ storage });
  made.push(t);
  const options: DebugToolOptions = {
    storage,
    acp: {
      sessions,
      instanceOf: () => ({ id: 'scout', version: `${SECRET}-version`, rev: 1, persona: 'Scout', name: 'Scout' }),
      putAway: () => [{ instance: 'c2', name: 'Scout 2', title: `${SECRET} title`, persona: { id: 'scout', instructions: `${SECRET} instructions` } as never }],
    },
    agents: () => t.hub.agents(),
  };
  t.host.addTools(createDebugTool(options));
  return t;
}

describe('lobby_debug', () => {
  it('tells an agent that connected by itself how the page is, without anything said or secret', async () => {
    const t = await room();
    expect((await t.rpc('tools/list')).result.tools.map((tool: { name: string }) => tool.name)).toContain('lobby_debug');
    const result = await t.call('lobby_debug', { limit: 5 });
    expect(textOf(result)).not.toContain(SECRET);
    expect(jsonOf(result)).toMatchObject({
      build: 'dev',
      conversations: { front: 'c1', open: [{ key: 'c1', name: 'Scout', state: 'ready', instance_of: 'scout' }] },
      persona_instances_put_away: [{ instance: 'c2', persona: 'scout', name: 'Scout 2' }],
      records: { kept_total: 1, kept: [{ id: 'acp-1', key: 'c1' }], forgotten_total: 1, forgotten: ['acp-0'] },
    });
    // Looking is not acting: no agent appears in the room, and no puppet is made for one.
    expect(t.hub.agents()).toEqual([]);
    expect(t.gated).toEqual([]);
  });

  it('is neither listed for nor run by a process the page started', async () => {
    const t = await room();
    t.frame({ type: 'mcp.session_open', session_id: 'own', tag: 'acp-123' });
    expect((await t.rpc('tools/list', {}, 'own')).result.tools.map((tool: { name: string }) => tool.name)).not.toContain('lobby_debug');
    await expect(t.call('lobby_debug', {}, 'own')).rejects.toThrow('unknown tool');
  });

  it('gives events only when asked to', async () => {
    const t = await room();
    const out = jsonOf(await t.call('lobby_debug', { snapshot: false, since: 0, limit: 1 }));
    expect(out.records).toBeUndefined();
    expect(out.events).toHaveLength(1);
  });
});

describe('the recorder', () => {
  it('writes down only what changed, and no title', () => {
    const from = debugEvents(1).next;
    const recorder = createDebugRecorder();
    recorder.sessions(sessions);
    recorder.sessions(sessions);
    recorder.sessions({ ...sessions, open: [{ ...sessions.open[0], state: 'working' }] });
    recorder.sessions({ ...sessions, open: [], front: null });
    recorder.agents([{ id: 'acp', name: 'Hosted', listening: true }, { id: 'a1', name: 'Builder', listening: true }]);
    recorder.agents([]);
    const { events } = debugEvents(100, from);
    expect(events.map((e) => e.kind)).toEqual(['conversation.opened', 'conversation.front', 'conversation.changed', 'conversation.closed', 'conversation.front', 'agent.listed', 'agent.unlisted']);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });
});
