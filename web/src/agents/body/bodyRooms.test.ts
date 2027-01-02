import { afterEach, describe, expect, it } from 'vitest';
import { enterRoom } from '../../shared/roomNow.ts';
import { Puppets } from '../../world/puppets/puppets.ts';
import { AgentBodies, bodyOp, type Talkable } from './agentBodies.ts';
import { bodyPlaces, forgetBodyPlaces } from './bodyPlaces.ts';

const scout: Talkable = { key: 'c1', name: 'Scout', state: 'idle', convo: 'c1', home: 'instance:c1' };
const guest: Talkable = { key: 'a1', name: 'Agent 1', state: 'idle', to: { id: 'a1', name: 'Agent 1' } };
const list = [scout, guest];

/** One load of the page, on the storage that stays. */
function load(kept: { places: string | null; rooms: string | null }) {
  const puppets = new Puppets({ send: () => undefined });
  const places = bodyPlaces({ read: () => kept.places, write: (v) => (kept.places = v), readRooms: () => kept.rooms, writeRooms: (v) => (kept.rooms = v) });
  const bodies = new AgentBodies({ puppets, places, around: () => ({ head: [0, 1.5, 0], seat: [0, 0, 0], forward: [0, -1], outward: 1, players: [], puppets: [] }) });
  const names = (): string[] => puppets.list().map((a) => a.name).sort();
  const posOf = (key: string): readonly number[] | undefined => puppets.get(bodies.bodyOf(key) ?? '')?.pos;
  return { puppets, bodies, names, posOf };
}
const fresh = (): { places: string | null; rooms: string | null } => ({ places: null, rooms: null });

afterEach(() => enterRoom('lobby'));

describe('agents and the rooms', () => {
  it('stay in their room when the players leave, and stand there again when they return', () => {
    const { puppets, bodies, names, posOf } = load(fresh());
    bodies.sync(list, 0);
    puppets.setPose(bodies.bodyOf('c1')!, [2, 1.4, 1]);
    puppets.setPose(bodies.bodyOf('a1')!, [-2, 1.4, 1]);
    enterRoom('arcade');
    bodies.sync(list, 1);
    expect(names()).toEqual([]);
    expect([bodies.isElsewhere('c1'), bodies.anyToCall, bodies.without]).toEqual([true, true, []]);
    enterRoom('lobby');
    bodies.sync(list, 2);
    expect(names()).toEqual(['Agent 1', 'Scout']);
    expect([posOf('c1'), posOf('a1')]).toEqual([[2, 1.4, 1], [-2, 1.4, 1]]);
  });

  it('come at once when called, and are then of that room', () => {
    const { bodies, names, posOf } = load(fresh());
    bodies.sync(list, 0);
    expect(bodies.bring('c1')).toBe(false);
    enterRoom('arcade');
    bodies.sync(list, 1);
    expect(bodies.bring('c1', { pos: [0, 1.5, -1.2], rot: [0, 0, 0, 1] })).toBe(true);
    expect([names(), posOf('c1')]).toEqual([['Scout'], [0, 1.5, -1.2]]);
    enterRoom('lobby');
    bodies.sync(list, 2);
    expect(names()).toEqual(['Agent 1']);
  });

  it('belong to the room they first appear in', () => {
    const { bodies, names } = load(fresh());
    enterRoom('arcade');
    bodies.sync([scout], 0);
    expect(names()).toEqual(['Scout']);
    enterRoom('lobby');
    bodies.sync([scout], 1);
    expect(names()).toEqual([]);
  });

  it('are in the same room after a reload, also under another key, and forgotten when deleted', () => {
    const kept = fresh();
    load(kept).bodies.sync([scout], 0);
    enterRoom('arcade');
    const after = load(kept);
    after.bodies.sync([{ ...scout, key: 'c7' }], 0);
    expect([after.names(), after.bodies.isElsewhere('c7')]).toEqual([[], true]);
    forgetBodyPlaces(['instance:c1']);
    expect(kept.rooms).toBe('[]');
  });

  it('come back into the players\' room when they were sent away and are asked back', () => {
    const { puppets, bodies, names } = load(fresh());
    bodies.sync([scout, guest], 0);
    const puppet = bodies.bodyOf('a1')!;
    bodies.dismiss(puppet);
    puppets.remove(puppet);
    bodies.sync([guest], 1);
    enterRoom('arcade');
    bodies.comesBack('c1');
    bodies.sync(list, 20_000);
    expect(names()).toEqual(['Scout']);
    // Taken away on purpose: being talked to does not bring it, asking it back does.
    expect(bodies.bring('a1')).toBe(false);
    bodies.recall('a1');
    bodies.sync(list, 20_001);
    expect(names()).toEqual(['Agent 1', 'Scout']);
  });

  it('can do nothing in the room the players are in until they are called', async () => {
    const { bodies } = load(fresh());
    const op = bodyOp(() => bodies.sync(list, 0), (args) => bodies.bodyOf(String(args.convo)), () => bodies);
    await expect(op.agent_body({ convo: 'c1' })).resolves.toBeTruthy();
    enterRoom('arcade');
    await expect(op.agent_body({ convo: 'c1' })).rejects.toThrow(/stayed behind/);
    bodies.bring('c1');
    await expect(op.agent_body({ convo: 'c1' })).resolves.toBeTruthy();
  });
});
