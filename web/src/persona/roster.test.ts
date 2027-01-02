import { describe, expect, it, vi } from 'vitest';
import { writeInstructions } from './character.ts';
import { pressRoster, rosterOf } from './roster.ts';
import { ROSTER_UI } from '../xr/menu/menuUi.ts';
import { rosterPage } from '../xr/menu/rosterPage.ts';
import type { MenuState, RosterInstance } from '../xr/menu/types.ts';
import { permissionChoice } from '../agentUi/permissionModes.ts';
import type { PanelActions, PanelModel } from './view/model.ts';

const persona = (id: string, name: string, owner = 'me') => ({ id, rev: 2, name, instructions: '', agent: { owner, offer: 'oc' }, room_tools: [], mcp: [] });
const scout = persona('scout', 'Scout');

const model = (over: Partial<PanelModel> = {}): PanelModel =>
  ({
    me: 'me',
    friend: { key: 'ann', name: 'Ann' },
    assistant: null,
    assistantMode: null,
    modes: {},
    approvals: [],
    mine: { agents: [{ id: 'oc', name: 'OpenCode', models: [] }], voices: [], mcp: [], room_tools: [] },
    theirs: null,
    personas: [scout, persona('quiz', 'Quizmaster', 'ann')],
    running: [{ id: 'scout', name: 'Scout', rev: 1, convo: 'c1' }],
    friendRunning: [{ id: 'quiz', name: 'Quizmaster', rev: 2 }],
    putAway: [{ instance: 'c2', name: 'Scout 2', persona: scout, title: 'Lamp colours' }],
    ...over,
  }) as unknown as PanelModel;

const actions = () => ({
  start: vi.fn(),
  stop: vi.fn(),
  remove: vi.fn(),
  deleteInstance: vi.fn(),
  create: vi.fn(),
  createGuppi: vi.fn(),
  openRefresh: vi.fn(),
  openChat: vi.fn(),
  callHere: vi.fn(),
  togglePause: vi.fn(),
  togglePanel: vi.fn(),
});
const press = (verb: Parameters<typeof pressRoster>[0], ids: string[], m = model()) => {
  const a = actions();
  const show = vi.fn();
  pressRoster(verb, ids, m, a as unknown as PanelActions, show);
  return { ...a, show };
};

describe('the lists of personas and instances', () => {
  it('has every instance with where it is and what it is made from', () => {
    expect(rosterOf(model()).instances).toMatchObject([
      { id: 'c1', state: 'room', persona: 'Scout', older: true },
      { id: 'theirs:quiz:Quizmaster', state: 'theirs', persona: 'Quizmaster' },
      { id: 'c2', state: 'away', persona: 'Scout', about: 'Lamp colours' },
    ]);
  });

  it('offers to add only one’s own, counts outdated running instances, and says how many there are of each', () => {
    expect(rosterOf(model()).personas).toMatchObject([
      { id: 'scout', add: true, shared: false, outdatedCount: 1, set: { room: '1 here, 1 away' } },
      { id: 'quiz', add: false, shared: true },
    ]);
  });

  it('puts away, brings back and deletes the instances chosen', () => {
    expect(press('away', ['c1']).stop).toHaveBeenCalledWith('scout', 'c1');
    expect(press('back', ['c2']).start).toHaveBeenCalledWith(scout, { instance: 'c2' });
    expect(press('delete', ['c1', 'c2']).deleteInstance.mock.calls).toEqual([['c1'], ['c2']]);
  });

  it('says in a few words what each is set to', () => {
    const made = { ...scout, instructions: writeInstructions({ presets: ['calm'], own: 'Speak like a pirate.', task: 'Keep score.' }), room_tools: ['scene_get'], mcp: [{ owner: 'me', offer: 'a' }, { owner: 'me', offer: 'b' }], agent: { owner: 'me', offer: 'oc', model: 'm1' } };
    const grant = { persona_id: 'scout', persona_name: 'Scout', rev: 2, digest: 'd', peer: 'self', peer_name: 'you', session: false, mode: 'auto' };
    const m = model({ personas: [made] as never, approvals: [grant] as never, modes: { oc: [permissionChoice('default', 'Manual'), permissionChoice('auto', 'Auto')] } });
    expect(rosterOf(m).personas[0]!.set).toEqual({ voice: 'The usual voice', character: 'Calm, Speak like a pirate.', brain: 'OpenCode, m1', allowed: 'Auto', tools: 'Room, 2 others', room: '1 here, 1 away' });
    expect(rosterOf(model()).personas.map((p) => p.set.allowed)).toEqual(['Asks you first', 'Ann decides']);
  });

  it('brings the last one back when switched on, or a new one where there was none, and sends all away when off', () => {
    expect(press('on', ['scout']).start).toHaveBeenCalledWith(scout, { instance: 'c2' });
    expect(press('on', ['scout'], model({ putAway: [] })).start).toHaveBeenCalledWith(scout, { fresh: true });
    expect(press('off', ['scout']).stop.mock.calls).toEqual([['scout', 'c1']]);
  });

  it('opens its window on what was pressed and handles instance quick verbs', () => {
    expect(press('identity', ['scout']).show).toHaveBeenCalledWith({ at: 'edit', id: 'scout', tab: 'identity' });
    expect(press('studio', []).show).toHaveBeenCalledWith({ at: 'list' });
    const ref = press('refresh', ['c1']);
    expect(ref.show).toHaveBeenCalledWith({ at: 'edit', id: 'scout', tab: 'instances' });
    expect(ref.openRefresh).toHaveBeenCalledWith('scout', 'c1');
    expect(press('refresh_now', ['c1']).start).toHaveBeenCalledWith(scout, { refresh: 'c1', bring: { memory: true, history: false } });
    expect(press('chat', ['c1']).openChat).toHaveBeenCalledWith('c1');
    expect(press('call', ['c1']).callHere).toHaveBeenCalledWith('c1');
    expect(press('pause', ['c1']).togglePause).toHaveBeenCalledWith('c1');
    expect(press('resume', ['c1']).togglePause).toHaveBeenCalledWith('c1');
    expect(press('panel', ['c1']).togglePanel).toHaveBeenCalledWith('c1');
  });

  it('adds a new instance of a persona, and starts a new persona from what was picked', () => {
    expect(press('add', ['scout']).start).toHaveBeenCalledWith(scout, { fresh: true });
    expect(press('new', ['empty']).create).toHaveBeenCalled();
    expect(press('new', ['guppi']).createGuppi).toHaveBeenCalled();
  });
});

describe('the lobby’s own assistant', () => {
  const assistant = persona('player-assistant', 'Assistant', 'self');

  it('is listed first, to add from but not to edit or delete', () => {
    expect(rosterOf(model({ assistant })).personas[0]).toMatchObject({ name: 'Assistant', add: true, fixed: true, shared: false });
  });

  it('is added like any other', () => {
    expect(press('add', ['player-assistant'], model({ assistant })).start).toHaveBeenCalledWith(assistant, { fresh: true });
  });
});

describe('one the room could not bring back by itself', () => {
  it('says why on its row, and nowhere else', () => {
    const putAway = [{ instance: 'c2', name: 'Scout 2', persona: scout, title: '', why: 'Needs your OK' }];
    expect(rosterOf(model({ putAway })).instances.at(-1)).toMatchObject({ id: 'c2', state: 'away', why: 'Needs your OK' });
  });
});

describe('who came from where', () => {
  const assistant = persona('player-assistant', 'Assistant', 'self');

  it('marks the friend’s T3 Code thread as one', () => {
    const theirs = rosterOf(model({ friendRunning: [{ id: 'guest:a1', name: 'Mason', rev: 0 }] })).instances.find((i) => i.state === 'theirs');
    expect(theirs).toMatchObject({ name: 'Mason', thread: true });
  });

  it('lists them under headings by where they come from', () => {
    const roster = { ...rosterOf(model({ assistant })), instances: [] as RosterInstance[] };
    roster.instances = (['away', 'theirs', 'visitor', 'room'] as const).map((state) => ({ id: state, name: state, persona: 'P', of: state, state }));
    const state = { roster, pictures: [] } as unknown as MenuState;
    const headings = [0, 1].flatMap((page) => rosterPage(state, { ...ROSTER_UI, page }).flatMap((w) => (w.kind === 'text' && w.style === 'heading' ? [w.text] : [])));
    expect([...new Set(headings)]).toEqual(['Yours', 'Guests · came in by themselves', 'Ann’s']);
  });
});
