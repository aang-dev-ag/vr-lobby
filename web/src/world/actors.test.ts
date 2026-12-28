import { describe, expect, it } from 'vitest';
import { ACTOR_LOOK_MS, ACTOR_MOVE_WAIT_MS, Actors, angleBetween, lookRotation, slerp } from './actors.ts';
import { WORLD_MAX_ACTORS, WorldError, type WorldActorMessage } from './types.ts';

/** Two sides, each of which gets what the other sends at once. */
function pair() {
  const sent: WorldActorMessage[] = [];
  const b: Actors = new Actors({ send: () => undefined });
  const a = new Actors({
    send: (m) => {
      sent.push(m);
      b.handleMessage(JSON.parse(JSON.stringify(m)));
    },
  });
  return { a, b, sent };
}

/** Runs both sides for `seconds`, 60 frames in each. */
function run(sides: Actors[], seconds: number, fromMs = 0): number {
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

describe('Actors', () => {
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
