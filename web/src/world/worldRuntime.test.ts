import { describe, expect, it, vi } from 'vitest';
import type { Vec3Tuple } from '../protocol/packets.ts';
import { createFakeStore, decodeFake, encodeFake, type FakeStore } from './fakeStore.testhelper.ts';
import { makeBodyPose } from './physics/noneBackend.ts';
import { createPhysicsBackend } from './physics/registry.ts';
import type { BodyStatePacket, EntitySpec, PhysicsBackend, PhysicsConfig, WorldBody } from './types.ts';
import { PoseBuffer } from './playback.ts';
import { createWorldRuntime, type WorldRuntime, type WorldRuntimeStatus } from './worldRuntime.ts';

const FRAME_MS = 1000 / 72;
const EARTH: PhysicsConfig = { engine: 'simple', gravity: [0, -9.81, 0] };
const BALL = { shape: { kind: 'sphere', size: [0.1] }, body: { type: 'dynamic' } } satisfies EntitySpec;

interface Side {
  store: FakeStore;
  runtime: WorldRuntime;
  sent: BodyStatePacket[];
  statuses: WorldRuntimeStatus[];
  /** The engine in use, to look at what the runtime told it. */
  backend: () => PhysicsBackend;
  bodies: Map<string, WorldBody>;
}

let now = 1000;

function makeSide(peer: number, physics = EARTH, wire?: { send: (m: unknown) => void; engines?: string[]; peerEngines?: string[] }): Side {
  const store = createFakeStore(peer, physics, wire?.send);
  const sent: BodyStatePacket[] = [];
  const statuses: WorldRuntimeStatus[] = [];
  const bodies = new Map<string, WorldBody>();
  let last: PhysicsBackend | null = null;
  const runtime = createWorldRuntime({
    store,
    localPeerId: peer,
    encodeStates: encodeFake,
    sendState: (bytes) => sent.push(decodeFake(bytes)),
    status: (s) => statuses.push(s),
    peerEngines: () => wire?.peerEngines ?? null,
    createBackend: async (config) => {
      if (wire?.engines && !wire.engines.includes(config.engine)) throw new Error(`unknown physics engine "${config.engine}"`);
      const backend = await createPhysicsBackend(config);
      const add = backend.addBody.bind(backend);
      backend.addBody = (id, body, ...rest) => {
        bodies.set(id, body);
        add(id, body, ...rest);
      };
      last = backend;
      return backend;
    },
  });
  return { store, runtime, sent, statuses, bodies, backend: () => last! };
}

/** Lets engines that are ready finish loading. */
async function settled(...sides: Side[]): Promise<void> {
  await vi.waitFor(() => {
    now += FRAME_MS;
    for (const s of sides) s.runtime.step(FRAME_MS / 1000, now);
    for (const s of sides) if (s.statuses.at(-1)?.state === 'loading') throw new Error('loading');
  });
}

function run(seconds: number, sides: Side[], each?: () => void): void {
  for (let t = 0; t < seconds; t += FRAME_MS / 1000) {
    now += FRAME_MS;
    for (const s of sides) s.runtime.step(FRAME_MS / 1000, now);
    each?.();
  }
}

/** Two sides whose messages and state packets reach each other at once. */
function makePair(engines: readonly (string[] | undefined)[] = []): [Side, Side] {
  const sides: Side[] = [];
  const inbox: Array<() => void> = [];
  let delivering = false;
  const wire = (from: number) => ({
    ...(engines[from] !== undefined ? { engines: engines[from] } : {}),
    peerEngines: engines[1 - from] ?? ['none', 'simple', 'rapier'],
    send: (m: unknown) => {
      inbox.push(() => sides[1 - from].store.handleMessage(m));
      if (delivering) return;
      delivering = true;
      for (let next = inbox.shift(); next; next = inbox.shift()) next();
      delivering = false;
    },
  });
  sides.push(makeSide(0, EARTH, wire(0)), makeSide(1, EARTH, wire(1)));
  return sides as [Side, Side];
}

function exchange(a: Side, b: Side): void {
  for (const p of a.sent.splice(0)) b.runtime.applyRemoteStates(p, now);
  for (const p of b.sent.splice(0)) a.runtime.applyRemoteStates(p, now);
}

const height = (s: Side, id: string): number => s.store.get(id)!.pos[1];

describe('PoseBuffer', () => {
  const state = (x: number, linvel: Vec3Tuple = [0, 0, 0], sleeping = false) => ({
    pos: [x, 0, 0] as Vec3Tuple,
    rot: [0, 0, 0, 1] as [number, number, number, number],
    linvel,
    sleeping,
  });
  const out = makeBodyPose();

  it('interpolates between poses', () => {
    const b = new PoseBuffer();
    b.push(1000, state(0));
    b.push(1040, state(0.4));
    expect(b.sample(1010, out)).toBe(false);
    expect(out.pos[0]).toBeCloseTo(0.1);
  });

  it('extrapolates briefly, then stops', () => {
    const b = new PoseBuffer();
    b.push(1000, state(0, [2, 0, 0]));
    expect(b.sample(1050, out)).toBe(false);
    expect(out.pos[0]).toBeCloseTo(0.1);
    expect(b.sample(5000, out)).toBe(true);
    expect(out.pos[0]).toBeCloseTo(0.2);
    expect(out.linvel[0]).toBe(0);
  });

  it('does not extrapolate a body that came to rest', () => {
    const b = new PoseBuffer();
    b.push(1000, state(1, [2, 0, 0], true));
    expect(b.sample(1050, out)).toBe(true);
    expect(out.pos[0]).toBe(1);
  });

  it('jumps on a teleport but not on fast motion', () => {
    const b = new PoseBuffer();
    b.push(1000, state(0));
    b.push(1040, state(5));
    b.sample(1010, out);
    expect(out.pos[0]).toBe(5);
    const fast = new PoseBuffer();
    fast.push(1000, state(0, [30, 0, 0]));
    fast.push(1040, state(1.2, [30, 0, 0]));
    fast.sample(1020, out);
    expect(out.pos[0]).toBeCloseTo(0.6);
  });

  it('starts from the resting place after a pause, and copes with packets arriving together', () => {
    const b = new PoseBuffer();
    b.push(1000, state(0, [0, 0, 0], true));
    b.push(9000, state(0.3));
    b.sample(8900, out);
    expect(out.pos[0]).toBe(0);
    b.push(9000, state(0.4));
    b.sample(9500, out);
    expect(out.pos[0]).toBeCloseTo(0.4);
  });
});

describe('world runtime, one side', () => {
  it('simulates what it owns and writes poses to the store', async () => {
    const s = makeSide(0);
    s.store.spawn({ ...BALL, id: 'ball', pos: [0, 2, 0] });
    await settled(s);
    expect(s.runtime.engine).toBe('simple');
    run(4, [s]);
    expect(height(s, 'ball')).toBeCloseTo(0.1, 2);
  });

  it('hot-swaps the engine under a flying ball', async () => {
    const s = makeSide(0, { engine: 'simple', gravity: [0, 0, 0] });
    const ball = s.store.spawn({ ...BALL, id: 'ball', pos: [0, 2, 0], body: { type: 'dynamic', linear_damping: 0 } });
    await settled(s);
    s.store.update('ball', { linvel: [1, 0, 0] });
    run(0.5, [s]);
    expect(ball.pos[0]).toBeCloseTo(0.5, 1);

    s.store.setPhysics({ engine: 'none', gravity: [0, 0, 0] });
    await settled(s);
    expect(s.runtime.engine).toBe('none');
    const stopped = ball.pos[0];
    run(1, [s]);
    expect(ball.pos).toEqual([stopped, 2, 0]);

    s.store.setPhysics({ engine: 'simple', gravity: [0, -1, 0] });
    await settled(s);
    const from = ball.pos[0];
    run(1, [s]);
    expect(ball.pos[0] - from).toBeCloseTo(1, 1);
    expect(ball.pos[1]).toBeCloseTo(1.5, 1);

    s.store.setPhysics({ engine: 'rapier', gravity: [0, 0, 0] });
    // It must not stand still while the new engine loads.
    const before = ball.pos[0];
    run(0.1, [s]);
    expect(ball.pos[0]).toBeGreaterThan(before + 0.08);
    await settled(s);
    expect(s.runtime.engine).toBe('rapier');
    const x = ball.pos[0];
    const y = ball.pos[1];
    run(0.5, [s]);
    expect(ball.pos[0] - x).toBeCloseTo(0.5, 1);
    expect(y - ball.pos[1]).toBeGreaterThan(0.4); // Still falling at about 1 m/s, no longer faster.
    expect(s.statuses.at(-1)).toMatchObject({ state: 'ready', engine: 'rapier' });
    s.runtime.dispose();
  });

  it('keeps only the last of several quick swaps', async () => {
    const s = makeSide(0);
    await settled(s);
    s.store.setPhysics({ engine: 'rapier', gravity: [0, 0, 0] });
    s.store.setPhysics({ engine: 'none', gravity: [0, 0, 0] });
    s.store.setPhysics({ engine: 'simple', gravity: [0, 0, 0] });
    await settled(s);
    await new Promise((resolve) => setTimeout(resolve, 20));
    run(0.1, [s]);
    expect(s.runtime.engine).toBe('simple');
  });

  it('does not report resting contacts and overlaps again after a swap', async () => {
    const s = makeSide(0);
    s.store.spawn({ id: 'zone', pos: [0, 0.5, 0], shape: { kind: 'box', size: [1, 1, 1] }, body: { type: 'fixed', sensor: true } });
    s.store.spawn({ id: 'base', pos: [0, 0.1, 0], shape: { kind: 'box', size: [0.4, 0.2, 0.4] }, body: { type: 'fixed' } });
    await settled(s);
    run(0.5, [s]);
    s.store.spawn({ ...BALL, id: 'ball', pos: [0, 0.5, 0] });
    run(2, [s]);
    const names = (): string[] => s.store.emitted.map((e) => e.event.name);
    expect(names().filter((n) => n === 'enter')).toHaveLength(1);
    expect(names()).toContain('contact');
    expect(s.store.emitted.find((e) => e.event.name === 'enter')).toEqual({
      event: { name: 'enter', id: 'zone', other: 'ball' },
      forward: true,
    });
    s.store.emitted.length = 0;
    s.store.setPhysics({ ...EARTH, engine: 'rapier' });
    await settled(s);
    run(1, [s]);
    expect(names()).toEqual([]);
    s.store.remove('ball');
    expect(names()).toEqual(['leave']);
    s.runtime.dispose();
  });

  it('only shows what it receives when the engine is unknown, and says so', async () => {
    const s = makeSide(0, EARTH, { send: () => {}, engines: ['simple'] });
    const ball = s.store.spawn({ ...BALL, id: 'ball', pos: [0, 2, 0] });
    await settled(s);
    s.store.setPhysics({ engine: 'script:moon', gravity: [0, -1, 0] });
    await settled(s);
    expect(s.statuses.at(-1)).toMatchObject({ state: 'unavailable', engine: 'script:moon' });
    expect(s.bodies.get('ball')?.type).toBe('dynamic');
    run(0.2, [s]);
    s.sent.length = 0;
    const y = ball.pos[1];
    run(1, [s]);
    expect(ball.pos[1]).toBe(y);
    expect(s.sent).toEqual([]);
    s.runtime.applyRemoteStates(
      { peer_id: 1, seq: 5, bodies: [{ nid: ball.nid, pos: [1, 1, 1], rot: [0, 0, 0, 1], linvel: [0, 0, 0], sleeping: true }] },
      now,
    );
    run(0.3, [s]);
    expect(ball.pos).toEqual([1, 1, 1]);
    s.store.setPhysics(EARTH);
    await settled(s);
    run(2, [s]);
    expect(ball.pos[1]).toBeCloseTo(0.1, 1);
  });

  it('applies teleports and launches', async () => {
    const s = makeSide(0);
    const ball = s.store.spawn({ ...BALL, id: 'ball', pos: [0, 0.1, 0] });
    await settled(s);
    run(1.5, [s]);
    s.store.update('ball', { pos: [2, 1, 0], linvel: [0, 5, 0] });
    run(0.3, [s]);
    expect(ball.pos[0]).toBeCloseTo(2);
    expect(ball.pos[1]).toBeGreaterThan(1.8);
  });

  it('brings a body that left the world back to the middle, at rest', async () => {
    const s = makeSide(0);
    const ball = s.store.spawn({ ...BALL, id: 'ball', pos: [29.5, 1, 0] });
    await settled(s);
    s.store.update('ball', { linvel: [20, 0, 0] });
    run(3, [s]);
    expect(Math.hypot(ball.pos[0], ball.pos[2])).toBeLessThan(1);
    expect(ball.pos[1]).toBeCloseTo(0.1, 1);
  });

  it('sends moving bodies at most 30 times a second, then a few times that they rest', async () => {
    const s = makeSide(0);
    s.store.spawn({ ...BALL, id: 'ball', pos: [0, 5, 0] });
    s.store.spawn({ id: 'wall', shape: { kind: 'box', size: [1, 1, 1] }, body: { type: 'fixed' }, pos: [4, 0.5, 0] });
    await settled(s);
    s.sent.length = 0;
    run(0.9, [s]);
    expect(s.sent.length).toBeGreaterThan(22);
    expect(s.sent.length).toBeLessThanOrEqual(28);
    expect(s.sent.every((p) => p.bodies.length === 1 && !p.bodies[0].sleeping)).toBe(true);
    run(5, [s]);
    expect(s.sent.slice(-3).map((p) => p.bodies[0].sleeping)).toEqual([true, true, true]);
    expect(s.sent.at(-4)!.bodies[0].sleeping).toBe(false);
    const total = s.sent.length;
    run(1, [s]);
    expect(s.sent.length).toBe(total);
  });

  it('sends a crowd in turns, and what is held every time', async () => {
    const s = makeSide(0);
    for (let i = 0; i < 2500; i++) s.store.spawn({ ...BALL, id: `b${i}`, pos: [(i % 50) - 25, 15, Math.floor(i / 50) - 25] });
    await settled(s);
    const held = s.store.get('b2499')!;
    s.runtime.grab(held.id);
    s.sent.length = 0;
    run(0.13, [s]);
    const rounds = s.sent.map((p) => p.bodies.map((b) => b.nid));
    expect(rounds.length).toBeGreaterThanOrEqual(3);
    for (const round of rounds) {
      expect(round.length).toBe(1001);
      expect(round).toContain(held.nid);
    }
    expect(new Set(rounds.slice(0, 3).flat()).size).toBe(2500);
  });

  it('carries velocities over to another runtime', async () => {
    const s = makeSide(0);
    s.store.spawn({ ...BALL, id: 'ball', pos: [0, 2, 0] });
    await settled(s);
    s.store.update('ball', { linvel: [1, 3, 0] });
    run(0.1, [s]);
    const saved = s.runtime.snapshot();
    expect(saved.velocities).toHaveLength(1);
    s.runtime.dispose();
    const next = createWorldRuntime({ store: s.store, localPeerId: 0, encodeStates: encodeFake, sendState: () => {} });
    next.restore(saved);
    const x = s.store.get('ball')!.pos[0];
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (let i = 0; i < 36; i++) next.step(FRAME_MS / 1000, (now += FRAME_MS));
    expect(s.store.get('ball')!.pos[0] - x).toBeCloseTo(0.5, 1);
    next.dispose();
  });
});

describe('world runtime, two sides', () => {
  it("simulates the friend's dynamic body too, corrected by its packets, and never sends it", async () => {
    const [a, b] = makePair();
    a.store.spawn({ ...BALL, id: 'ball', pos: [0, 3, 0] });
    await settled(a, b);
    expect(a.bodies.get('ball')?.type).toBe('dynamic');
    expect(b.bodies.get('ball')?.type).toBe('dynamic');
    let sentByB = 0;
    let worst = 0;
    run(0.6, [a, b], () => {
      sentByB += b.sent.length;
      exchange(a, b);
      worst = Math.max(worst, Math.abs(height(b, 'ball') - height(a, 'ball')));
    });
    expect(sentByB).toBe(0);
    // No playback delay: at up to 6 m/s that would be 0.6 m. This is the time between two packets.
    expect(worst).toBeLessThan(0.2);
    run(4, [a, b], () => {
      sentByB += b.sent.length;
      exchange(a, b);
    });
    expect(sentByB).toBe(0);
    expect(b.store.get('ball')!.pos).toEqual(a.sent.length ? [] : a.store.get('ball')!.pos);
  });

  it("plays back the friend's bodies on a side without the engine, and with the engine none", async () => {
    const [a, b] = makePair([undefined, ['simple']]);
    await settled(a, b);
    a.store.setPhysics({ ...EARTH, engine: 'rapier' });
    await settled(a, b);
    expect(b.statuses.at(-1)?.state).toBe('unavailable');
    a.store.spawn({ ...BALL, id: 'ball', pos: [0, 2, 0] });
    run(0.4, [a, b]);
    expect(height(a, 'ball')).toBeLessThan(1.5);
    expect(height(b, 'ball')).toBe(2);
    run(0.4, [a, b], () => exchange(a, b));
    expect(height(b, 'ball')).toBeLessThan(1.5);
    a.runtime.dispose();
    b.runtime.dispose();

    const [c, d] = makePair();
    c.store.spawn({ ...BALL, id: 'ball', pos: [0, 2, 0] });
    c.store.setPhysics({ engine: 'none', gravity: [0, -9.81, 0] });
    await settled(c, d);
    expect(d.runtime.engine).toBe('none');
    expect(d.bodies.get('ball')?.type).toBe('kinematic');
    c.runtime.grab('ball');
    c.store.emit({ name: 'grab', id: 'ball', peer_id: 0 }, true);
    run(0.4, [c, d], () => {
      c.runtime.moveHeld('ball', [0.5, 1.5, 0], [0, 0, 0, 1]);
      exchange(c, d);
    });
    expect(d.store.get('ball')!.pos[0]).toBeCloseTo(0.5);
  });

  it('ignores stale packets and packets about its own bodies', async () => {
    const [a, b] = makePair();
    const ball = a.store.spawn({ ...BALL, id: 'ball', pos: [0, 1, 0], body: { type: 'dynamic', gravity_scale: 0 } });
    await settled(a, b);
    const packet = (seq: number, x: number, peer: number): BodyStatePacket => ({
      peer_id: peer,
      seq,
      bodies: [{ nid: ball.nid, pos: [x, 1, 0], rot: [0, 0, 0, 1], linvel: [0, 0, 0], sleeping: true }],
    });
    b.runtime.applyRemoteStates(packet(10, 1, 0), now);
    b.runtime.applyRemoteStates(packet(9, 2, 0), now);
    a.runtime.applyRemoteStates(packet(11, 3, 1), now);
    run(1, [a, b]);
    expect(b.store.get('ball')!.pos[0]).toBe(1);
    expect(ball.pos[0]).toBe(0);
  });

  it('a moving ball takes over the resting one it hits and passes on its momentum', async () => {
    const [a, b] = makePair();
    a.store.spawn({ ...BALL, id: 'mine', pos: [-1, 0.1, 0] });
    b.store.spawn({ ...BALL, id: 'theirs', pos: [0, 0.1, 0] });
    await settled(a, b);
    run(2, [a, b], () => exchange(a, b));
    expect(a.store.get('theirs')!.owner).toBe(1);
    a.store.emitted.length = b.store.emitted.length = 0;
    a.store.update('mine', { linvel: [3, 0, 0] });
    run(1, [a, b], () => exchange(a, b));
    expect(a.store.get('theirs')!.owner).toBe(0);
    expect(b.store.get('theirs')!.owner).toBe(0);
    expect(a.store.get('theirs')!.pos[0]).toBeGreaterThan(0.4);
    expect(a.store.get('mine')!.pos[0]).toBeLessThan(a.store.get('theirs')!.pos[0] - 0.19);
    expect(b.store.get('theirs')!.pos[0]).toBeGreaterThan(0.3);
    const contacts = [...a.store.emitted, ...b.store.emitted].filter((e) => e.event.name === 'contact');
    expect(contacts).toHaveLength(1);
    expect(contacts[0].forward).toBe(true);
  });

  it('exactly one side reports a sensor pair shared by both', async () => {
    const [a, b] = makePair();
    a.store.spawn({ id: 'goal', pos: [0, 1, 0], shape: { kind: 'box', size: [0.5, 0.5, 0.5] }, body: { type: 'fixed', sensor: true } });
    b.store.spawn({ ...BALL, id: 'ball', pos: [0, 2, 0] });
    await settled(a, b);
    run(2, [a, b], () => exchange(a, b));
    expect(a.store.emitted).toEqual([]);
    expect(b.store.emitted.map((e) => [e.event.name, e.event.id, e.event.other])).toEqual([
      ['enter', 'goal', 'ball'],
      ['leave', 'goal', 'ball'],
    ]);
  });

  it('grab claims, follows the hand and throws; the friend can take it away', async () => {
    const [a, b] = makePair();
    a.store.spawn({ ...BALL, id: 'ball', pos: [0, 0.1, 0] });
    await settled(a, b);
    expect(b.runtime.grab('ball')).toBe(true);
    b.store.emit({ name: 'grab', id: 'ball', peer_id: 1 }, true);
    expect(a.store.get('ball')!.owner).toBe(1);
    expect(b.bodies.get('ball')?.type).toBe('kinematic');
    let x = 0;
    run(0.5, [a, b], () => {
      b.runtime.moveHeld('ball', [(x += 0.02), 1.5, 0], [0, 0, 0, 1]);
      exchange(a, b);
    });
    expect(b.store.get('ball')!.pos[1]).toBe(1.5);
    expect(a.store.get('ball')!.pos[1]).toBeCloseTo(1.5);

    expect(a.runtime.grab('ball')).toBe(true);
    a.store.emit({ name: 'grab', id: 'ball', peer_id: 0 }, true);
    expect(b.runtime.isHeld('ball')).toBe(false);
    a.runtime.release('ball', [0, 0, 3], [0, 0, 0]);
    a.store.emit({ name: 'release', id: 'ball', peer_id: 0, data: { vx: 0, vy: 0, vz: 3 } }, true);
    run(0.3, [a, b], () => exchange(a, b));
    expect(a.store.get('ball')!.pos[2]).toBeGreaterThan(0.6);
    expect(b.store.get('ball')!.pos[2]).toBeGreaterThan(0.3);
  });

  it('a held thing without a body is streamed too, and stays where it is put', async () => {
    const [a, b] = makePair();
    a.store.spawn({ id: 'pawn', pos: [0, 1, 0], shape: { kind: 'cone', size: [0.03, 0.08] }, grabbable: true });
    await settled(a, b);
    a.runtime.grab('pawn');
    run(0.3, [a, b], () => {
      a.runtime.moveHeld('pawn', [0.4, 1.2, 0], [0, 0, 0, 1]);
      exchange(a, b);
    });
    a.runtime.release('pawn', [3, 0, 0], [0, 0, 0]);
    run(0.5, [a, b], () => exchange(a, b));
    expect(a.store.get('pawn')!.pos).toEqual([0.4, 1.2, 0]);
    expect(b.store.get('pawn')!.pos).toEqual([0.4, 1.2, 0]);
  });

  it('simulates everything when the friend cannot run the engine, also what they throw', async () => {
    const [a, b] = makePair([undefined, ['simple']]);
    b.store.spawn({ ...BALL, id: 'ball', pos: [0, 2, 0] });
    await settled(a, b);
    expect(a.store.get('ball')!.owner).toBe(1);
    a.store.setPhysics({ ...EARTH, engine: 'rapier' });
    await settled(a, b);
    expect(b.statuses.at(-1)?.state).toBe('unavailable');
    run(3, [a, b], () => exchange(a, b));
    expect(a.store.get('ball')!.owner).toBe(0);
    expect(height(b, 'ball')).toBeCloseTo(0.1, 1);

    expect(b.runtime.grab('ball')).toBe(true);
    b.store.emit({ name: 'grab', id: 'ball', peer_id: 1 }, true);
    run(0.4, [a, b], () => {
      b.runtime.moveHeld('ball', [0, 1.5, 0], [0, 0, 0, 1]);
      exchange(a, b);
    });
    expect(a.store.get('ball')!.owner).toBe(1);
    b.runtime.release('ball', [2, 0, 0], [0, 0, 0]);
    b.store.emit({ name: 'release', id: 'ball', peer_id: 1, data: { vx: 2, vy: 0, vz: 0 } }, true);
    run(0.4, [a, b], () => exchange(a, b));
    expect(a.store.get('ball')!.owner).toBe(0);
    expect(b.store.get('ball')!.pos[0]).toBeGreaterThan(0.4);
    a.runtime.dispose();
    b.runtime.dispose();
  });

  it("moving the friend's body from here takes it over", async () => {
    const [a, b] = makePair();
    b.store.spawn({ ...BALL, id: 'ball', pos: [0, 0.1, 0] });
    await settled(a, b);
    run(1, [a, b], () => exchange(a, b));
    a.store.update('ball', { pos: [1, 1, 0], linvel: [0, 3, 0] });
    run(0.2, [a, b], () => exchange(a, b));
    expect(a.store.get('ball')!.owner).toBe(0);
    expect(height(a, 'ball')).toBeGreaterThan(1.3);
    run(0.2, [a, b], () => exchange(a, b));
    expect(b.store.get('ball')!.pos[0]).toBeCloseTo(1, 2);
  });
});

describe('prediction', () => {
  const LEVEL: [number, number, number, number] = [0, 0, 0, 1];
  let seq = 100;
  /** One body state as the owner (peer 0) would send it. */
  const packet = (nid: number, pos: Vec3Tuple, linvel: Vec3Tuple = [0, 0, 0], sleeping = false): BodyStatePacket => ({
    peer_id: 0,
    seq: seq++,
    bodies: [{ nid, pos, rot: LEVEL, linvel, sleeping }],
  });
  const FLOATING: WorldBody = { type: 'dynamic', gravity_scale: 0, linear_damping: 0 };
  const velocity = (s: Side, id: string) => {
    const pose = makeBodyPose();
    s.backend().readBody(id, pose);
    return pose;
  };

  it('lets a body of the friend fall here without any packet', async () => {
    const [a, b] = makePair();
    a.store.spawn({ ...BALL, id: 'ball', pos: [0, 3, 0] });
    await settled(a, b);
    run(3, [a, b]);
    expect(height(a, 'ball')).toBeCloseTo(0.1, 2);
    expect(height(b, 'ball')).toBeCloseTo(0.1, 2);
    expect(b.sent).toEqual([]);
    expect(b.store.get('ball')!.owner).toBe(0);
  });

  it('moves part of the way to a packet nearby, jumps to one far off, and takes its speed', async () => {
    const [a, b] = makePair();
    const ball = a.store.spawn({ id: 'ball', pos: [0, 1, 0], shape: BALL.shape, body: FLOATING });
    await settled(a, b);
    // Where the engine has it. What is shown gets there without a jump.
    const at = (): number => velocity(b, 'ball').pos[0];
    const shownAt = (): number => b.store.get('ball')!.pos[0];
    b.runtime.applyRemoteStates(packet(ball.nid, [0.4, 1, 0], [1, 0, 0]), now);
    run(FRAME_MS / 1000, [b]);
    expect(shownAt()).toBeLessThan(0.03);
    expect(at()).toBeGreaterThan(0.09);
    expect(at()).toBeLessThan(0.13);
    const from = at();
    run(0.5, [b]);
    expect(at() - from).toBeCloseTo(0.5, 1);
    expect(shownAt()).toBeCloseTo(at(), 1);
    b.runtime.applyRemoteStates(packet(ball.nid, [3, 1, 0]), now);
    run(FRAME_MS / 1000, [b]);
    expect(shownAt()).toBeCloseTo(3, 2);
    expect(at()).toBeCloseTo(3, 2);
    // A packet older than the last one changes nothing.
    b.runtime.applyRemoteStates({ ...packet(ball.nid, [-3, 1, 0]), seq: 50 }, now);
    run(FRAME_MS / 1000, [b]);
    expect(at()).toBeCloseTo(3, 2);
  });

  it('keeps the spin when a packet corrects a body', async () => {
    const [a, b] = makePair();
    const ball = a.store.spawn({ id: 'ball', pos: [0, 1, 0], shape: BALL.shape, body: { ...FLOATING, angular_damping: 0 } });
    await settled(a, b);
    b.backend().setVelocity('ball', [0, 0, 0], [0, 4, 0]);
    b.runtime.applyRemoteStates(packet(ball.nid, [0.1, 1, 0], [1, 0, 0]), now);
    run(0.1, [b]);
    expect(velocity(b, 'ball').angvel[1]).toBeCloseTo(4, 1);
    expect(velocity(b, 'ball').linvel[0]).toBeCloseTo(1, 1);
  });

  it('holds a body where its owner says it rests, and puts it back when something pushes it', async () => {
    const [a, b] = makePair();
    const ball = a.store.spawn({ ...BALL, id: 'ball', pos: [0, 1, 0] });
    await settled(a, b);
    // In the air: its support is on the owner's side only.
    b.runtime.applyRemoteStates(packet(ball.nid, [0, 1, 0], [0, 0, 0], true), now);
    run(0.5, [b]);
    expect(b.store.get('ball')!.pos).toEqual([0, 1, 0]);
    expect(velocity(b, 'ball').sleeping).toBe(true);

    const other = a.store.spawn({ ...BALL, id: 'other', pos: [0.02, 1.6, 0] });
    let worst = 0;
    run(1.5, [b], () => {
      const { pos } = velocity(b, 'ball');
      worst = Math.max(worst, Math.hypot(pos[0], pos[1] - 1, pos[2]));
    });
    expect(height(b, 'other')).toBeLessThan(0.5); // It fell onto the ball and off it.
    expect(b.store.get('ball')!.pos).toEqual([0, 1, 0]);
    expect(worst).toBeLessThan(0.05);
    expect(b.store.get('ball')!.owner).toBe(0);
    expect(other.owner).toBe(0);
    expect(b.store.emitted).toEqual([]);

    // Its owner says it moves again.
    b.runtime.applyRemoteStates(packet(ball.nid, [0, 1, 0]), now);
    run(1, [b]);
    expect(height(b, 'ball')).toBeLessThan(0.5);
  });

  it('does the same with rapier', async () => {
    const [a, b] = makePair();
    const ball = a.store.spawn({ ...BALL, id: 'ball', pos: [0, 3, 0] });
    a.store.setPhysics({ ...EARTH, engine: 'rapier' });
    await settled(a, b);
    expect(b.runtime.engine).toBe('rapier');
    expect(b.bodies.get('ball')?.type).toBe('dynamic');
    run(0.3, [b]);
    expect(height(b, 'ball')).toBeLessThan(2.8);
    b.runtime.applyRemoteStates(packet(ball.nid, [0, 2, 0], [0, 0, 0], true), now);
    run(1, [b]);
    expect(b.store.get('ball')!.pos).toEqual([0, 2, 0]);
    expect(velocity(b, 'ball').pos[1]).toBeCloseTo(2, 2);
    b.runtime.applyRemoteStates(packet(ball.nid, [0.2, 2, 0], [1, -1, 0]), now);
    run(FRAME_MS / 1000, [b]);
    expect(velocity(b, 'ball').pos[0]).toBeCloseTo(0.064, 2);
    expect(velocity(b, 'ball').linvel[0]).toBeCloseTo(1, 1);
    a.runtime.dispose();
    b.runtime.dispose();
  });

  it('keeps a fast body level with its owner when packets arrive at once', async () => {
    const [a, b] = makePair();
    a.store.spawn({ id: 'ball', pos: [0, 1, 0], shape: BALL.shape, body: FLOATING });
    await settled(a, b);
    // What was sent while the engines loaded would come in one burst.
    a.sent.length = 0;
    a.store.update('ball', { linvel: [3, 0, 0] });
    const d: number[] = [];
    run(1, [a, b], () => {
      exchange(a, b);
      d.push(Math.abs(a.store.get('ball')!.pos[0] - b.store.get('ball')!.pos[0]));
    });
    expect(a.store.get('ball')!.pos[0]).toBeGreaterThan(2.5);
    // A correction must not cost the body a part of a step: at 3 m/s that showed as 7 cm. It follows by half a
    // frame, as packets are for the moment they were due and not for the frame they went out with.
    const late = d.slice(-36);
    expect(Math.max(...late)).toBeLessThan(0.025);
    expect(Math.max(...late) - Math.min(...late)).toBeLessThan(0.01);
  });

  it('a thrown ball takes over the moving one it hits, which goes on as the engine left it', async () => {
    const [a, b] = makePair();
    a.store.spawn({ ...BALL, id: 'theirs', pos: [0, 0.1, 0] });
    b.store.spawn({ ...BALL, id: 'mine', pos: [-1, 0.1, 0] });
    await settled(a, b);
    run(2, [a, b], () => exchange(a, b));
    a.store.emitted.length = b.store.emitted.length = 0;
    a.store.update('theirs', { linvel: [0.5, 0, 0] });
    b.store.update('mine', { linvel: [3, 0, 0] });
    let added = 0;
    const backend = b.backend();
    const add = backend.addBody.bind(backend);
    backend.addBody = (id, ...rest) => {
      if (id === 'theirs') added++;
      add(id, ...rest);
    };
    let after: ReturnType<typeof velocity> | null = null;
    let next: ReturnType<typeof velocity> | null = null;
    run(0.6, [a, b], () => {
      if (after && !next) next = velocity(b, 'theirs');
      if (!after && b.store.get('theirs')!.owner === 1) after = velocity(b, 'theirs');
      exchange(a, b);
    });
    expect(a.store.get('theirs')!.owner).toBe(1);
    expect(added).toBe(0);
    // Faster than before the hit, and still so a frame later: nothing stopped it or its spin.
    expect(after!.linvel[0]).toBeGreaterThan(1);
    expect(next!.linvel[0]).toBeGreaterThan(1);
    expect(Math.abs(next!.angvel[2])).toBeGreaterThan(0.5);
    expect(b.sent.length + a.sent.length).toBe(0);
    expect(a.store.get('theirs')!.pos[0]).toBeCloseTo(b.store.get('theirs')!.pos[0], 1);
    const contacts = [...a.store.emitted, ...b.store.emitted].filter((e) => e.event.name === 'contact');
    expect(contacts).toHaveLength(1);
    expect(b.store.emitted.filter((e) => e.event.name === 'contact')).toHaveLength(1);
  });

  it('does not take a body back at once from the side that has just taken it', async () => {
    const [a, b] = makePair();
    a.store.spawn({ ...BALL, id: 'target', pos: [0, 0.1, 0] });
    a.store.spawn({ ...BALL, id: 'shot', pos: [-0.3, 0.1, 0] });
    await settled(a, b);
    run(2, [a, b], () => exchange(a, b));
    b.store.claim('target');
    expect(a.store.get('target')!.owner).toBe(1);
    a.store.update('shot', { linvel: [3, 0, 0] });
    run(0.2, [a, b], () => exchange(a, b));
    // Hit, on both sides, and still theirs. Its owner's packets decide how far it goes.
    expect(a.store.get('target')!.pos[0]).toBeGreaterThan(0.01);
    expect(b.store.get('target')!.pos[0]).toBeCloseTo(a.store.get('target')!.pos[0], 1);
    expect(a.store.get('target')!.owner).toBe(1);

    // Later it may be taken back.
    run(3, [a, b], () => exchange(a, b));
    const [tx] = a.store.get('target')!.pos;
    a.store.update('shot', { pos: [tx - 0.3, 0.1, 0], linvel: [3, 0, 0] });
    run(0.3, [a, b], () => exchange(a, b));
    expect(a.store.get('target')!.owner).toBe(0);
    expect(b.store.get('target')!.owner).toBe(0);
  });

  it("plays a body back while it is in the friend's hand, and simulates the throw", async () => {
    const [a, b] = makePair();
    a.store.spawn({ ...BALL, id: 'ball', pos: [0, 0.1, 0] });
    await settled(a, b);
    expect(b.bodies.get('ball')?.type).toBe('dynamic');
    a.runtime.grab('ball');
    a.store.emit({ name: 'grab', id: 'ball', peer_id: 0 }, true);
    expect(b.bodies.get('ball')?.type).toBe('kinematic');
    run(0.5, [a, b], () => {
      a.runtime.moveHeld('ball', [0, 1.5, 0], [0, 0, 0, 1]);
      exchange(a, b);
    });
    expect(b.store.get('ball')!.pos).toEqual([0, 1.5, 0]);

    a.runtime.release('ball', [2, 0, 0], [0, 0, 0]);
    a.store.emit({ name: 'release', id: 'ball', peer_id: 0, data: { vx: 2, vy: 0, vz: 0 } }, true);
    expect(b.bodies.get('ball')?.type).toBe('dynamic');
    // No packet arrives: the throw goes on here by itself.
    run(0.3, [a, b]);
    expect(b.store.get('ball')!.pos[0]).toBeCloseTo(0.6, 1);
    expect(height(b, 'ball')).toBeLessThan(1.3);
    expect(b.store.get('ball')!.owner).toBe(0);
  });

  it('leaves a sensor pair to the side that reports it, also without packets', async () => {
    const [a, b] = makePair();
    a.store.spawn({ id: 'goal', pos: [0, 1, 0], shape: { kind: 'box', size: [0.5, 0.5, 0.5] }, body: { type: 'fixed', sensor: true } });
    b.store.spawn({ ...BALL, id: 'ball', pos: [0, 2, 0] });
    await settled(a, b);
    run(2, [a, b]);
    expect(height(a, 'ball')).toBeCloseTo(0.1, 2);
    expect(a.store.emitted).toEqual([]);
    expect(b.store.emitted.map((e) => e.event.name)).toEqual(['enter', 'leave']);
    // It can be removed while inside: the overlap is known here too, and still theirs to report.
    b.store.update('ball', { pos: [0, 1, 0], body: { type: 'dynamic', gravity_scale: 0 } });
    run(0.3, [a, b], () => exchange(a, b));
    a.store.emitted.length = b.store.emitted.length = 0;
    a.store.remove('ball');
    expect(a.store.emitted).toEqual([]);
    expect(b.store.emitted.map((e) => e.event.name)).toEqual(['leave']);
  });
});

describe('drive', () => {
  const PADDLE: EntitySpec = { id: 'paddle', pos: [0, 1, 0], shape: { kind: 'box', size: [0.2, 0.2, 0.2] }, body: { type: 'kinematic' } };
  const LEVEL: [number, number, number, number] = [0, 0, 0, 1];

  /** Calls `drive` at 30 Hz, as a script's tick does, while frames run at 72. */
  function driveFor(seconds: number, by: Side, sides: Side[], at: (t: number) => Vec3Tuple, id = 'paddle'): void {
    let t = 0;
    let due = 0;
    run(seconds, sides, () => {
      t += FRAME_MS / 1000;
      if (t >= due) {
        due += 1 / 30;
        by.runtime.drive(id, at(t), LEVEL);
      }
      if (sides.length === 2) exchange(sides[0], sides[1]);
    });
  }

  it('moves a kinematic body smoothly between two calls, then lets it rest', async () => {
    const s = makeSide(0, { engine: 'none', gravity: [0, 0, 0] });
    s.store.spawn(PADDLE);
    await settled(s);
    const xs: number[] = [];
    let t = 0;
    let due = 0;
    run(1, [s], () => {
      xs.push(s.store.get('paddle')!.pos[0]);
      t += FRAME_MS / 1000;
      if (t < due) return;
      due += 1 / 30;
      expect(s.runtime.drive('paddle', [t, 1, 0], LEVEL)).toBe(true);
    });
    const steps = xs.slice(10).map((x, i) => x - xs[i + 9]);
    // 1 m/s at 72 frames a second is 14 mm a frame; without gliding it would be 0, 0, 33 mm.
    expect(Math.max(...steps)).toBeLessThan(0.022);
    run(0.5, [s]);
    expect(s.store.get('paddle')!.pos[0]).toBeCloseTo(t, 1);
    expect(s.sent.at(-1)!.bodies[0]).toMatchObject({ sleeping: true, linvel: [0, 0, 0] });
    const packets = s.sent.length;
    run(0.5, [s]);
    expect(s.sent.length).toBe(packets);
  });

  it('shows a steady motion at one speed, though two and three frames lie between the calls in turn', async () => {
    const s = makeSide(0, { engine: 'none', gravity: [0, 0, 0] });
    s.store.spawn(PADDLE);
    await settled(s);
    const xs: number[] = [];
    let t = 0;
    let phase = 0;
    // As the rule sets tick: 30 times a second out of 72 frames, with the time since the last tick.
    run(1, [s], () => {
      xs.push(s.store.get('paddle')!.pos[0]);
      t += FRAME_MS / 1000;
      phase += FRAME_MS;
      if (phase < 1000 / 30) return;
      phase %= 1000 / 30;
      s.runtime.drive('paddle', [t, 1, 0], LEVEL);
    });
    const steps = xs.slice(10).map((x, i) => x - xs[i + 9]);
    // 13.9 mm in every frame; going to each pose over 1/30 s gave between 5.6 and 17.4 mm.
    expect(Math.min(...steps)).toBeGreaterThan(0.0135);
    expect(Math.max(...steps)).toBeLessThan(0.0143);
  });

  it('shows on the other side, also when that side made the body', async () => {
    const [a, b] = makePair();
    a.store.spawn(PADDLE);
    b.store.spawn({ ...PADDLE, id: 'theirs', pos: [0, 2, 0] });
    await settled(a, b);
    driveFor(1, a, [a, b], (t) => [t, 1, 0]);
    const seen = b.store.get('paddle')!.pos[0];
    expect(seen).toBeGreaterThan(0.75);
    expect(seen).toBeLessThan(a.store.get('paddle')!.pos[0]);
    run(0.5, [a, b], () => exchange(a, b));
    expect(b.store.get('paddle')!.pos).toEqual(a.store.get('paddle')!.pos);

    driveFor(0.5, a, [a, b], (t) => [t, 2, 0], 'theirs');
    run(0.5, [a, b], () => exchange(a, b));
    expect(a.store.get('theirs')!.owner).toBe(0);
    expect(b.store.get('theirs')!.pos[0]).toBeCloseTo(0.5, 1);
  });

  it('works for a thing without a body, and on a side without the engine', async () => {
    const [a, b] = makePair([['simple'], undefined]);
    a.store.spawn({ id: 'cloud', pos: [0, 1, 0], label: { text: 'hi' } });
    await settled(a, b);
    b.store.setPhysics({ ...EARTH, engine: 'rapier' });
    await settled(a, b);
    expect(a.statuses.at(-1)?.state).toBe('unavailable');
    driveFor(0.5, a, [a, b], (t) => [0, 1 + t, 0], 'cloud');
    expect(height(b, 'cloud')).toBeGreaterThan(1.3);
    a.runtime.dispose();
    b.runtime.dispose();
  });

  it('pushes a ball that it meets', async () => {
    const [a, b] = makePair();
    a.store.spawn({ ...PADDLE, pos: [-1, 0.1, 0] });
    b.store.spawn({ ...BALL, id: 'ball', pos: [0, 0.1, 0] });
    await settled(a, b);
    run(1, [a, b], () => exchange(a, b));
    driveFor(1.2, a, [a, b], (t) => [-1 + t, 0.1, 0]);
    expect(b.store.get('ball')!.pos[0]).toBeGreaterThan(0.15);
  });

  it('refuses what physics or a hand moves, and bad poses', async () => {
    const [a, b] = makePair();
    a.store.spawn({ ...BALL, id: 'ball' });
    a.store.spawn({ ...PADDLE, id: 'wall', body: { type: 'fixed' } });
    a.store.spawn({ ...PADDLE, grabbable: true });
    await settled(a, b);
    for (const id of ['ball', 'wall', 'nobody']) expect(a.runtime.drive(id, [1, 1, 1], LEVEL), id).toBe(false);
    expect(a.runtime.drive('paddle', [NaN, 0, 0], LEVEL)).toBe(false);
    expect(a.runtime.drive('paddle', [0, 0, 0], [0, 0, 0, 0])).toBe(false);

    expect(a.runtime.drive('paddle', [0.5, 1, 0], LEVEL)).toBe(true);
    a.runtime.grab('paddle');
    expect(a.runtime.drive('paddle', [1, 1, 1], LEVEL)).toBe(false);
    a.runtime.release('paddle', [0, 0, 0], [0, 0, 0]);
    b.runtime.grab('paddle');
    b.store.emit({ name: 'grab', id: 'paddle', peer_id: 1 }, true);
    expect(a.runtime.drive('paddle', [1, 1, 1], LEVEL)).toBe(false);
  });

  it('does not snatch a thing out of a hand between the claim and the grab event', async () => {
    const [a, b] = makePair();
    a.store.spawn({ ...PADDLE, grabbable: true });
    await settled(a, b);
    driveFor(0.3, a, [a, b], (t) => [t, 1, 0]);
    // The claim has arrived; the event that follows it has not.
    b.runtime.grab('paddle');
    expect(a.store.get('paddle')!.owner).toBe(1);
    expect(a.runtime.drive('paddle', [1, 1, 0], LEVEL)).toBe(false);
    expect(b.runtime.isHeld('paddle')).toBe(true);
    b.store.emit({ name: 'grab', id: 'paddle', peer_id: 1 }, true);
    run(1, [a, b], () => exchange(a, b));
    expect(a.runtime.drive('paddle', [1, 1, 0], LEVEL)).toBe(false);
    // Put down: free again once it has come to rest.
    b.runtime.release('paddle', [0, 0, 0], [0, 0, 0]);
    b.store.emit({ name: 'release', id: 'paddle', peer_id: 1 }, true);
    run(0.6, [a, b], () => exchange(a, b));
    expect(a.runtime.drive('paddle', [1, 1, 0], LEVEL)).toBe(true);
    expect(b.store.get('paddle')!.owner).toBe(0);
  });

  it('gives way to an update, and jumps when told to go far', async () => {
    const s = makeSide(0, { engine: 'none', gravity: [0, 0, 0] });
    const paddle = s.store.spawn(PADDLE);
    await settled(s);
    s.runtime.drive('paddle', [0.5, 1, 0], LEVEL);
    s.store.update('paddle', { pos: [0, 2, 0] });
    run(0.2, [s]);
    expect(paddle.pos).toEqual([0, 2, 0]);
    s.runtime.drive('paddle', [5, 1, 0], LEVEL);
    run(FRAME_MS / 1000, [s]);
    expect(paddle.pos).toEqual([5, 1, 0]);
  });
});
