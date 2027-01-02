import { afterEach, describe, expect, it, vi } from 'vitest';
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import type { BodyPose, PhysicsConfig, WorldEntity } from '../types.ts';
import { createWorldRuntime } from '../worldRuntime.ts';
import { createWorldStore } from '../worldStore.ts';
import { Box3dBackend, loadBox3d } from './box3dBackend.ts';
import { DetachedBox3d, type StepPort } from './box3dDetached.ts';
import type { StepRequest, ToWorker } from './box3dMessages.ts';
import { Watched } from './box3dWatched.ts';
import { StepServer } from './box3dWorker.ts';
import { makeBodyPose } from './noneBackend.ts';

const DT = 1 / 72;
const EARTH: PhysicsConfig = { engine: 'box3d', gravity: [0, -9.81, 0] };
const SPACE: PhysicsConfig = { engine: 'box3d', gravity: [0, 0, 0], floor: false };
const BALL = { kind: 'sphere' as const, size: [0.1] };
const FREE = { type: 'dynamic' as const, linear_damping: 0, angular_damping: 0 };
const UPRIGHT: QuatTuple = [0, 0, 0, 1];
const native = await loadBox3d();

const at = (pos: Vec3Tuple, linvel: Vec3Tuple = [0, 0, 0]): BodyPose => ({ pos, rot: [...UPRIGHT], linvel, angvel: [0, 0, 0], sleeping: false });

/** The engine behind a thread that answers when told to. */
function detached(config = SPACE) {
  const server = new StepServer(new Box3dBackend(native, config));
  const waiting: StepRequest[] = [];
  const port: StepPort = { send: (request) => void waiting.push(structuredClone(request)), onAnswer: () => {}, onFailed: () => {}, close: vi.fn() };
  const b = new DetachedBox3d(port, config, (next) => new Watched(native, next));
  const answer = (tookMs?: number): void => {
    const request = waiting.shift();
    if (request) port.onAnswer({ ...server.answer(request), ...(tookMs === undefined ? {} : { tookMs }) });
  };
  const read = (id: string): BodyPose => {
    const out = makeBodyPose();
    expect(b.readBody(id, out)).toBe(true);
    return out;
  };
  return { b, port, waiting, answer, read };
}

describe('box3d on a thread of its own', () => {
  it('waits for nothing, and asks for one step at a time', () => {
    const { b, waiting, answer, read } = detached();
    b.addBody('a', FREE, BALL, 1, at([0, 0, 0], [1, 0, 0]));
    for (let i = 0; i < 20; i++) b.step(DT);
    expect(waiting).toHaveLength(1);
    expect(read('a').pos).toEqual([0, 0, 0]);
    answer();
    b.step(DT);
    expect(read('a').pos[0]).toBeGreaterThan(0);
    // What it could not keep up with is dropped.
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.seconds).toBeCloseTo(1 / 50, 6);
  });

  it('shows a room that keeps up one frame late, and one that does not in even slow motion', () => {
    const { b, answer, read } = detached();
    b.addBody('a', FREE, BALL, 1, at([0, 0, 0], [1, 0, 0]));
    for (let i = 0; i < 72; i++) {
      b.step(DT);
      answer();
    }
    b.step(DT);
    expect(read('a').pos[0]).toBeCloseTo(1, 3);
    const ways: number[] = [];
    for (let i = 0, last = read('a').pos[0]; i < 300; i++) {
      b.step(DT);
      if (i % 3 === 0) answer();
      const x = read('a').pos[0];
      if (i >= 200) ways.push(x - last);
      last = x;
    }
    // A step of 1/50 s in every third frame.
    const even = 1 / 50 / 3;
    for (const way of ways) expect(Math.abs(way - even)).toBeLessThan(even * 0.35);
  });

  it('keeps a correction made while the engine is busy, and the way the body went meanwhile', () => {
    const { b, answer, read } = detached();
    b.addBody('a', FREE, BALL, 1, at([0, 0, 0], [2, 0, 0]));
    b.step(DT);
    answer();
    b.step(DT); // Under way.
    const { pos } = read('a');
    b.setPose('a', [pos[0], pos[1] + 0.1, pos[2]], UPRIGHT);
    expect(read('a').pos[1]).toBeCloseTo(0.1, 5);
    answer();
    expect(read('a').pos[1]).toBeCloseTo(0.1, 5);
    for (let i = 0; i < 3; i++) {
      b.step(DT);
      answer();
    }
    b.step(DT);
    expect(read('a').pos[1]).toBeCloseTo(0.1, 5);
    expect(read('a').pos[0]).toBeCloseTo(2 * 5 * DT, 2);
  });

  it('does not take a body back to where it was before it was put elsewhere, or taken into a hand', () => {
    const { b, answer, read } = detached();
    b.addBody('a', FREE, BALL, 1, at([0, 0, 0], [1, 0, 0]));
    b.addBody('held', FREE, BALL, 1, at([5, 0, 0], [1, 0, 0]));
    b.step(DT);
    answer();
    b.step(DT);
    b.setPose('a', [0, 9, 0], UPRIGHT);
    b.addBody('held', { type: 'kinematic' }, BALL, 1, at([5, 3, 0]));
    b.setPose('held', [5, 3.1, 0], UPRIGHT);
    answer();
    expect(read('a').pos).toEqual([0, 9, 0]);
    expect(read('held').pos).toEqual([5, 3.1, 0]);
    b.step(DT);
    answer();
    b.step(DT);
    expect(read('a').pos[1]).toBeCloseTo(9, 5);
    expect(read('held').pos).toEqual([5, 3.1, 0]);
  });

  it('reports touches, and none of a body removed meanwhile', () => {
    const { b, answer } = detached();
    for (const [id, x] of [['a', 0], ['gone', 3]] as const) {
      b.addBody(id, FREE, BALL, 1, at([x, 0, 0]));
      b.addBody(`zone-${id}`, { type: 'fixed', sensor: true }, BALL, 1, at([x, 0, 0]));
    }
    b.step(DT);
    b.removeBody('gone');
    for (let i = 0; i < 3; i++) {
      answer();
      b.step(DT);
    }
    expect(b.drainContacts().map(({ kind, a, b: other }) => [kind, ...[a, other].sort()])).toEqual([['enter', 'a', 'zone-a']]);
  });

  it('goes back to the page once it is calm, or broke down', () => {
    const calm = detached(EARTH);
    calm.b.step(DT);
    calm.answer(3);
    for (let i = 0; i < 72 * 6; i++) calm.b.step(DT);
    expect(calm.b.moveOn()).toBeNull();
    calm.answer(0.1);
    for (let i = 0; i < 72 * 6; i++) calm.b.step(DT);
    expect(calm.b.moveOn()).toBeInstanceOf(Watched);
    const broken = detached();
    broken.port.onFailed();
    expect(broken.b.moveOn()).toBeInstanceOf(Watched);
  });
});

describe('a room that gets too heavy', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('goes on in a thread, with everything where it was and nothing reported twice, and comes back', async () => {
    let took = 9;
    let ended = 0;
    class FakeWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      private server: StepServer | null = null;
      postMessage(message: ToWorker): void {
        queueMicrotask(() => {
          if ('start' in message) {
            this.server = new StepServer(new Box3dBackend(native, message.start));
            this.onmessage?.({ data: { ready: true } });
          } else {
            this.onmessage?.({ data: { answer: { ...this.server!.answer(structuredClone(message.request)), tookMs: took } } });
          }
        });
      }
      terminate(): void {
        ended++;
      }
    }
    const events: string[] = [];
    const status: string[] = [];
    const store = createWorldStore({ localPeerId: 0, engines: () => ['none', 'box3d'], send: () => {} });
    store.subscribe((change) => {
      if (change.kind === 'event' && change.event.name !== 'contact') events.push(`${change.event.name} ${change.event.id} ${change.event.other}`);
    });
    const runtime = createWorldRuntime({
      store, localPeerId: 0, encodeStates: () => [], sendState: () => {}, status: ({ state }) => void status.push(state),
      createBackend: async (config) => new Watched(native, config),
    });
    store.setPhysics(EARTH);
    const spawn = (entity: Partial<WorldEntity> & { id: string }): void => void store.spawn({ pos: [0, 0, 0], shape: BALL, body: FREE, ...entity } as never);
    spawn({ id: 'ball', pos: [0, 0.1, 0] });
    spawn({ id: 'zone', pos: [0, 0.1, 0], body: { type: 'fixed', sensor: true } });
    let now = 0;
    const frames = async (count: number): Promise<void> => {
      for (let i = 0; i < count; i++) {
        runtime.step(DT, (now += 1000 * DT));
        await Promise.resolve();
        await Promise.resolve();
      }
    };
    await frames(150);
    const rested = [...store.get('ball')!.pos];
    expect(events).toEqual(['enter zone ball']);

    vi.stubGlobal('Worker', FakeWorker);
    const clock = vi.spyOn(performance, 'now');
    let ms = 1e6;
    clock.mockImplementation(() => (ms += 10)); // Each step seems to take 10 ms.
    await frames(1);
    clock.mockRestore();
    await frames(60);
    expect(store.get('ball')!.pos).toEqual(rested);
    runtime.grab('ball');
    runtime.moveHeld('ball', [0, 2, 0], UPRIGHT);
    await frames(3);
    runtime.release('ball', [0, 0, 1], [0, 0, 0]);
    await frames(20);
    expect(store.get('ball')!.pos[2]).toBeGreaterThan(0.15);
    expect(store.get('ball')!.pos[1]).toBeLessThan(2);
    expect(events).toEqual(['enter zone ball', 'leave zone ball']);
    expect(ended).toBe(0);
    took = 0.1;
    await frames(72 * 6);
    expect(store.get('ball')!.pos[1]).toBeCloseTo(0.1, 2);
    expect(ended).toBe(1);
    expect(status.filter((state) => state === 'ready')).toHaveLength(1);
    runtime.dispose();
  });
});
