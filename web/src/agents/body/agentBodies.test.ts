import { forgetBodyPlaces } from './bodyPlaces.ts';
import { describe, expect, it } from 'vitest';
import { debugEvents, debugView } from '../../diag/debugLog.ts';
import { angleBetween, lookRotation, Puppets } from '../../world/puppets/puppets.ts';
import { AgentBodies, BODY_GRACE_MS, CLEAR_OF_PLAYER_M, CLEAR_OF_PUPPET_M, MAX_BODIES, bodyOfCaller, calledTo, callerOf, freeSpot, frontOf, gatedPuppets, othersBody, surroundingsOf, targetOp, talkKeyOf, talkables, bodyOp, type Surroundings, type Talkable } from './agentBodies.ts';
import type { AgentInfo, AgentSessions } from '../agentChat.ts';
import { MAX_BODY_PLACES, bodyPlaces } from './bodyPlaces.ts';
import type { Vec3Tuple } from '../../protocol/packets.ts';
import { WORLD_MAX_ACTORS, type WorldActorMessage } from '../../world/types.ts';

const agent = (id: string, name: string, more: Partial<AgentInfo> = {}): AgentInfo => ({ id, name, listening: true, ...more });
const sessions = (open: Array<{ key: string; title: string; state?: 'working' | 'asking' | 'ready' }>, front: string | null = open[0]?.key ?? null): AgentSessions => ({
  sessions: [],
  current: null,
  can: true,
  open: open.map((o) => ({ key: o.key, id: null, title: o.title, state: o.state ?? 'ready' })),
  front,
  archived: [],
  canArchive: true,
});

/** The first player's seat: the friend sits to the left, the screens are towards -Z. */
const HEAD: Vec3Tuple = [0.6, 1.5, 1.9];
const FRIEND: Vec3Tuple = [-0.6, 1.5, 1.9];

function room(more: Partial<Surroundings> = {}) {
  const sent: WorldActorMessage[] = [];
  const puppets = new Puppets({ send: (m) => sent.push(m) });
  const around = (): Surroundings => ({ head: HEAD, seat: [HEAD[0], 0, HEAD[2]], forward: [0, -1], outward: 1, players: [HEAD, FRIEND], puppets: puppets.list().map((a) => a.pos), ...more });
  const bodies = new AgentBodies({ puppets, around });
  return { puppets, bodies, sent, around };
}

const flat = (a: readonly number[], b: readonly number[]): number => Math.hypot(a[0] - b[0], a[2] - b[2]);
const one = (key: string, name: string, more: Partial<Talkable> = {}): Talkable => ({ key, name, state: 'idle', to: { id: key, name }, ...more });

describe('talkables', () => {
  it('is every agent that connected by itself, by its id and name', () => {
    expect(talkables([agent('a1', 'Builder'), agent('a2', 'Agent 2', { listening: false })], null)).toEqual([
      { key: 'a1', name: 'Builder', state: 'idle', to: { id: 'a1', name: 'Builder' }, home: 'agent:Builder' },
      // A placeholder name is another agent's after a restart: no place is kept by it.
      { key: 'a2', name: 'Agent 2', state: 'working', to: { id: 'a2', name: 'Agent 2' } },
    ]);
  });

  it('goes by what an agent said of its task, and marks the one that is done', () => {
    const list = talkables(
      [
        agent('a1', 'Voice picker', { listening: false, silent: true, task: { status: 'working', thread: 't1' } }),
        agent('a2', 'Golf', { listening: false, task: { status: 'finished' } }),
      ],
      null,
    );
    expect(list.map((t) => [t.key, t.state, t.finished])).toEqual([
      ['a1', 'working', undefined],
      ['a2', 'idle', true],
    ]);
  });

  it('shows an agent that went silent as idle, and leaves out a caller of the HTTP API', () => {
    expect(talkables([agent('a1', 'Builder', { listening: false, silent: true }), agent('api', 'Script')], null).map((t) => [t.key, t.state])).toEqual([['a1', 'idle']]);
  });

  it('is the hosted agent once where it has no conversations to tell apart', () => {
    expect(talkables([agent('acp', 'Lobby assistant')], null, 'working')).toEqual([{ key: 'acp', name: 'Lobby assistant', state: 'working' }]);
    expect(talkables([agent('acp', 'Lobby assistant')], { ...sessions([]), can: false }, 'waiting-permission')[0].state).toBe('asking');
  });

  it('is the hosted agent once for each open conversation, which has an agent process of its own', () => {
    const list = talkables([agent('acp', 'Lobby assistant'), agent('a1', 'Builder')], sessions([{ key: 'c1', title: 'Chess', state: 'working' }, { key: 'c2', title: '' }, { key: 'c3', title: 'Darts', state: 'asking' }]));
    expect(list).toEqual([
      { key: 'c1', name: 'Chess', state: 'working', convo: 'c1' },
      { key: 'c2', name: 'Lobby assistant', state: 'idle', convo: 'c2' },
      { key: 'c3', name: 'Darts', state: 'asking', convo: 'c3' },
      { key: 'a1', name: 'Builder', state: 'idle', to: { id: 'a1', name: 'Builder' }, home: 'agent:Builder' },
    ]);
  });
});

describe('freeSpot', () => {
  const base: Surroundings = { head: HEAD, seat: [HEAD[0], 0, HEAD[2]], forward: [0, -1], outward: 1, players: [HEAD, FRIEND], puppets: [] };

  it("is in the area to the player's side away from the friend, at the height of their eyes", () => {
    const spot = freeSpot(base);
    expect(spot[0] - HEAD[0]).toBeCloseTo(3.2, 5);
    expect(spot[1]).toBe(1.5);
    const mirrored = freeSpot({ ...base, head: FRIEND, seat: [FRIEND[0], 0, FRIEND[2]], outward: -1, players: [FRIEND, HEAD] });
    expect(mirrored[0]).toBeCloseTo(-spot[0], 5);
    expect(mirrored[2]).toBeCloseTo(spot[2], 5);
  });

  it('stays where it is when the player walks', () => {
    expect(freeSpot({ ...base, head: [-2, 1.5, 0] })).toEqual(freeSpot(base));
  });

  it('gives a dozen bodies a place each, clear of each other and of both players', () => {
    const puppets: Vec3Tuple[] = [];
    for (let i = 0; i < MAX_BODIES; i++) {
      const spot = freeSpot({ ...base, puppets });
      for (const other of puppets) expect(flat(spot, other)).toBeGreaterThanOrEqual(CLEAR_OF_PUPPET_M);
      for (const player of base.players) expect(flat(spot, player)).toBeGreaterThanOrEqual(CLEAR_OF_PLAYER_M);
      expect(spot[0]).toBeGreaterThan(HEAD[0]);
      puppets.push(spot);
    }
  });

  it('keeps away from a friend who has walked over, and from the friend\'s puppets', () => {
    const first = freeSpot(base);
    expect(freeSpot({ ...base, players: [HEAD, [first[0], 1.6, first[2] + 0.1]] })).not.toEqual(first);
    expect(freeSpot({ ...base, puppets: [[first[0] + 0.1, 1.2, first[2]]] })).not.toEqual(first);
  });

  it('follows the seat when it is turned, and keeps the height within reason', () => {
    const spot = freeSpot({ ...base, head: [0, 0.2, 0], seat: [0, 0, 0], forward: [2, 0], players: [] });
    // Forward is +X, so the right of it is +Z.
    expect(spot[2]).toBeGreaterThan(0.5);
    expect(spot[1]).toBe(1);
    expect(freeSpot({ ...base, head: [0, 2.4, 0] })[1]).toBe(1.7);
  });
});

describe('AgentBodies', () => {
  it('gives each agent a body when its session appears, named after it, and marks it as an agent\'s', () => {
    const { puppets, bodies, sent } = room();
    bodies.sync([one('a1', 'Builder')], 0);
    const puppet = bodies.bodyOf('a1')!;
    expect(puppets.get(puppet)).toMatchObject({ name: 'Builder', agent: true, state: 'idle' });
    expect(bodies.keyOf(puppet)).toBe('a1');
    // The friend's page is told, as of every puppet.
    expect(sent).toEqual([expect.objectContaining({ type: 'world_actor', id: puppet, name: 'Builder', agent: true })]);
    bodies.sync([one('a1', 'Builder'), { key: 'c1', name: 'Chess', convo: 'c1', state: 'working' }], 16);
    expect(puppets.list()).toHaveLength(2);
    expect(puppets.get(bodies.bodyOf('c1')!)!.name).toBe('Chess');
    // Each faces its player from a place of its own.
    const [a, b] = puppets.list();
    expect(flat(a.pos, b.pos)).toBeGreaterThanOrEqual(CLEAR_OF_PUPPET_M);
  });

  it('does not make a second body for an agent that has one', () => {
    const { puppets, bodies } = room();
    for (let frame = 0; frame < 5; frame++) bodies.sync([one('a1', 'Builder')], frame * 16);
    expect(puppets.list()).toHaveLength(1);
    expect(bodies.entries()).toEqual([['a1', puppets.list()[0].id]]);
  });

  it('follows the name an agent takes, and what it is doing', () => {
    const { puppets, bodies } = room();
    bodies.sync([one('a1', 'Agent 1')], 0);
    const puppet = bodies.bodyOf('a1')!;
    bodies.sync([one('a1', 'Chess coach', { state: 'working' })], 16);
    puppets.update(0.016, 16);
    expect(puppets.get(puppet)).toMatchObject({ name: 'Chess coach', state: 'working' });
    expect(bodies.bodyOf('a1')).toBe(puppet);
  });

  it('does not remake a body that was taken away, until it is asked back or its session ends', () => {
    const { puppets, bodies } = room();
    const list = [one('a1', 'Builder')];
    bodies.sync(list, 0);
    const first = bodies.bodyOf('a1')!;
    bodies.dismiss(first);
    puppets.remove(first);
    bodies.sync(list, 1);
    expect(puppets.list()).toEqual([]);
    expect(bodies.anyDismissed).toBe(true);
    expect(bodies.recall('a1')).toBe(true);
    bodies.sync(list, 2);
    expect(puppets.list()).toHaveLength(1);

    const second = bodies.bodyOf('a1')!;
    bodies.dismiss(second);
    puppets.remove(second);
    bodies.sync([], 3);
    bodies.sync(list, 4);
    expect(puppets.list()).toHaveLength(1);
  });

  it('takes the body away when the session has ended, after a wait', () => {
    const { puppets, bodies, sent } = room();
    bodies.sync([one('a1', 'Builder'), one('a2', 'Painter')], 0);
    const gone = bodies.bodyOf('a2')!;
    bodies.sync([one('a1', 'Builder')], 1000);
    bodies.sync([one('a1', 'Builder')], 1000 + BODY_GRACE_MS - 1);
    expect(puppets.has(gone)).toBe(true);
    bodies.sync([one('a1', 'Builder')], 1000 + BODY_GRACE_MS);
    expect(puppets.has(gone)).toBe(false);
    expect(bodies.bodyOf('a2')).toBeUndefined();
    expect(sent.at(-1)).toEqual({ type: 'world_actor_gone', id: gone });
    expect(puppets.list()).toHaveLength(1);
  });

  it('keeps the body where it is for a session that is back within the wait', () => {
    const { puppets, bodies } = room();
    bodies.sync([one('a1', 'Builder')], 0);
    const puppet = bodies.bodyOf('a1')!;
    puppets.setPose(puppet, [2, 1.4, 0]);
    bodies.sync([], 100);
    bodies.sync([one('a1', 'Builder')], 100 + BODY_GRACE_MS - 1);
    bodies.sync([one('a1', 'Builder')], 100 + BODY_GRACE_MS * 3);
    expect(bodies.bodyOf('a1')).toBe(puppet);
    expect(puppets.get(puppet)!.pos).toEqual([2, 1.4, 0]);
    expect(puppets.list()).toHaveLength(1);
  });

  it('hands the waiting body to a session that comes back under a new id with the same name', () => {
    const { puppets, bodies } = room();
    bodies.sync([one('a1', 'Builder'), one('a2', 'Painter')], 0);
    const puppet = bodies.bodyOf('a1')!;
    bodies.sync([one('a2', 'Painter')], 100);
    bodies.sync([one('a2', 'Painter'), one('a3', 'Builder')], 2000);
    expect(bodies.bodyOf('a3')).toBe(puppet);
    expect(bodies.bodyOf('a1')).toBeUndefined();
    bodies.sync([one('a2', 'Painter'), one('a3', 'Builder')], 2000 + BODY_GRACE_MS * 2);
    expect(puppets.has(puppet)).toBe(true);
    expect(puppets.list()).toHaveLength(2);
  });

  it('does not hand a body to a namesake while its own session is there', () => {
    const { puppets, bodies } = room();
    bodies.sync([one('a1', 'Builder')], 0);
    bodies.sync([one('a1', 'Builder'), one('a2', 'Builder')], 16);
    expect(bodies.bodyOf('a2')).not.toBe(bodies.bodyOf('a1'));
    expect(puppets.list()).toHaveLength(2);
  });

  it('lets every body wait while the bridge is away, and does not count that time', () => {
    const { puppets, bodies } = room();
    bodies.sync([one('a1', 'Builder')], 0);
    const puppet = bodies.bodyOf('a1')!;
    bodies.sync(null, 1000);
    bodies.sync(null, 1000 + BODY_GRACE_MS * 10);
    expect(puppets.has(puppet)).toBe(true);
    // The bridge is back and knows of no agent yet: the wait starts now.
    const back = 1000 + BODY_GRACE_MS * 10 + 16;
    bodies.sync([], back);
    bodies.sync([], back + BODY_GRACE_MS - 1);
    expect(puppets.has(puppet)).toBe(true);
    bodies.sync([one('a1', 'Builder')], back + BODY_GRACE_MS);
    expect(bodies.bodyOf('a1')).toBe(puppet);
  });

  it('takes all bodies away at once when the agents are turned off, and leaves other puppets', () => {
    const { puppets, bodies } = room();
    const loose = puppets.spawn({ pos: [0, 1, 0] }).id;
    bodies.sync([one('a1', 'Builder'), one('a2', 'Painter')], 0);
    bodies.clear();
    expect(puppets.list().map((a) => a.id)).toEqual([loose]);
    expect(bodies.size).toBe(0);
  });

  it('makes a body again that something else took away', () => {
    const { puppets, bodies } = room();
    bodies.sync([one('a1', 'Builder')], 0);
    puppets.remove(bodies.bodyOf('a1')!);
    bodies.sync([one('a1', 'Builder')], 16);
    expect(puppets.has(bodies.bodyOf('a1')!)).toBe(true);
    expect(puppets.list()).toHaveLength(1);
  });

  it('gives no more bodies than its share of the puppets, and says who went without', () => {
    const { puppets, bodies } = room();
    const many = Array.from({ length: MAX_BODIES + 2 }, (_, i) => one(`a${i + 1}`, `Agent ${i + 1}`));
    bodies.sync(many, 0);
    expect(puppets.list()).toHaveLength(MAX_BODIES);
    expect(bodies.without).toEqual([`a${MAX_BODIES + 1}`, `a${MAX_BODIES + 2}`]);
    // One leaves for good: the next in line gets a body.
    const fewer = many.slice(1);
    bodies.sync(fewer, 100);
    bodies.sync(fewer, 100 + BODY_GRACE_MS);
    bodies.sync(fewer, 116 + BODY_GRACE_MS);
    expect(bodies.without).toEqual([`a${MAX_BODIES + 2}`]);
    expect(bodies.bodyOf(`a${MAX_BODIES + 1}`)).toBeDefined();
  });

  it('hands its bodies to the build that takes over, which has them by the same ids in the same places', () => {
    const before = room();
    before.bodies.sync([one('a1', 'Builder'), one('c1', 'Chess')], 0);
    before.puppets.setPose(before.bodies.bodyOf('c1')!, [2, 1.3, -1]);
    const handed = JSON.parse(JSON.stringify(before.bodies.snapshot()));
    expect(handed).toHaveLength(2);

    const after = room();
    after.bodies.restore(handed);
    expect(after.bodies.entries()).toEqual(before.bodies.entries());
    for (const [, puppet] of after.bodies.entries()) {
      const [was, is] = [before.puppets.get(puppet)!, after.puppets.get(puppet)!];
      expect(is.agent).toBe(true);
      // What is handed over went through JSON, which knows no -0.
      [...was.pos, ...was.rot].forEach((n, i) => expect([...is.pos, ...is.rot][i]).toBeCloseTo(n, 12));
    }
    // The friend is told of the same puppets again, not of new ones.
    expect(after.sent.map((m) => (m as { id: string }).id).sort()).toEqual(before.bodies.entries().map(([, id]) => id).sort());
    // Its sessions are still there: nothing is made, nothing goes.
    after.bodies.sync([one('a1', 'Builder'), one('c1', 'Chess')], 0);
    after.bodies.sync([one('a1', 'Builder'), one('c1', 'Chess')], BODY_GRACE_MS * 2);
    expect(after.puppets.list()).toHaveLength(2);
    // A puppet made after them does not take a body's id.
    expect(after.bodies.entries().map(([, id]) => id)).not.toContain(after.puppets.spawn({ pos: [0, 1, 0] }).id);
  });

  it('lets a handed-over body whose session is not there any more wait, and then go', () => {
    const before = room();
    before.bodies.sync([one('a1', 'Builder')], 0);
    const after = room();
    after.bodies.restore(before.bodies.snapshot());
    after.bodies.sync(null, 5);
    after.bodies.sync([], 1000);
    after.bodies.sync([], 1000 + BODY_GRACE_MS - 1);
    expect(after.puppets.list()).toHaveLength(1);
    after.bodies.sync([], 1000 + BODY_GRACE_MS);
    expect(after.puppets.list()).toHaveLength(0);
  });

  it('takes from another build only what is a body', () => {
    const { puppets, bodies } = room();
    const good = { key: 'a1', puppet: 'p7', name: 'Builder', pos: [1, 1.4, 1], rot: [0, 0, 0, 1] };
    bodies.restore([null, 7, { key: 'a2' }, { ...good, key: 'a3', pos: [1, 'x', 1] }, { ...good, key: 'a4', puppet: 'Not An Id' }, good, { ...good, key: 'a5' }, good]);
    expect(bodies.entries()).toEqual([['a1', 'p7']]);
    expect(puppets.list()).toHaveLength(1);
    bodies.restore('nonsense');
    bodies.restore(undefined);
    expect(bodies.size).toBe(1);
  });

  it('after a live update puts the bodies and the friend\'s puppets back at the first look, once', () => {
    const before = room();
    before.bodies.sync([one('a1', 'Builder')], 0);
    const theirs = [{ id: 'p1', name: 'Scout', pos: [1, 1.5, 1], rot: [0, 0, 0, 1], state: 'idle', agent: true }];
    const handed = JSON.parse(JSON.stringify({ on: true, bodies: before.bodies.snapshot(), theirs }));

    const sent: unknown[] = [];
    const heard: unknown[] = [];
    const puppets = new Puppets({ send: () => undefined });
    const bodies = new AgentBodies({ puppets, around: before.around, update: { handed, send: (m) => sent.push(m), receive: (m) => heard.push(m) } });
    expect(puppets.list()).toHaveLength(0);
    bodies.sync(null, 0);
    expect(bodies.entries()).toEqual(before.bodies.entries());
    expect(heard).toEqual([{ ...theirs[0], type: 'world_actor' }]);
    // Nothing is taken back from the friend: the bodies are the ones they know.
    expect(sent).toEqual([]);
    bodies.sync([one('a1', 'Builder')], 16);
    bodies.clear();
    bodies.sync([one('a1', 'Builder')], 32);
    expect(heard).toHaveLength(1);
    expect(puppets.list()).toHaveLength(1);
  });

  it('after a live update from a build that handed no puppets over, takes its leftovers back from the friend', () => {
    for (const handed of [undefined, { on: true, pairing: null }]) {
      const sent: Array<{ type: string; id: string }> = [];
      const puppets = new Puppets({ send: () => undefined });
      const bodies = new AgentBodies({ puppets, around: room().around, update: { handed, send: (m) => sent.push(m), receive: () => undefined } });
      bodies.sync([one('a1', 'Builder')], 0);
      expect(sent).toHaveLength(WORLD_MAX_ACTORS);
      expect(sent[0]).toEqual({ type: 'world_actor_gone', id: 'p1' });
      expect(sent.at(-1)).toEqual({ type: 'world_actor_gone', id: `p${WORLD_MAX_ACTORS}` });
      // And only then makes its own, which the friend is told of after.
      expect(bodies.bodyOf('a1')).toBe('p1');
      bodies.sync([one('a1', 'Builder')], 16);
      expect(sent).toHaveLength(WORLD_MAX_ACTORS);
    }
  });

  it('on a page that was loaded, not updated, takes nothing back and puts nothing back', () => {
    const { bodies, sent } = room();
    bodies.sync([], 0);
    expect(sent).toEqual([]);
  });

  it('makes none when the room is full of puppets, and makes it once there is room', () => {
    const { puppets, bodies } = room();
    for (let i = 0; i < WORLD_MAX_ACTORS; i++) puppets.spawn({ pos: [i * 0.5, 1, -3] });
    bodies.sync([one('a1', 'Builder')], 0);
    expect(bodies.bodyOf('a1')).toBeUndefined();
    expect(bodies.without).toEqual(['a1']);
    puppets.remove('p1');
    bodies.sync([one('a1', 'Builder')], 16);
    expect(bodies.bodyOf('a1')).toBeDefined();
    expect(bodies.without).toEqual([]);
  });
});

describe('surroundingsOf', () => {
  /** The room's two seats, side by side and facing -Z. */
  const inRoom = (seat: number, pos: Vec3Tuple): number[] => [(seat === 0 ? -0.6 : 0.6) + pos[0], pos[1], 1.9 + pos[2]];

  it('puts the bodies of each player on the side away from the other', () => {
    const right = surroundingsOf(1, inRoom, [[0.6, 1.5, 1.9], [-0.6, 1.5, 1.9]], []);
    expect(right).toMatchObject({ head: [0.6, 1.5, 1.9], forward: [0, -1], outward: 1 });
    expect(right.players).toHaveLength(2);
    const left = surroundingsOf(0, inRoom, [[-0.6, 1.5, 1.9]], [[1, 1, 1]]);
    expect(left).toMatchObject({ outward: -1, players: [[-0.6, 1.5, 1.9]], puppets: [[1, 1, 1]] });
    expect(freeSpot(left)[0]).toBeLessThan(-1.1);
    expect(freeSpot(right)[0]).toBeGreaterThan(1.1);
  });
});

describe('whom a call means', () => {
  const list: Talkable[] = [{ key: 'c1', name: 'Chess', state: 'idle', convo: 'c1' }, { key: 'c2', name: 'Darts', state: 'idle', convo: 'c2' }, one('a1', 'Builder'), one('a2', 'Painter')];
  const bodies = { bodyOf: (key: string): string | undefined => ({ c1: 'p1', a1: 'p3', a2: 'p4', acp: 'p9' })[key] };

  it('reads who calls: the agent, and the hosted agent\'s conversation', () => {
    expect(callerOf({ by: 'a1', pos: [0, 1, 0] })).toEqual({ by: 'a1' });
    expect(callerOf({ by: 'acp', convo: 'c2' })).toEqual({ by: 'acp', convo: 'c2' });
    // `speak` and `room_caption` named the agent before `by` was there.
    expect(callerOf({ agent: { id: 'a2', name: 'Painter' } })).toEqual({ by: 'a2' });
    expect(callerOf({ convo: 'nonsense', agent: 'a2', by: 7 })).toEqual({});
  });

  it('is the body of the agent that calls', () => {
    expect(bodyOfCaller({ by: 'a2' }, bodies, 'c1', list, 'a1')).toBe('p4');
    expect(bodyOfCaller({ by: 'acp', convo: 'c1' }, bodies, 'c2', list, undefined)).toBe('p1');
  });

  it('is the body of the conversation in front for a conversation that has none', () => {
    expect(bodyOfCaller({ by: 'acp', convo: 'c2' }, bodies, 'c1', list, undefined)).toBe('p1');
    // The hosted agent without conversations has one body.
    expect(bodyOfCaller({ by: 'acp' }, bodies, '', [], undefined)).toBe('p9');
  });

  it('is none for an agent that went without a body, not somebody else\'s', () => {
    expect(bodyOfCaller({ by: 'a7' }, bodies, 'c1', list, 'a1')).toBeUndefined();
  });

  it('with a bridge that does not say who calls, is the only agent that connected by itself, or the chosen one', () => {
    expect(bodyOfCaller({}, bodies, 'c1', list.slice(0, 3), undefined)).toBe('p3');
    expect(bodyOfCaller({}, bodies, 'c1', list, 'a2')).toBe('p4');
    expect(bodyOfCaller({}, bodies, 'c1', list, undefined)).toBeUndefined();
    // The hosted agent always names its conversation, also with such a bridge.
    expect(bodyOfCaller({ convo: 'c1' }, bodies, 'c2', list, 'a2')).toBe('p1');
  });

  it('knows who is talked to without a new choice', () => {
    expect(talkKeyOf('a2', 'c1', list)).toBe('a2');
    expect(talkKeyOf(undefined, 'c2', list)).toBe('c2');
    expect(talkKeyOf('acp', 'c2', list)).toBe('c2');
    expect(talkKeyOf(undefined, '', [{ key: 'acp', name: 'Lobby assistant', state: 'idle' }, one('a1', 'Builder')])).toBe('acp');
    expect(talkKeyOf(undefined, '', [one('a1', 'Builder')])).toBe('a1');
    // Several, and none chosen: whichever asks first.
    expect(talkKeyOf(undefined, '', [one('a1', 'Builder'), one('a2', 'Painter')])).toBeNull();
    expect(talkKeyOf(undefined, '', [])).toBeNull();
  });
});

describe('calling a body', () => {
  it('knows the conversation that is talked to, and none where the hosted agent has no conversations', () => {
    expect(frontOf(null)).toBe('');
    expect(frontOf(sessions([]))).toBe('');
    expect(frontOf(sessions([{ key: 'c1', title: 'One' }, { key: 'c2', title: 'Two' }], 'c2'))).toBe('c2');
    expect(frontOf({ ...sessions([{ key: 'c1', title: 'One' }]), can: false })).toBe('');
  });

  it('sends it to its window, or a step in front of the player, and turns it to the player at its own height', () => {
    expect(calledTo({ pos: { x: 1, y: 1.6, z: 2 }, forward: { x: 0, z: -2 } })).toEqual({ place: [1, 1.6, 0.8], face: [1, 1.6, 2] });
    expect(calledTo({ pos: { x: 1, y: 1.6, z: 2 }, forward: { x: 0, z: -1 } }, [3, 1.2, 0])).toEqual({ place: [3, 1.2, 0], face: [1, 1.2, 2] });
    // Looking straight down: still a place.
    expect(calledTo({ pos: { x: 0, y: 1.6, z: 0 }, forward: { x: 0, z: 0 } }).place).toEqual([0, 1.6, 0]);
  });
});

describe('a body whose agent was deleted', () => {
  it('goes at once, and the others stay', () => {
    const { puppets, bodies } = room();
    bodies.sync([one('c1', 'Scout', { home: 'instance:c1' }), one('c2', 'Scout 2', { home: 'instance:c2' })], 0);
    forgetBodyPlaces(['instance:c1']);
    expect(puppets.list().map((a) => a.name)).toEqual(['Scout 2']);
  });
});

describe('where a body was left', () => {
  const chess: Talkable = { key: 'c1', name: 'Chess', state: 'idle', convo: 'c1', home: 'convo:s-chess' };
  const darts: Talkable = { key: 'c2', name: 'Darts', state: 'idle', convo: 'c2', home: 'convo:s-darts' };

  /** One load of the page: its own puppets, on the storage that stays. */
  function load(kept: { value: string | null; away?: string | null }, seat = () => 0) {
    const puppets = new Puppets({ send: () => undefined });
    const places = bodyPlaces({ read: () => kept.value, write: (v) => (kept.value = v), readAway: () => kept.away ?? null, writeAway: (v) => (kept.away = v) });
    const around = (): Surroundings => ({ head: HEAD, seat: [HEAD[0], 0, HEAD[2]], forward: [0, -1], outward: 1, players: [HEAD], puppets: puppets.list().map((a) => a.pos) });
    const bodies = new AgentBodies({ puppets, around, places, seat });
    const at = (key: string): Vec3Tuple => puppets.get(bodies.bodyOf(key)!)!.pos;
    const put = (key: string, pos: Vec3Tuple): unknown => puppets.setPose(bodies.bodyOf(key)!, pos);
    return { puppets, bodies, at, put };
  }

  // What failed: an extra body that was removed (`puppet_remove`, Put away on its window) stood there again after
  // every reload, as only the page that removed it knew.
  it('stays away after the page was loaded anew when it was taken away, until it is asked back', () => {
    const kept = { value: null as string | null, away: null as string | null };
    const before = load(kept);
    before.bodies.sync([chess, darts], 0);
    const taken = before.bodies.bodyOf('c2')!;
    before.bodies.dismiss(taken);
    before.puppets.remove(taken);

    const after = load(kept);
    after.bodies.sync([chess, darts], 0);
    expect(after.puppets.list().map((a) => a.name)).toEqual(['Chess']);
    expect(after.bodies.anyDismissed).toBe(true);
    expect(after.bodies.recall('c2')).toBe(true);
    after.bodies.sync([chess, darts], 1);
    expect(after.puppets.list().map((a) => a.name)).toEqual(['Chess', 'Darts']);

    const last = load(kept);
    last.bodies.sync([chess, darts], 0);
    expect(last.puppets.list().map((a) => a.name)).toEqual(['Chess', 'Darts']);
  });

  it('has a body again once its agent left the room and came back, also on the next page', () => {
    const kept = { value: null as string | null, away: null as string | null };
    const before = load(kept);
    before.bodies.sync([chess, darts], 0);
    const taken = before.bodies.bodyOf('c2')!;
    before.bodies.dismiss(taken);
    before.puppets.remove(taken);
    // Put away, and brought back.
    before.bodies.sync([chess], 1);
    before.bodies.sync([chess, darts], 2);
    expect(before.puppets.list().map((a) => a.name)).toEqual(['Chess', 'Darts']);
    const after = load(kept);
    after.bodies.sync([chess, darts], 0);
    expect(after.puppets.list().map((a) => a.name)).toEqual(['Chess', 'Darts']);
  });

  it('is where it is again after the page was loaded anew', () => {
    const kept = { value: null as string | null };
    const before = load(kept);
    before.bodies.sync([chess], 0);
    before.put('c1', [-1, 1.3, 0.5]);
    before.bodies.sync([chess], 2000);
    const after = load(kept);
    after.bodies.sync([chess], 0);
    expect(after.at('c1')).toEqual([-1, 1.3, 0.5]);
  });

  // What failed: a new session under a name used before stood where the last one went, with its back to the player.
  it('turns to its player where it was left with its back to them, and else stays as it was turned', () => {
    const kept = { value: null as string | null };
    const before = load(kept);
    before.bodies.sync([chess, darts], 0);
    const aside = lookRotation([1, 0, 0.2])!;
    // Both stand ahead of the player: one looks on towards the screens, one to the side.
    before.puppets.setPose(before.bodies.bodyOf('c1')!, [HEAD[0], 1.5, -1], [0, 0, 0, 1]);
    before.puppets.setPose(before.bodies.bodyOf('c2')!, [HEAD[0], 1.5, 0], aside);
    before.bodies.sync([chess, darts], 2000);
    const after = load(kept);
    after.bodies.sync([chess, darts], 0);
    const rot = (key: string) => after.puppets.get(after.bodies.bodyOf(key)!)!.rot;
    expect(after.at('c1')).toEqual([HEAD[0], 1.5, -1]);
    expect(angleBetween(rot('c1'), lookRotation([0, 0, 1])!)).toBeCloseTo(0);
    expect(angleBetween(rot('c2'), aside)).toBeCloseTo(0);
  });

  it('turns to its player also when they take another seat, where it was left with its back to them', () => {
    const kept = { value: null as string | null };
    const before = load(kept, () => 1);
    before.bodies.sync([chess], 0);
    before.puppets.setPose(before.bodies.bodyOf('c1')!, [HEAD[0], 1.5, -1], [0, 0, 0, 1]);
    before.bodies.sync([chess], 2000);
    let seat = 0;
    const after = load(kept, () => seat);
    after.bodies.sync([chess], 0);
    seat = 1;
    after.bodies.sync([chess], 16);
    for (let i = 0; i < 200; i++) after.puppets.update(0.016, 16 + i * 16);
    expect(after.at('c1')).toEqual([HEAD[0], 1.5, -1]);
    expect(angleBetween(after.puppets.get(after.bodies.bodyOf('c1')!)!.rot, lookRotation([0, 0, 1])!)).toBeCloseTo(0);
  });

  it('goes by the conversation, as a restarted bridge numbers them anew', () => {
    const kept = { value: null as string | null };
    const { bodies, at, put, puppets } = load(kept);
    bodies.sync([chess, darts], 0);
    put('c1', [-1, 1.3, 0.5]);
    put('c2', [1, 1.3, 0.5]);
    bodies.sync([chess, darts], 2000);
    bodies.sync(null, 3000);
    bodies.sync([{ ...darts, key: 'c1', convo: 'c1' }, { ...chess, key: 'c2', convo: 'c2' }], 4000);
    expect(at('c1')).toEqual([1, 1.3, 0.5]);
    expect(at('c2')).toEqual([-1, 1.3, 0.5]);
    expect(puppets.list()).toHaveLength(2);
  });

  it('lets the body of a conversation that did not come back leave after the wait, and keeps its place', () => {
    const kept = { value: null as string | null };
    const { bodies, puppets, at, put } = load(kept);
    bodies.sync([chess, darts], 0);
    put('c2', [1, 1.3, 0.5]);
    bodies.sync([chess, darts], 2000);
    const reopened = { ...darts, key: 'c1', convo: 'c1' };
    bodies.sync([reopened], 3000);
    expect(at('c1')).toEqual([1, 1.3, 0.5]);
    bodies.sync([reopened], 3001);
    bodies.sync([reopened], 3001 + BODY_GRACE_MS);
    expect(puppets.list()).toHaveLength(1);
    bodies.sync([reopened, { ...chess, key: 'c2', convo: 'c2' }], 30_000);
    expect(puppets.list()).toHaveLength(2);
  });

  it('is kept for each seat, as a place is in the room', () => {
    const kept = { value: null as string | null };
    let seat = 1;
    const before = load(kept, () => seat);
    before.bodies.sync([chess], 0);
    before.put('c1', [-1, 1.3, 0.5]);
    before.bodies.sync([chess], 2000);
    seat = 0;
    const after = load(kept, () => seat);
    after.bodies.sync([chess], 0);
    expect(after.at('c1')).not.toEqual([-1, 1.3, 0.5]);
    seat = 1;
    after.bodies.sync([chess], 16);
    expect(after.at('c1')).toEqual([-1, 1.3, 0.5]);
  });

  it('keeps the places written last, and takes nothing from what it cannot read', () => {
    const kept = { value: 'not json' as string | null };
    const places = bodyPlaces({ read: () => kept.value, write: (v) => (kept.value = v) });
    for (let i = 0; i <= MAX_BODY_PLACES; i++) places.set(0, `convo:${i}`, { pos: [0, 1, 0], rot: [0, 0, 0, 1] });
    const again = bodyPlaces({ read: () => kept.value, write: () => undefined });
    expect(again.get(0, 'convo:0')).toBeUndefined();
    expect(again.get(0, `convo:${MAX_BODY_PLACES}`)).toBeDefined();
  });
});

describe('whose bodies are whose to move', () => {
  const puppets = { get: (id: string) => ({ b1: { id: 'b1', name: 'Claude', agent: true }, b2: { id: 'b2', name: 'Builder', agent: true }, p1: { id: 'p1', name: 'p1' } })[id] ?? null };
  const keys: Record<string, string> = { c1: 'b1', a1: 'b2' };
  const bodies = { bodyOf: (key: string) => keys[key] };
  const deps = { puppets, bodies, front: () => 'c1' };
  const builder = { id: 'b2', name: 'Builder' };

  it('leaves an agent its own body and every spare puppet', () => {
    expect(othersBody({ by: 'acp', convo: 'c1' }, 'b1', deps)).toBeNull();
    expect(othersBody({ by: 'a1' }, 'b2', deps)).toBeNull();
    expect(othersBody({ by: 'a1' }, 'p1', deps)).toBeNull();
    expect(othersBody({ by: 'acp', convo: 'c1' }, 'nothing', deps)).toBeNull();
  });

  it('holds another body back, also from one with none of its own', () => {
    expect(othersBody({ by: 'acp', convo: 'c1' }, 'b2', deps)).toEqual(builder);
    // The body in front does not stand in for one that has none.
    expect(othersBody({ by: 'acp', convo: 'c9' }, 'b1', deps)).toEqual({ id: 'b1', name: 'Claude' });
  });

  it('takes the one body of an agent without conversations for that agent\'s', () => {
    const one = { puppets, bodies: { bodyOf: (key: string) => (key === 'acp' ? 'b1' : undefined) }, front: () => '' };
    expect(othersBody({ by: 'acp', convo: 'c1' }, 'b1', one)).toBeNull();
  });

  it('asks for a script before it moves another body, and lets it look and the players act', () => {
    const done: string[] = [];
    let yes = false;
    const asked: unknown[] = [];
    const act = gatedPuppets((op: string) => done.push(op), {
      ...deps,
      mayMove: (caller, target) => {
        asked.push([caller, target]);
        return yes;
      },
    });
    const script = { by: 'acp', convo: 'c1' };
    expect(() => act('puppet_move', { id: 'b2' }, script)).toThrow(/another agent's body/);
    act('puppet_sense', { id: 'b2' }, script);
    act('puppet_move', { id: 'b1' }, script);
    act('puppet_move', { id: 'b2' });
    expect(asked).toEqual([[script, builder]]);
    yes = true;
    act('puppet_remove', { id: 'b2' }, script);
    expect(done).toEqual(['puppet_sense', 'puppet_move', 'puppet_move', 'puppet_remove']);
  });

  it('tells the tools which puppet a call means, and whose it is', async () => {
    const { puppet_target } = targetOp((args) => (typeof args.id === 'string' ? args.id : 'b1'), deps);
    expect(await puppet_target({ by: 'acp', convo: 'c1' })).toEqual({ id: 'b1', others: null });
    expect(await puppet_target({ id: 'b2', by: 'acp', convo: 'c1' })).toEqual({ id: 'b2', others: builder });
  });
});

describe('what is written down of bodies', () => {
  const since = (from: number) => debugEvents(100, from).events.filter((e) => e.kind.startsWith('body.'));

  it('says when one is made, waits and leaves, and why, once each', () => {
    const { bodies, puppets } = room();
    const from = debugEvents(1).next;
    bodies.sync([one('a1', 'Builder')], 0);
    bodies.sync([one('a1', 'Builder')], 16);
    bodies.sync([], 32);
    bodies.sync([], 48);
    bodies.sync([], 32 + BODY_GRACE_MS);
    expect(since(from).map((e) => [e.kind, e.key, e.name])).toEqual([
      ['body.made', 'a1', 'Builder'],
      ['body.waiting', 'a1', 'Builder'],
      ['body.removed', 'a1', 'Builder'],
    ]);
    expect(since(from).every((e) => typeof e.why === 'string' && typeof e.puppet === 'string')).toBe(true);
    expect(puppets.list()).toEqual([]);
  });

  it('shows how the bodies and the puppets are now', () => {
    const { bodies } = room();
    bodies.sync([one('a1', 'Builder', { home: 'agent:Builder' })], 0);
    expect(debugView('bodies')).toMatchObject({ bodies: [{ key: 'a1', name: 'Builder', home: 'agent:Builder', waiting: false }] });
    expect(debugView('puppets')).toMatchObject([{ name: 'Builder', own: true, body: true }]);
  });

  it('leaves two agents of one name each with its own body', () => {
    const { bodies } = room();
    const two = [one('a1', 'Twin', { home: 'agent:Twin' }), one('a2', 'Twin', { home: 'agent:Twin' })];
    bodies.sync(two, 0);
    const made = bodies.entries();
    const from = debugEvents(1).next;
    bodies.sync(two, 16);
    bodies.sync(two, 32);
    expect(new Map(bodies.entries())).toEqual(new Map(made));
    expect(since(from)).toEqual([]);
  });
});

describe('nothing is done without a puppet', () => {
  it('gives whoever has just joined its body, and refuses one whose body was taken away or finds no room', async () => {
    const { bodies } = room();
    let list = [one('a1', 'Mason')];
    const { agent_body } = bodyOp(() => bodies.sync(list, 0), (args) => bodies.bodyOf(String(args.by)), () => bodies);
    const { puppet } = await agent_body({ by: 'a1' });
    bodies.dismiss(puppet);
    await expect(agent_body({ by: 'a1' })).rejects.toThrow('taken away');
    list = [];
    await expect(agent_body({ by: 'a2' })).rejects.toThrow('no puppet');
  });
});
