import * as THREE from 'three';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { HostedAgent } from '../agentUi/types.ts';
import type { AgentSessions } from './agentChat.ts';
import type { AgentLink } from './agentLink.ts';
import type { Talkable } from './agentBodies.ts';
import { AgentWindows, type AgentWindowsOptions } from './agentWindows.ts';
import { loadChatWindows } from './chatWindow.ts';

function makeHarness(opts: {
  canControlConvo: boolean;
  hostedAgent?: HostedAgent | null;
  sessions?: AgentSessions | null;
  talkable?: Talkable[];
  connected?: boolean;
  personas?: Partial<NonNullable<AgentWindowsOptions['personas']>>;
  personasOnly?: boolean;
}) {
  let state: AgentLink['state'] = opts.connected === false ? 'off' : 'connected';
  let hostedAgent: HostedAgent | null = opts.hostedAgent ?? null;
  let sessions: AgentSessions | null = opts.sessions ?? null;
  const talkable: Talkable[] = opts.talkable ?? [];
  const stopConvo = vi.fn(() => true);
  const resumeConvo = vi.fn(() => true);
  const link = {
    get state() {
      return state;
    },
    personasOnly: opts.personasOnly === true,
    get canControlConvo() {
      return state === 'connected' && opts.canControlConvo;
    },
    get hostedAgent() {
      return hostedAgent;
    },
    get sessions() {
      return sessions;
    },
    chat: [],
    stopConvo,
    resumeConvo,
    desktopConvo: vi.fn(() => true),
    openSession: vi.fn(() => true),
  } as unknown as AgentLink;

  const aw = new AgentWindows({
    scene: {
      inVR: false,
      getListenerPose: () => ({ pos: new THREE.Vector3(0, 1.6, 0), forward: new THREE.Vector3(0, 0, -1) }),
      touchTips: () => [],
    },
    link: () => link,
    on: () => true,
    actors: { get: () => null, has: () => false, moveTo: async () => ({ arrived: true, pos: [0, 0, 0] }), lookAt: () => {}, setPose: () => {}, remove: () => {} } as never,
    view: () => ({ signPoint: () => null }),
    bodies: () => ({ bodyOf: () => undefined, keyOf: () => undefined, entries: () => [], recall: () => false, dismiss: () => {} }),
    toggleMenu: () => {},
    talkable: () => talkable,
    talkKey: () => talkable[0]?.key ?? null,
    talkTo: (key) => talkable.find((t) => t.key === key) ?? null,
    frontKey: () => sessions?.front ?? '',
    panel: { visible: () => false, unread: () => false, open: () => {}, close: () => {} },
    ...(opts.personas
      ? {
          personas: {
            personaOf: () => null,
            editFor: () => {},
            refreshFor: () => {},
            putAway: () => {},
            assistant: () => null,
            callAssistant: () => {},
            ...opts.personas,
          },
        }
      : {}),
    status: () => {},
  });

  const views = () => (aw as unknown as { views(): Array<{ key: string; mark: string; control?: string }> }).views();
  const stopAgent = (key: string) => (aw as unknown as { stopAgent(key: string): void }).stopAgent(key);
  const resumeAgent = (key: string) => (aw as unknown as { resumeAgent(key: string): void }).resumeAgent(key);
  return {
    aw,
    stopConvo,
    resumeConvo,
    views,
    stopAgent,
    resumeAgent,
    setState: (next: AgentLink['state']) => {
      state = next;
    },
    setHosted: (next: HostedAgent | null) => {
      hostedAgent = next;
      aw.hostedAgent(next);
    },
    setSessions: (next: AgentSessions | null) => {
      sessions = next;
      aw.sessionsChanged();
    },
  };
}

describe('AgentWindows Stop & Resume controls', () => {
  beforeAll(() => loadChatWindows());

  it('targets front and background hosted conversations without stealing focus', () => {
    const h = makeHarness({
      canControlConvo: true,
      hostedAgent: { name: 'Mock', status: 'idle' },
      sessions: {
        sessions: [],
        current: 's1',
        can: true,
        front: 'c1',
        archived: [],
        canArchive: true,
        open: [
          { key: 'c1', id: 's1', title: 'Front', state: 'ready', canDesktop: false },
          { key: 'c2', id: 's2', title: 'Bg', state: 'working', canDesktop: false },
        ],
      },
      talkable: [
        { key: 'c1', name: 'Front', state: 'idle', convo: 'c1' },
        { key: 'c2', name: 'Bg', state: 'working', convo: 'c2' },
      ],
    });

    expect(h.views().map((v) => [v.key, v.mark, v.control])).toEqual([
      ['c1', '', 'stop'],
      ['c2', 'working', 'stop'],
    ]);

    h.stopAgent('c2');
    expect(h.stopConvo).toHaveBeenCalledExactlyOnceWith('c2');
    expect(h.views().find((v) => v.key === 'c2')).toMatchObject({ mark: 'stopping…', control: 'stopping' });

    // Bridge confirms c2 is cancelled and paused.
    h.setSessions({
      sessions: [],
      current: 's1',
      can: true,
      front: 'c1',
      archived: [],
      canArchive: true,
      open: [
        { key: 'c1', id: 's1', title: 'Front', state: 'ready', canDesktop: false },
        { key: 'c2', id: 's2', title: 'Bg', state: 'ready', canDesktop: false, paused: true },
      ],
    });
    expect(h.views().find((v) => v.key === 'c2')).toMatchObject({ mark: 'paused', control: 'resume' });

    h.resumeAgent('c2');
    expect(h.resumeConvo).toHaveBeenCalledExactlyOnceWith('c2', false);
    expect(h.views().find((v) => v.key === 'c2')).toMatchObject({ mark: 'resuming…', control: 'resuming' });

    h.setSessions({
      sessions: [],
      current: 's1',
      can: true,
      front: 'c1',
      archived: [],
      canArchive: true,
      open: [
        { key: 'c1', id: 's1', title: 'Front', state: 'ready', canDesktop: false },
        { key: 'c2', id: 's2', title: 'Bg', state: 'working', canDesktop: false },
      ],
    });
    expect(h.views().find((v) => v.key === 'c2')).toMatchObject({ mark: 'working', control: 'stop' });
  });

  it('handles single-convo hosted, errored/stopped, desktop, and self-connected MCP agents', () => {
    const single = makeHarness({
      canControlConvo: true,
      hostedAgent: { name: 'Mock', status: 'error' },
      talkable: [{ key: 'acp', name: 'Mock', state: 'idle' }],
    });
    expect(single.views()).toMatchObject([{ key: 'acp', mark: 'stopped', control: 'resume' }]);
    single.resumeAgent('acp');
    expect(single.resumeConvo).toHaveBeenCalledExactlyOnceWith(undefined, true);

    const mixed = makeHarness({
      canControlConvo: true,
      sessions: {
        sessions: [],
        current: null,
        can: true,
        front: 'c1',
        archived: [],
        canArchive: true,
        open: [{ key: 'c1', id: 's1', title: 'Desk', state: 'desktop', canDesktop: true }],
      },
      talkable: [
        { key: 'c1', name: 'Desk', state: 'idle', convo: 'c1' },
        { key: 'a1', name: 'MCP Bot', state: 'working', to: { id: 'a1', name: 'MCP Bot' } },
      ],
    });
    expect(mixed.views().find((v) => v.key === 'c1')?.control).toBeUndefined();
    expect(mixed.views().find((v) => v.key === 'a1')?.control).toBeUndefined();
    mixed.stopAgent('a1');
    expect(mixed.stopConvo).not.toHaveBeenCalled();
  });

  it('tracks localPaused on an N-1 bridge without convo_control', () => {
    const h = makeHarness({
      canControlConvo: false,
      hostedAgent: { name: 'Old', status: 'working' },
      talkable: [{ key: 'acp', name: 'Old', state: 'working' }],
    });
    expect(h.views()).toMatchObject([{ key: 'acp', mark: 'working', control: 'stop' }]);
    h.stopAgent('acp');
    expect(h.stopConvo).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(h.views()).toMatchObject([{ key: 'acp', mark: 'stopping…', control: 'stopping' }]);

    h.setHosted({ name: 'Old', status: 'idle' });
    expect(h.views()).toMatchObject([{ key: 'acp', mark: 'paused', control: 'resume' }]);

    h.resumeAgent('acp');
    expect(h.resumeConvo).toHaveBeenCalledExactlyOnceWith(undefined, false);
    expect(h.views()).toMatchObject([{ key: 'acp', mark: 'resuming…', control: 'resuming' }]);

    h.setHosted({ name: 'Old', status: 'working' });
    expect(h.views()).toMatchObject([{ key: 'acp', mark: 'working', control: 'stop' }]);
  });

  it('forwards Edit persona and Refresh persona from the body gizmo choices', () => {
    const editFor = vi.fn();
    const refreshFor = vi.fn();
    const h = makeHarness({
      canControlConvo: true,
      hostedAgent: { name: 'GUPPI', status: 'idle' },
      talkable: [
        { key: 'c1', name: 'GUPPI', state: 'idle', convo: 'c1' },
        { key: 'c2', name: 'Plain', state: 'idle', convo: 'c2' },
      ],
      personas: {
        personaOf: (convo) => (convo === 'c1' ? { id: 'g1', name: 'GUPPI', outdated: true, canRefresh: true } : null),
        editFor,
        refreshFor,
      },
    });
    const choicesOf = (key: string) =>
      (h.aw as unknown as { choicesOf(key: string): { persona?: { edit(): void; refresh?(): void } } }).choicesOf(key);

    expect(choicesOf('c2').persona).toBeUndefined();
    const guppiPersona = choicesOf('c1').persona;
    expect(guppiPersona).toBeDefined();
    guppiPersona!.edit();
    guppiPersona!.refresh?.();
    expect(editFor).toHaveBeenCalledExactlyOnceWith('c1');
    expect(refreshFor).toHaveBeenCalledExactlyOnceWith('c1');
  });

  it('where there are only personas, puts an instance away, starts no new agent, and calls the Assistant into an empty room', () => {
    const putAway = vi.fn();
    const callAssistant = vi.fn();
    const talkable: Talkable[] = [{ key: 'c1', name: 'Scout', state: 'idle', convo: 'c1' }];
    const h = makeHarness({
      canControlConvo: true,
      personasOnly: true,
      hostedAgent: { name: 'Scout', status: 'idle' },
      sessions: { sessions: [], current: null, can: true, front: 'c1', archived: [], canArchive: false, open: [] },
      talkable,
      personas: {
        personaOf: () => ({ id: 's', name: 'Scout', outdated: false, canRefresh: false }),
        putAway,
        assistant: () => ({ running: false }),
        callAssistant,
      },
    });
    const choices = (h.aw as unknown as { choicesOf(key: string): { newAgent?: () => void; putAway: () => void } }).choicesOf('c1');
    expect(choices.newAgent).toBeUndefined();
    choices.putAway();
    expect(putAway).toHaveBeenCalledExactlyOnceWith('c1');
    talkable.length = 0;
    h.aw.callAgent();
    expect(callAssistant).toHaveBeenCalledOnce();
  });
});
