import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeBridge, memoryStorage } from './acp/fake.testhelper.ts';
import type { MinimalTransport } from './contracts.ts';
import { createFederationManager } from './federation.ts';
import { createHosts, type Hosts } from './hosts.ts';
import { defaultPrefs } from './storage.ts';

const created: Hosts[] = [];

afterEach(async () => {
  for (const h of created.splice(0)) await h.dispose();
});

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
      settings: { menu: () => [], choose: () => false, speech: () => ({ stt: undefined, tts: undefined }), setSpeech: () => {} },
      onAgents: vi.fn(),
      onChat: vi.fn(),
      onHostedChange: vi.fn(),
    });
    created.push(hosts);
    await hosts.acp.attach();
    await hosts.personas!.summon();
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
