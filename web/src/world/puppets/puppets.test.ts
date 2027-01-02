import { describe, expect, it } from 'vitest';
import { ACTOR_LOOK_MS, ACTOR_MOVE_WAIT_MS, Puppets, HAND_REACH_M, angleBetween, handRest, handsOf, lookRotation, slerp, throwVelocity, type HandWorld } from './puppets.ts';
import type { Vec3Tuple } from '../../protocol/packets.ts';
import { WORLD_MAX_ACTORS, WorldError, type WorldActorMessage } from '../types.ts';

/** Two sides, each of which gets what the other sends at once. */
function pair() {
  const sent: WorldActorMessage[] = [];
  const b: Puppets = new Puppets({ send: () => undefined });
  const a = new Puppets({
    send: (m) => {
      sent.push(m);
      b.handleMessage(JSON.parse(JSON.stringify(m)));
    },
  });
  return { a, b, sent };
}

/** Runs both sides for `seconds`, 60 frames in each. */
function run(sides: Puppets[], seconds: number, fromMs = 0): number {
  const frames = Math.round(seconds * 60);
  for (let i = 1; i <= frames; i++) for (const s of sides) s.update(1 / 60, fromMs + (i * 1000) / 60);
  return fromMs + seconds * 1000;
}

const forward = (rot: readonly number[]): number[] => {
  const [x, y, z, w] = rot;
  return [-2 * (x * z + w * y), -2 * (y * z - w * x), -(1 - 2 * (x * x + y * y))];
};

describe('lookRotation', () => {
  it('turns -Z towards the direction, the right way up', () => {
    for (const dir of [[0, 0, -1], [1, 0, 0], [-1, 0, 1], [0.3, 0.5, -1], [0, -0.4, 1]] as const) {
      const f = forward(lookRotation([...dir])!);
      const len = Math.hypot(...dir);
      dir.forEach((d, i) => expect(f[i]).toBeCloseTo(d / len, 5));
    }
    expect(lookRotation([0, 0, 0])).toBeNull();
  });

  it('is met by slerp at the end, the short way round', () => {
    const [a, b] = [lookRotation([0, 0, -1])!, lookRotation([1, 0, 0.2])!];
    expect(angleBetween(slerp(a, b, 1), b)).toBeCloseTo(0, 5);
    expect(angleBetween(slerp(a, b, 0.5), a)).toBeCloseTo(angleBetween(a, b) / 2, 5);
    expect(angleBetween(slerp(a, [-b[0], -b[1], -b[2], -b[3]], 1), b)).toBeCloseTo(0, 5);
  });
});

describe('Puppets', () => {
  it('shows a puppet to the other side, follows its name, and takes it away', () => {
    const { a, b } = pair();
    a.spawn({ id: 'c1', name: 'Builder', pos: [0, 1.4, 1] });
    expect(b.shown()).toEqual([{ actor: { id: 'c1', name: 'Builder', pos: [0, 1.4, 1], rot: [0, 0, 0, 1], state: 'idle' }, own: false }]);
    expect(a.shown()[0].own).toBe(true);
    a.rename('c1', 'Tower');
    run([a, b], 0.2);
    expect(b.shown()[0].actor.name).toBe('Tower');
    expect(a.remove('c1')).toBe(true);
    expect(b.shown()).toEqual([]);
    expect(a.remove('c1')).toBe(false);
  });

  it('gives a puppet an id and a name where it has none, and faces it where it is told', () => {
    const { a, sent } = pair();
    const first = a.spawn({ pos: [0, 9, 0], look_at: [5, 2.5, 0] });
    // Its eyes are no higher than a puppet's can be.
    expect(first).toMatchObject({ id: 'p1', name: 'p1', pos: [0, 2.5, 0] });
    expect(forward(first.rot)[0]).toBeCloseTo(1, 5);
    expect(a.spawn({ name: '  ', pos: [0, 1, 0] })).toMatchObject({ id: 'p2', name: 'Agent' });
    expect(sent[0]).not.toHaveProperty('agent');
    // An agent's body says so, for the other side to draw it as one.
    a.spawn({ id: 'me', pos: [0, 1, 0], agent: true });
    expect(sent[2]).toMatchObject({ type: 'world_actor', id: 'me', agent: true });
  });

  it('refuses an id that is taken or misspelt, and more than a side may have', () => {
    const { a } = pair();
    for (let i = 1; i <= WORLD_MAX_ACTORS; i++) a.spawn({ pos: [0, 1, 0] });
    expect(() => a.spawn({ pos: [0, 1, 0] })).toThrow(/at most/);
    a.remove('p1');
    expect(() => a.spawn({ id: 'p2', pos: [0, 1, 0] })).toThrow(/already/);
    expect(() => a.spawn({ id: 'No Good', pos: [0, 1, 0] })).toThrow(WorldError);
    expect(() => a.spawn({ pos: [0, 99, 0] })).toThrow(WorldError);
  });

  it('clears the puppets that are nobody\'s body, and leaves the agents theirs', () => {
    const { a, b } = pair();
    a.spawn({ pos: [0, 1, 0] });
    a.spawn({ id: 'me', pos: [0, 1, 0], agent: true });
    a.spawn({ pos: [1, 1, 0] });
    expect(a.clear()).toBe(2);
    expect(a.list().map((p) => p.id)).toEqual(['me']);
    expect(b.shown().map((p) => p.actor.id)).toEqual(['me']);
  });

  it('is put somewhere at once by a script, which ends a move', async () => {
    const { a } = pair();
    a.spawn({ id: 'c1', pos: [0, 1.4, 0] });
    const moving = a.moveTo('c1', [5, 1.4, 0]);
    expect(a.setPose('c1', [1, 1, 1], [0, 1, 0, 0])).toMatchObject({ pos: [1, 1, 1], rot: [0, 1, 0, 0] });
    expect(await moving).toMatchObject({ arrived: false });
    run([a], 0.5);
    expect(a.get('c1')!.pos).toEqual([1, 1, 1]);
    expect(() => a.setPose('c1', [0, 1, 0], [0, 0, 0, 3])).toThrow(/quaternion/);
    expect(() => a.setPose('nobody', [0, 1, 0])).toThrow(/no puppet/);
  });

  it('glides to where it is sent, turned the way it goes, and the other side follows', async () => {
    const { a, b, sent } = pair();
    a.spawn({ id: 'c1', name: 'Builder', pos: [0, 1.4, 1] });
    const moving = a.moveTo('c1', [2, 1.4, 1], 1);
    run([a, b], 1);
    expect(a.get('c1')!.pos[0]).toBeCloseTo(1, 1);
    // Told ten times a second, not every frame.
    expect(sent.length).toBeGreaterThan(8);
    expect(sent.length).toBeLessThan(14);
    run([a, b], 1.5, 1000);
    expect(await moving).toEqual({ pos: [2, 1.4, 1], arrived: true });
    expect(forward(a.get('c1')!.rot)[0]).toBeCloseTo(1, 2);
    const theirs = b.shown()[0].actor;
    expect(theirs.pos[0]).toBeCloseTo(2, 1);
    expect(forward(theirs.rot)[0]).toBeCloseTo(1, 1);
  });

  it('answers a move that is cut short, or takes long', async () => {
    const { a } = pair();
    a.spawn({ id: 'c1', name: 'Builder', pos: [0, 1.4, 0] });
    const first = a.moveTo('c1', [20, 1.4, 0], 0.5);
    run([a], 1);
    const second = a.moveTo('c1', [0, 1.4, 25], 0.5);
    expect(await first).toMatchObject({ arrived: false });
    run([a], ACTOR_MOVE_WAIT_MS / 1000 + 0.1, 1000);
    const late = await second;
    expect(late.arrived).toBe(false);
    expect(late.eta_s).toBeGreaterThan(0);
    a.remove('c1');
  });

  it('checks what an agent asks of it', () => {
    const { a } = pair();
    expect(() => a.moveTo('c1', [0, 1, 0])).toThrow(/no puppet/);
    a.spawn({ id: 'c1', name: 'Builder', pos: [0, 1.4, 0] });
    expect(() => a.moveTo('c1', [0, 1, 99])).toThrow(WorldError);
    expect(() => a.moveTo('c1', [0, 1, 0], 50)).toThrow(/speed/);
    expect(() => a.moveTo('c1', 'there')).toThrow(WorldError);
    expect(() => a.lookAt('c1', [0, 1.4, 0])).toThrow(/no direction/);
  });

  it('turns its head to a point', () => {
    const { a, b } = pair();
    a.spawn({ id: 'c1', name: 'Builder', pos: [0, 1.4, 0] });
    a.lookAt('c1', [0, 0.4, 1]);
    run([a, b], 2);
    const f = forward(a.get('c1')!.rot);
    expect(f[2]).toBeGreaterThan(0.6);
    expect(f[1]).toBeLessThan(-0.6);
    expect(angleBetween(b.shown()[0].actor.rot, a.get('c1')!.rot)).toBeLessThan(0.05);
  });

  it('lights its eyes for a picture on both sides, over what it was doing', () => {
    const { a, b } = pair();
    a.spawn({ id: 'c1', name: 'Builder', pos: [0, 1.4, 0] });
    a.setState('c1', 'working');
    for (const s of [a, b]) s.update(0.016, 10);
    expect(b.shown()[0].actor.state).toBe('working');
    a.looked('c1', 10);
    for (const s of [a, b]) s.update(0.016, 20);
    expect(b.shown()[0].actor.state).toBe('looking');
    for (const s of [a, b]) s.update(0.016, 30 + ACTOR_LOOK_MS);
    expect(b.shown()[0].actor.state).toBe('working');
  });

  it('tells a friend who comes later, and forgets the bodies of one who leaves', () => {
    const { a, b, sent } = pair();
    a.spawn({ id: 'c1', name: 'Builder', pos: [0, 1.4, 0] });
    b.peerClosed();
    expect(b.shown()).toEqual([]);
    sent.length = 0;
    a.peerJoined();
    expect(sent).toHaveLength(1);
    expect(b.shown()).toHaveLength(1);
  });

  it('does not show the puppets of a friend who cannot be reached, and shows them again when they can', () => {
    const { a, b } = pair();
    a.spawn({ id: 'theirs', pos: [0, 1.5, 0] });
    b.spawn({ id: 'mine', pos: [1, 1.5, 0] });
    run([a, b], 0.2);
    const ids = () => b.shown().map(({ actor }) => actor.id);
    expect(ids()).toEqual(['mine', 'theirs']);
    b.setPeerAway(true);
    expect(ids()).toEqual(['mine']);
    b.setPeerAway(false);
    expect(ids()).toEqual(['mine', 'theirs']);
  });

  it('leaves other messages alone, and drops a puppet that is not as agreed', () => {
    const { b } = pair();
    expect(b.handleMessage({ type: 'world_talk', on: true })).toBe(false);
    expect(b.handleMessage(null)).toBe(false);
    expect(b.handleMessage({ type: 'world_actor', id: 'c1', name: 'x', pos: [0, 99, 0], rot: [0, 0, 0, 1], state: 'idle' })).toBe(true);
    expect(b.shown()).toEqual([]);
    for (let i = 0; i < WORLD_MAX_ACTORS + 3; i++) b.handleMessage({ type: 'world_actor', id: `c${i}`, name: 'x', pos: [0, 1, 0], rot: [0, 0, 0, 1], state: 'idle' });
    expect(b.shown()).toHaveLength(WORLD_MAX_ACTORS);
  });
});

/** A room of things that hands can take, with what was done to them. */
function room(things: Record<string, { pos: Vec3Tuple; grabbable?: boolean; inPlayersHand?: boolean }>) {
  const held = new Set<string>();
  const log: unknown[] = [];
  const world: HandWorld = {
    thing: (id) => (things[id] ? { rot: [0, 0, 0, 1], grabbable: true, inPlayersHand: false, free: !held.has(id), ...things[id] } : null),
    tagged: (tag) => Object.keys(things).filter((id) => id.startsWith(tag)),
    grab: (id) => (id === 'friends' ? false : (held.add(id), true)),
    moveHeld: (id, pos) => void (things[id].pos = [...pos]),
    release: (id, linvel) => {
      held.delete(id);
      log.push(['released', id, linvel.map((v) => Math.round(v * 100) / 100)]);
    },
    isHeld: (id) => held.has(id),
    emit: (name, id, puppet, _v, caught) => void log.push(caught ? [name, id, puppet, 'caught'] : [name, id, puppet]),
    gravity: () => 9.81,
  };
  const sent: WorldActorMessage[] = [];
  const b: Puppets = new Puppets({ send: () => undefined });
  const a = new Puppets({ world, send: (m) => (sent.push(m), void b.handleMessage(JSON.parse(JSON.stringify(m)))) });
  return { a, b, things, held, log, sent };
}

describe('hands', () => {
  it('are by its sides, level whatever way the head nods, and not told of while they are', () => {
    const { a, b, sent } = room({});
    a.spawn({ id: 'p', pos: [0, 1.4, 0], look_at: [0, 0, -5] });
    a.lookAt('p', [0, 0, -0.2]);
    run([a, b], 1);
    const [left, right] = handsOf(a.get('p')!);
    expect(left).toEqual(handRest([0, 1.4, 0], [0, 0, 0, 1], 'left'));
    expect(right[0]).toBeCloseTo(-left[0], 5);
    expect(right[1]).toBeCloseTo(left[1], 5);
    expect(sent.every((m) => !('hands' in m))).toBe(true);
  });

  it('take a thing within reach, carry it along, and put it down somewhere', async () => {
    const { a, b, things, held, log } = room({ cube: { pos: [0.2, 1.1, -0.3] } });
    a.spawn({ id: 'p', pos: [0, 1.4, 0] });
    const grabbing = a.grab('p', 'cube');
    run([a, b], 1);
    expect(await grabbing).toEqual({ hand: 'right', holding: 'cube' });
    expect(held.has('cube')).toBe(true);
    expect(a.holding('p')).toEqual({ right: 'cube' });
    // The other side sees the hand held out.
    expect(b.shown()[0].actor.hands).toBeDefined();
    void a.moveTo('p', [3, 1.4, 0], 2);
    run([a, b], 2);
    expect(things.cube.pos[0]).toBeGreaterThan(2.8);
    // Out of reach: it goes there, then lets go without a push.
    const putting = a.release('p', undefined, [5, 0.8, 1]);
    run([a, b], 4);
    expect(await putting).toEqual({ hand: 'right', holding: null, released: 'cube' });
    expect(things.cube.pos[0]).toBeCloseTo(5, 1);
    expect(things.cube.pos[1]).toBeCloseTo(0.8, 1);
    expect(log).toEqual([['grab', 'cube', 'p'], ['released', 'cube', [0, 0, 0]], ['release', 'cube', 'p']]);
    // And the hand goes back, after which nothing more is said of hands.
    run([a, b], 1);
    expect(a.get('p')!.hands).toBeUndefined();
    expect(b.shown()[0].actor.hands).toBeUndefined();
  });

  it('go to a thing that is out of reach, and take the second with the other hand', async () => {
    const { a, held } = room({ far: { pos: [2, 0.5, 2] }, near: { pos: [2.1, 0.5, 2] }, third: { pos: [2, 0.6, 2.1] } });
    a.spawn({ id: 'p', pos: [0, 1.4, 0] });
    const first = a.grab('p', 'far');
    run([a], 5);
    expect(await first).toEqual({ hand: 'right', holding: 'far' });
    const second = a.grab('p', 'near');
    run([a], 2);
    expect(await second).toEqual({ hand: 'left', holding: 'near' });
    expect([...held].sort()).toEqual(['far', 'near']);
    expect(() => a.grab('p', 'third')).toThrow(/both its hands are full/);
    expect(() => a.grab('p', 'third', 'left')).toThrow(/left hand holds "near"/);
  });

  it('refuse what cannot be taken, and say why', async () => {
    const { a } = room({ wall: { pos: [0, 1, 0], grabbable: false }, mine: { pos: [0, 1, 0], inPlayersHand: true }, friends: { pos: [0.1, 1.2, -0.2] } });
    a.spawn({ id: 'p', pos: [0, 1.4, 0] });
    expect(() => a.grab('p', 'ghost')).toThrow(/no entity/);
    expect(() => a.grab('p', 'wall')).toThrow(/not grabbable/);
    expect(() => a.grab('p', 'mine')).toThrow(/the player holds/);
    expect(() => a.grab('p', 'friends', 'both')).toThrow(/"left" or "right"/);
    expect(() => a.release('p')).toThrow(/hands are empty/);
    expect(() => a.throwAt('p', [0, 0, 0], 'left')).toThrow(/left hand is empty/);
    const taking = a.grab('p', 'friends');
    run([a], 1);
    await expect(taking).rejects.toThrow(/the friend has it/);
    // Sent elsewhere on the way: the grab is off.
    const { a: c } = room({ far: { pos: [9, 1, 9] } });
    c.spawn({ id: 'p', pos: [0, 1.4, 0] });
    const off = c.grab('p', 'far');
    run([c], 0.5);
    void c.moveTo('p', [0, 1.4, 0]);
    await expect(off).rejects.toThrow(/sent elsewhere/);
  });

  it('let go when the player takes the thing, or when it is no longer held', async () => {
    const { a, held, log } = room({ cube: { pos: [0.1, 1.2, -0.2] }, ball: { pos: [-0.1, 1.2, -0.2] } });
    a.spawn({ id: 'p', pos: [0, 1.4, 0] });
    const both = [a.grab('p', 'cube', 'right')];
    run([a], 1);
    both.push(a.grab('p', 'ball', 'left'));
    run([a], 1);
    await Promise.all(both);
    a.taken('cube');
    held.delete('ball'); // The friend took it.
    run([a], 0.1);
    expect(a.holding('p')).toEqual({});
    // Neither was let go of by the puppet: nothing is said of a release.
    expect(log.filter((l) => (l as string[])[0] !== 'grab')).toEqual([]);
  });

  it('throw for the thing to come down where it is told', async () => {
    const { a, log } = room({ ball: { pos: [0.1, 1.2, -0.2] } });
    a.spawn({ id: 'p', pos: [0, 1.4, 0] });
    const grabbing = a.grab('p', 'ball');
    run([a], 1);
    await grabbing;
    run([a], 1);
    const thrown = a.throwAt('p', [0, 0.5, -4]);
    expect(thrown).toMatchObject({ hand: 'right', released: 'ball', reaches: true });
    expect(log.at(-1)).toEqual(['release', 'ball', 'p']);
    expect(a.holding('p')).toEqual({});
    expect(() => a.throwAt('p', [0, 0, 0])).toThrow(/empty/);
  });

  it('reach as far as they can, and are dropped from when the puppet goes', async () => {
    const { a, held, things } = room({ cube: { pos: [0.1, 1.2, -0.2] } });
    a.spawn({ id: 'p', pos: [0, 1.4, 0] });
    const grabbing = a.grab('p', 'cube', 'left');
    run([a], 1);
    await grabbing;
    a.reach('p', [0, 1.2, -9], 'left');
    run([a], 2);
    expect(Math.hypot(things.cube.pos[0], things.cube.pos[1] - 1.2, things.cube.pos[2])).toBeCloseTo(HAND_REACH_M, 2);
    a.reach('p', null, 'left');
    run([a], 2);
    expect(things.cube.pos[2]).toBeGreaterThan(-0.3);
    a.remove('p');
    expect(held.size).toBe(0);
  });
});

describe('catching', () => {
  /** Runs the side while a thing flies from `from` with `vel`, until it is caught or on the floor. Returns whether it was caught. */
  function fly(r: ReturnType<typeof room>, id: string, from: Vec3Tuple, vel: Vec3Tuple, seconds = 2): boolean {
    const v: Vec3Tuple = [...vel];
    r.things[id].pos = [...from];
    for (let i = 0; i < seconds * 60; i++) {
      r.a.update(1 / 60, i * (1000 / 60));
      if (r.held.has(id)) return true;
      const p = r.things[id].pos;
      if (p[1] <= 0.05) return false;
      v[1] -= 9.81 / 60;
      r.things[id].pos = [p[0] + v[0] / 60, p[1] + v[1] / 60, p[2] + v[2] / 60];
    }
    return false;
  }
  /** A lob from 4 m in front of the puppet at the origin, to come down `dx` beside its chest. */
  const lob = (dx = 0): [Vec3Tuple, Vec3Tuple] => [[0, 1.2, -4], throwVelocity([0, 1.2, -4], [dx, 1.1, 0], 9.81, undefined, 10).velocity];

  it('takes what flies within reach of a free hand, and says that it was caught', () => {
    const r = room({ ball: { pos: [0, 1.2, -4] } });
    r.a.spawn({ id: 'p', pos: [0, 1.4, 0] });
    expect(r.a.setCatch('p', { entities: ['ball'] })).toEqual({ entities: ['ball'], move: false, speed: 1 });
    expect(fly(r, 'ball', ...lob())).toBe(true);
    expect(r.log).toEqual([['grab', 'ball', 'p', 'caught']]);
    expect(Object.values(r.a.holding('p'))).toEqual(['ball']);
    // It did not go anywhere for it.
    expect(r.a.get('p')!.pos).toEqual([0, 1.4, 0]);
  });

  it('lets pass what it was not told to catch, what is out of reach, and what lies still', () => {
    const r = room({ ball: { pos: [0, 1.2, -4] }, stone: { pos: [0, 1.2, -4] }, still: { pos: [0.2, 1.2, -0.2] } });
    r.a.spawn({ id: 'p', pos: [0, 1.4, 0] });
    r.a.setCatch('p', { entities: ['ball', 'still'] });
    expect(fly(r, 'stone', ...lob())).toBe(false);
    expect(fly(r, 'ball', ...lob(2))).toBe(false);
    r.a.update(1 / 60, 0);
    r.a.update(1 / 60, 17);
    expect(r.held.size).toBe(0);
    expect(r.a.get('p')!.pos).toEqual([0, 1.4, 0]);
    // And nothing once it is told to stop.
    expect(r.a.setCatch('p', null)).toBeNull();
    expect(fly(r, 'ball', ...lob())).toBe(false);
  });

  it('goes to where a thing comes down when it may, if it gets there in time', () => {
    const far = room({ ball: { pos: [0, 1.2, -4] } });
    far.a.spawn({ id: 'p', pos: [0, 1.4, 0] });
    far.a.setCatch('p', { tag: 'ball', move: true, speed: 3 });
    expect(fly(far, 'ball', ...lob(1.6))).toBe(true);
    expect(far.a.get('p')!.pos[0]).toBeGreaterThan(0.5);
    // Too slow for it: it stays where it is.
    const slow = room({ ball: { pos: [0, 1.2, -4] } });
    slow.a.spawn({ id: 'p', pos: [0, 1.4, 0] });
    slow.a.setCatch('p', { tag: 'ball', move: true, speed: 0.3 });
    expect(fly(slow, 'ball', ...lob(2.5))).toBe(false);
    expect(slow.a.get('p')!.pos).toEqual([0, 1.4, 0]);
  });

  it('does not catch with full hands, from a hand, or what it has just thrown', async () => {
    const r = room({ ball: { pos: [0, 1.2, -4] }, a1: { pos: [0.1, 1.2, -0.2] }, a2: { pos: [-0.1, 1.2, -0.2] } });
    r.a.spawn({ id: 'p', pos: [0, 1.4, 0] });
    r.a.setCatch('p', { entities: ['ball'] });
    // In the player's hand it moves, but does not fly.
    r.things.ball.inPlayersHand = true;
    expect(fly(r, 'ball', ...lob())).toBe(false);
    r.things.ball.inPlayersHand = false;
    for (const id of ['a1', 'a2']) {
      const got = r.a.grab('p', id);
      run([r.a], 1);
      await got;
    }
    expect(fly(r, 'ball', ...lob())).toBe(false);
    // One hand free again: straight up, and it leaves its own throw alone on the way.
    await r.a.release('p', 'right');
    r.a.setCatch('p', { entities: ['a2'], hand: 'right' });
    run([r.a], 1);
    r.a.throwAt('p', [0, 3, -0.3], 'left');
    r.a.update(1 / 60, 0);
    r.things.a2.pos = [r.things.a2.pos[0], r.things.a2.pos[1] + 0.05, r.things.a2.pos[2]];
    r.a.update(1 / 60, 17);
    expect(r.held.has('a2')).toBe(false);
  });

  it('refuses an order that says nothing, or too much', () => {
    const r = room({});
    r.a.spawn({ id: 'p', pos: [0, 1.4, 0] });
    expect(() => r.a.setCatch('p', {})).toThrow(/say what to catch/);
    expect(() => r.a.setCatch('p', { entities: Array.from({ length: 17 }, (_, i) => `b${i}`) })).toThrow(/at most 16/);
    expect(() => r.a.setCatch('p', { tag: 'ball', speed: 9 })).toThrow(/speed/);
    expect(() => r.a.setCatch('p', { tag: 'ball', move: 'yes' })).toThrow(/move/);
    expect(() => r.a.setCatch('nobody', { tag: 'ball' })).toThrow(/no puppet/);
    expect(r.a.catchOf('p')).toBeNull();
  });
});

describe('throwVelocity', () => {
  /** Where something let go of at `from` with `v` is when it is back at the height `y`. */
  const lands = (from: Vec3Tuple, v: Vec3Tuple, y: number, g = 9.81): Vec3Tuple => {
    const t = (v[1] + Math.sqrt(v[1] * v[1] + 2 * g * (from[1] - y))) / g;
    return [from[0] + v[0] * t, y, from[2] + v[2] * t];
  };

  it('comes down on the target, at the speed asked for or the least that does', () => {
    const from: Vec3Tuple = [0, 1.2, 0];
    for (const [to, speed] of [[[3, 0, 0], undefined], [[0, 0.8, -2], 6], [[-1, 1.2, 1], undefined], [[2, 2, 2], 8]] as Array<[Vec3Tuple, number | undefined]>) {
      const { velocity, reaches } = throwVelocity(from, to, 9.81, speed, 10);
      expect(reaches).toBe(true);
      const at = lands(from, velocity, to[1]);
      expect(at[0]).toBeCloseTo(to[0], 1);
      expect(at[2]).toBeCloseTo(to[2], 1);
      if (speed) expect(Math.hypot(...velocity)).toBeCloseTo(speed, 5);
    }
  });

  it('throws as far as it can at what is too far, and straight where nothing pulls', () => {
    const far = throwVelocity([0, 1, 0], [30, 1, 0], 9.81, undefined, 10);
    expect(far.reaches).toBe(false);
    expect(Math.hypot(...far.velocity)).toBeCloseTo(10, 5);
    expect(far.velocity[1]).toBeCloseTo(far.velocity[0], 5);
    expect(throwVelocity([0, 1, 0], [0, 1, -3], 0, 3, 10)).toEqual({ velocity: [0, 0, -3], reaches: true });
    expect(throwVelocity([0, 1, 0], [0, 3, 0], 9.81, undefined, 10).velocity[1]).toBeGreaterThan(6.2);
  });
});

describe('puppet colours', () => {
  it('normalizes optional #rrggbb color on spawn and setColor, and clears it with undefined', () => {
    const r = room({});
    r.a.spawn({ id: 'guppi', pos: [0, 1.4, 0], agent: true, color: '#2EC4B6' });
    expect(r.a.get('guppi')?.color).toBe('#2ec4b6');
    r.a.setColor('guppi', '#FFD166');
    expect(r.a.get('guppi')?.color).toBe('#ffd166');
    r.a.setColor('guppi', 'not-a-hex');
    expect(r.a.get('guppi')?.color).toBeUndefined();
    r.a.setColor('guppi', '#2ec4b6');
    r.a.setColor('guppi', undefined);
    expect('color' in r.a.get('guppi')!).toBe(false);
  });
});
