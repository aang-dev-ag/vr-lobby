import { describe, expect, it, vi } from 'vitest';
import { pressRoster, rosterOf } from './roster.ts';
import type { PanelActions, PanelModel } from './view/model.ts';

const persona = (id: string, name: string, owner = 'me') => ({ id, rev: 2, name, instructions: '', agent: { owner, offer: 'oc' }, room_tools: [], mcp: [] });
const scout = persona('scout', 'Scout');

const model = (over: Partial<PanelModel> = {}): PanelModel =>
  ({
    me: 'me',
    friend: { key: 'ann', name: 'Ann' },
    assistant: null,
    personas: [scout, persona('quiz', 'Quizmaster', 'ann')],
    running: [{ id: 'scout', name: 'Scout', rev: 1, convo: 'c1' }],
    friendRunning: [{ id: 'quiz', name: 'Quizmaster', rev: 2 }],
    putAway: [{ instance: 'c2', name: 'Scout 2', persona: scout, title: 'Lamp colours' }],
    ...over,
  }) as unknown as PanelModel;

const actions = () => ({ start: vi.fn(), stop: vi.fn(), remove: vi.fn(), deleteInstance: vi.fn(), create: vi.fn(), createGuppi: vi.fn() });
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

  it('offers to add only one’s own, and says how many there are of each', () => {
    expect(rosterOf(model()).personas).toMatchObject([
      { id: 'scout', add: true, shared: false, about: '1 in the room · 1 put away' },
      { id: 'quiz', add: false, shared: true },
    ]);
  });

  it('puts away, brings back and deletes the instances chosen', () => {
    expect(press('away', ['c1']).stop).toHaveBeenCalledWith('scout', 'c1');
    expect(press('back', ['c2']).start).toHaveBeenCalledWith(scout, { instance: 'c2' });
    expect(press('delete', ['c1', 'c2']).deleteInstance.mock.calls).toEqual([['c1'], ['c2']]);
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
