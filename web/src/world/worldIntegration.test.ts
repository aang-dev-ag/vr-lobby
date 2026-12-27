import { describe, expect, it, vi } from 'vitest';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { createPhysicsBackend, listPhysicsEngines } from './physics/registry.ts';
import { decodeBodyStates, encodeBodyStatePackets } from './stateCodec.ts';
import type { EntitySpec, WorldStore } from './types.ts';
import { createWorldRuntime, type WorldRuntime, type WorldRuntimeStatus } from './worldRuntime.ts';
import { announceEngines, createWorldStore, peerEngines, restoreWorld, snapshotWorld } from './worldStore.ts';

/**
 * The real store, runtime, physics and codec of both players, wired as main.ts wires them, with
 * in-memory channels in place of WebRTC. What each side sends arrives in its next frame.
 */

const FRAME_MS = 1000 / 72;
const NO_TURN: QuatTuple = [0, 0, 0, 1];
const BALL: EntitySpec = {
  id: 'ball',
  pos: [0.3, 2, -0.4],
  shape: { kind: 'sphere', size: [0.1] },
  body: { type: 'dynamic', restitution: 0.4 },
  grabbable: true,
};

interface Side {
  store: WorldStore;
  runtime: WorldRuntime;
  status: () => WorldRuntimeStatus['state'];
  /** Received and not handled yet. */
  messages: string[];
  states: Uint8Array[];
}

class Room {
  now = 1000;
  readonly a: Side;
  readonly b: Side;

  /** `brokenOnA`: an engine that side A lists but cannot load, like a download that fails. */
  constructor(brokenOnA?: string) {
    this.a = this.makeSide(0, () => this.b, brokenOnA);
    this.b = this.makeSide(1, () => this.a);
  }

  makeSide(localPeerId: number, other: () => Side, broken?: string): Side {
    // As in main.ts: an engine that would not load is taken off the list and the friend is told.
    const failed = new Set<string>();
    const store = createWorldStore({
      localPeerId,
      engines: () => listPhysicsEngines().filter((engine) => !failed.has(engine)),
      send: (msg) => other().messages.push(JSON.stringify(msg)),
    });
    let state: WorldRuntimeStatus['state'] = 'loading';
    const runtime = createWorldRuntime({
      store,
      localPeerId,
      encodeStates: (p) => encodeBodyStatePackets(p.peer_id, p.seq, p.bodies),
      sendState: (bytes) => other().states.push(bytes),
      canSend: () => peerEngines(store) !== null,
      peerEngines: () => peerEngines(store),
      createBackend: (config) =>
        config.engine === broken ? Promise.reject(new Error('download failed')) : createPhysicsBackend(config),
      status: (s) => {
        state = s.state;
        const bad = s.state === 'unavailable';
        if (s.state !== 'loading' && failed.has(s.engine) !== bad) {
          if (bad) failed.add(s.engine);
          else failed.delete(s.engine);
          announceEngines(store);
        }
      },
    });
    return { store, runtime, status: () => state, messages: [], states: [] };
  }

  frame(): void {
    this.now += FRAME_MS;
    for (const side of [this.a, this.b]) {
      for (const text of side.messages.splice(0)) side.store.handleMessage(JSON.parse(text));
      for (const bytes of side.states.splice(0)) {
        const packet = decodeBodyStates(bytes);
        expect(packet).not.toBeNull();
        side.runtime.applyRemoteStates(packet!, this.now);
      }
    }
    for (const side of [this.a, this.b]) side.runtime.step(FRAME_MS / 1000, this.now);
  }

  run(seconds: number, each?: () => void): void {
    for (let t = 0; t < seconds; t += FRAME_MS / 1000) {
      this.frame();
      each?.();
    }
  }

  /** Engines load asynchronously, also those that are already in memory. */
  async enginesReady(): Promise<void> {
    await vi.waitFor(() => {
      this.frame();
      expect([this.a.status(), this.b.status()]).toEqual(['ready', 'ready']);
    });
  }

  async connect(): Promise<void> {
    await this.enginesReady();
    this.a.store.peerOpened();
    this.b.store.peerOpened();
    this.run(0.1);
  }
}

const ball = (side: Side): Vec3Tuple => side.store.get('ball')!.pos;

function expectSamePlace(room: Room, tolerance = 0.01): void {
  const [a, b] = [ball(room.a), ball(room.b)];
  for (let i = 0; i < 3; i++) expect(Math.abs(a[i] - b[i])).toBeLessThan(tolerance);
}

/** A ball rolls on for a long time, and the other side shows it a moment late: brakes it to compare. */
function brake(room: Room): void {
  room.b.store.update('ball', { body: { type: 'dynamic', linear_damping: 5, angular_damping: 5 } });
  room.run(4);
}

describe('two sides of one world', () => {
  it('shows a ball spawned on one side falling and coming to rest on the other', async () => {
    const room = new Room();
    await room.connect();
    room.a.store.spawn(BALL);
    room.run(0.3);
    const early = ball(room.b)[1];
    expect(early).toBeLessThan(2);
    expect(early).toBeGreaterThan(0.5);
    room.run(0.2);
    expect(ball(room.b)[1]).toBeLessThan(early - 0.1);

    room.run(6);
    expect(ball(room.a)[1]).toBeCloseTo(0.1, 1);
    expectSamePlace(room);
    const rest = [...ball(room.b)];
    room.run(1);
    expect(ball(room.b)).toEqual(rest);
    // Nothing more is sent about it.
    room.run(0.5, () => expect(room.b.states).toHaveLength(0));
  });

  it('swaps the engine under a flying ball, asked for by the side that does not simulate it', async () => {
    const room = new Room();
    await room.connect();
    room.a.store.spawn({ ...BALL, pos: [-2, 3, 0] });
    room.a.store.update('ball', { linvel: [2, 2, 0] });
    room.run(0.3);

    room.b.store.setPhysics({ engine: 'rapier', gravity: [0, -9.81, 0] });
    room.run(FRAME_MS / 1000);
    await room.enginesReady();
    expect([room.a.runtime.engine, room.b.runtime.engine]).toEqual(['rapier', 'rapier']);
    expect(room.a.store.physics).toEqual(room.b.store.physics);

    const before = ball(room.a)[0];
    const seen = ball(room.b)[0];
    room.run(0.25);
    // It keeps its speed through the swap (2 m/s, half a metre in this time), on both sides.
    expect(ball(room.a)[0] - before).toBeGreaterThan(0.4);
    expect(ball(room.a)[0] - before).toBeLessThan(0.6);
    expect(ball(room.b)[0] - seen).toBeGreaterThan(0.35);
    expect(room.a.store.get('ball')!.owner).toBe(0);
  });

  it('lets the other side pick the ball up, and follows its hand and its throw', async () => {
    const room = new Room();
    await room.connect();
    room.a.store.spawn(BALL);
    room.run(5);

    expect(room.b.runtime.grab('ball')).toBe(true);
    let x = 0;
    room.run(1, () => {
      x = Math.min(1, x + 0.02);
      room.b.runtime.moveHeld('ball', [x, 1.4, 0], NO_TURN);
    });
    expect(room.a.store.get('ball')!.owner).toBe(1);
    expect(room.b.store.get('ball')!.owner).toBe(1);
    expect(ball(room.a)[0]).toBeCloseTo(1, 1);
    expect(ball(room.a)[1]).toBeCloseTo(1.4, 1);

    room.b.runtime.release('ball', [0, 0, -2], [0, 0, 0]);
    room.run(6);
    expect(ball(room.a)[1]).toBeCloseTo(0.1, 1);
    expect(ball(room.a)[2]).toBeLessThan(-0.5);
    brake(room);
    expectSamePlace(room);
  });

  it('carries a flying ball over to the next build of the page without the other side noticing', async () => {
    const room = new Room();
    await room.connect();
    room.a.store.spawn({ ...BALL, pos: [-2, 3, 0] });
    room.a.store.update('ball', { linvel: [2, 2, 0] });
    room.run(0.3);

    const saved = structuredClone({ store: snapshotWorld(room.a.store), runtime: room.a.runtime.snapshot() });
    room.a.runtime.dispose();
    const next = room.makeSide(0, () => room.b);
    restoreWorld(next.store, saved.store);
    next.runtime.restore(saved.runtime);
    next.store.peerOpened(); // As announceAdopted() reports the open channel.
    Object.assign(room.a, next);
    expect(room.b.messages).toEqual([]);

    await room.enginesReady();
    const before = ball(room.a)[0];
    room.run(0.25);
    expect(ball(room.a)[0] - before).toBeGreaterThan(0.4);
    room.run(6);
    brake(room);
    expectSamePlace(room);
    // Still in sync: what either side adds reaches the other.
    room.b.store.spawn({ id: 'from-b' });
    room.a.store.spawn({ id: 'from-a' });
    room.run(0.1);
    expect(room.a.store.get('from-b')).toBeDefined();
    expect(room.b.store.get('from-a')).toBeDefined();
  });

  it('has the friend simulate what a side cannot, when an engine it listed fails to load', async () => {
    const room = new Room('rapier');
    await room.connect();
    expect(peerEngines(room.b.store)).toContain('rapier');
    room.a.store.spawn({ ...BALL, pos: [0.3, 3, -0.4] });
    room.run(0.1);
    expect(room.b.store.get('ball')!.owner).toBe(0);

    room.b.store.setPhysics({ engine: 'rapier', gravity: [0, -9.81, 0] });
    await vi.waitFor(() => {
      room.frame();
      expect([room.a.status(), room.b.status()]).toEqual(['unavailable', 'ready']);
    });
    room.run(0.2);
    expect(peerEngines(room.b.store)).not.toContain('rapier');
    expect(room.a.store.get('ball')!.owner).toBe(1);
    expect(room.b.store.get('ball')!.owner).toBe(1);

    // The ball does not hang in the air on the side that failed: it is played back from the friend.
    room.run(6);
    expect(ball(room.b)[1]).toBeCloseTo(0.1, 1);
    expectSamePlace(room, 0.02);

    // Back on an engine both have, the side that failed takes part again.
    room.a.store.setPhysics({ engine: 'simple', gravity: [0, -9.81, 0] });
    await room.enginesReady();
    expect(() => room.a.store.setPhysics({ engine: 'rapier', gravity: [0, 0, 0] })).toThrow(/no engine "rapier"/);
  });
});
