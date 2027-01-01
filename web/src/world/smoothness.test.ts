/**
 * What a player sees of a moving thing, frame by frame: that it goes on evenly, without a frame in
 * which it stands still, jumps or changes its speed for no reason. Two pages with the real packets,
 * a network that holds some of them back, and frames that do not fall together.
 */
import { describe, expect, it } from 'vitest';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { createFakeStore, type FakeMessage, type FakeStore } from './fakeStore.testhelper.ts';
import { FrameClock } from './frameClock.ts';
import { PacketTimeline } from './playback.ts';
import { decodeBodyStates, encodeBodyStatePackets } from './stateCodec.ts';
import type { EntitySpec, PhysicsConfig } from './types.ts';
import { createWorldRuntime, type WorldRuntime } from './worldRuntime.ts';

const LEVEL: QuatTuple = [0, 0, 0, 1];
const ENGINES = ['none', 'simple', 'rapier', 'box3d'];
const BALL = { shape: { kind: 'sphere', size: [0.05] }, body: { type: 'dynamic', linear_damping: 0, angular_damping: 0 } } satisfies EntitySpec;
/** One way, and how much longer some packets take. */
const LATENCY_MS = 40;
const JITTER_MS = 12;
/** How long a page may have been busy in a frame before it gets to the world. */
const BUSY_MS = 3;
const G = 9.81;

interface Page {
  store: FakeStore;
  runtime: WorldRuntime;
  /** When its next frame is. */
  nextMs: number;
  /** Before and after the world's step in each frame. */
  before?: ((dt: number) => void) | undefined;
  after?: (() => void) | undefined;
  /** Where each thing looked at was shown, frame by frame. */
  seen: Map<string, { pos: Vec3Tuple[]; rot: QuatTuple[] }>;
}

class Net {
  ms = 1000;
  readonly pages: Page[] = [];
  private readonly due: Array<{ atMs: number; run: () => void }> = [];
  private seed = 7;

  constructor(
    readonly hz: number,
    readonly physics: PhysicsConfig,
  ) {
    for (const peer of [0, 1]) this.pages.push(this.makePage(peer));
  }

  random(): number {
    this.seed = (this.seed * 48271) % 2147483647;
    return this.seed / 2147483647;
  }

  later(delayMs: number, run: () => void): void {
    this.due.push({ atMs: this.ms + delayMs, run });
  }

  private makePage(peer: number): Page {
    const other = (): Page => this.pages[1 - peer];
    const store = createFakeStore(peer, this.physics, (m: FakeMessage) => {
      const copy = structuredClone(m);
      this.later(LATENCY_MS, () => other().store.handleMessage(copy));
    });
    const runtime = createWorldRuntime({
      store,
      localPeerId: peer,
      peerEngines: () => ENGINES,
      encodeStates: (p) => encodeBodyStatePackets(p.peer_id, p.seq, p.bodies),
      sendState: (bytes) =>
        this.later(LATENCY_MS + this.random() * JITTER_MS, () => other().runtime.applyRemoteStates(decodeBodyStates(bytes)!, this.ms)),
    });
    return { store, runtime, nextMs: this.ms + peer * 4, seen: new Map() };
  }

  run(seconds: number): void {
    const end = this.ms + seconds * 1000;
    for (;;) {
      this.due.sort((a, b) => a.atMs - b.atMs);
      const page = this.pages[0].nextMs <= this.pages[1].nextMs ? this.pages[0] : this.pages[1];
      const arrives = this.due[0];
      const next = Math.min(page.nextMs, arrives?.atMs ?? Infinity);
      if (next > end) break;
      this.ms = next;
      if (arrives && arrives.atMs <= page.nextMs) {
        this.due.shift();
        arrives.run();
      } else {
        this.frame(page);
      }
    }
    this.ms = end;
  }

  private frame(page: Page): void {
    page.nextMs += 1000 / this.hz;
    page.before?.(1 / this.hz);
    page.runtime.step(1 / this.hz, this.ms + this.random() * BUSY_MS);
    for (const [id, { pos, rot }] of page.seen) {
      const entity = page.store.get(id)!;
      pos.push([...entity.pos]);
      rot.push([...entity.rot]);
    }
    page.after?.();
  }

  async connect(): Promise<[Page, Page]> {
    while (this.pages.some((p) => p.runtime.engine !== this.physics.engine)) {
      this.run(0.05);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    return [this.pages[0], this.pages[1]];
  }

  /** What `page` shows of `id` from now on. */
  watch(page: Page, id: string): { pos: Vec3Tuple[]; rot: QuatTuple[] } {
    const frames = { pos: [], rot: [] };
    page.seen.set(id, frames);
    return frames;
  }

  dispose(): void {
    for (const { runtime } of this.pages) runtime.dispose();
  }
}

const between = (a: Readonly<Vec3Tuple>, b: Readonly<Vec3Tuple>): number => Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);

/** The speed in each frame, in m/s. */
const speeds = (pos: Vec3Tuple[], hz: number): number[] => pos.slice(1).map((p, i) => between(pos[i], p) * hz);

/** The largest change of velocity from one frame to the next, in m/s: what is seen as a stutter. */
function stutter(pos: Vec3Tuple[], hz: number): number {
  let worst = 0;
  for (let i = 2; i < pos.length; i++) {
    const [a, b, c] = [pos[i - 2], pos[i - 1], pos[i]];
    worst = Math.max(worst, Math.hypot(c[0] - 2 * b[0] + a[0], c[1] - 2 * b[1] + a[1], c[2] - 2 * b[2] + a[2]) * hz);
  }
  return worst;
}

/** How fast it is seen to turn in each frame, in rad/s. */
const spins = (rot: QuatTuple[], hz: number): number[] =>
  rot.slice(1).map((q, i) => 2 * Math.acos(Math.min(1, Math.abs(q.reduce((sum, v, n) => sum + v * rot[i][n], 0)))) * hz);

describe.each([72, 90])('at %i frames a second', (hz) => {
  it.each(['simple', 'rapier', 'box3d'])('a ball in flight is even on both pages, with %s', async (engine) => {
    const net = new Net(hz, { engine, gravity: [0, -G, 0] });
    const [a, b] = await net.connect();
    a.store.spawn({ ...BALL, id: 'ball', pos: [-4, 1, 0] });
    net.run(0.1);
    a.store.update('ball', { pos: [-4, 1, 0], linvel: [5, 5, 0], angvel: [0, 6, 0] });
    const own = net.watch(a, 'ball');
    net.run(0.1);
    const friend = net.watch(b, 'ball');
    net.run(0.8);
    // Gravity alone changes the speed by 0.14 m/s in a frame at 72, and by 0.11 at 90.
    expect(stutter(own.pos.slice(2), hz)).toBeLessThan(0.16);
    // 1.4 to 1.8 m/s when each packet moved what was shown.
    expect(stutter(friend.pos.slice(3), hz)).toBeLessThan(0.25);
    // Between 2.8 and 8.5 when its spin was not told from its packets.
    const turning = spins(friend.rot.slice(3), hz);
    expect(Math.min(...turning)).toBeGreaterThan(5);
    expect(Math.max(...turning)).toBeLessThan(8);
    net.dispose();
  });

  it.each(['simple', 'rapier', 'box3d'])('a throw leaves the hand without a jump on both pages, with %s', async (engine) => {
    const net = new Net(hz, { engine, gravity: [0, -G, 0] });
    const [a, b] = await net.connect();
    a.store.spawn({ ...BALL, id: 'ball', pos: [0, 1.2, 0] });
    net.run(0.1);
    a.runtime.grab('ball');
    a.store.emit({ name: 'grab', id: 'ball', peer_id: 0 }, true);
    let x = 0;
    let v = 0;
    let swinging = false;
    a.before = (dt) => {
      if (swinging) v = Math.min(6, v + 30 * dt);
      x += v * dt;
      a.runtime.moveHeld('ball', [x, 1.2, 0], LEVEL);
    };
    net.run(0.4);
    swinging = true;
    net.run(0.35);
    const own = net.watch(a, 'ball');
    const friend = net.watch(b, 'ball');
    net.run(0.05);
    a.before = undefined;
    a.runtime.release('ball', [6, 0, 0], [0, 0, 0]);
    a.store.emit({ name: 'release', id: 'ball', peer_id: 0, data: { vx: 6, vy: 0, vz: 0 } }, true);
    net.run(0.4);
    // The first frame out of the hand is as long as the others: `simple` lost up to half of it.
    expect(stutter(own.pos, hz)).toBeLessThan(0.2);
    // The friend saw it in the hand 0.1 s late. It makes that up in flight: in jumps of 12 m/s before, now evenly.
    expect(stutter(friend.pos, hz)).toBeLessThan(1);
    expect(Math.max(...speeds(friend.pos, hz))).toBeLessThan(10);
    expect(Math.min(...speeds(friend.pos, hz))).toBeGreaterThan(4);
    expect(between(own.pos.at(-1)!, friend.pos.at(-1)!)).toBeLessThan(0.5);
    net.dispose();
  });

  it.each([
    ['on time', 0, 0.3],
    ['often a frame late', 0.3, 0.6],
  ])('what a script throws by itself is even on both pages, its answers %s', async (_when, lateShare, most) => {
    const net = new Net(hz, { engine: 'none', gravity: [0, 0, 0] });
    const [a, b] = await net.connect();
    a.store.spawn({ id: 'ball', pos: [-4, 1, 0], shape: BALL.shape, body: { type: 'kinematic' } });
    net.run(0.1);
    const own = net.watch(a, 'ball');
    const friend = net.watch(b, 'ball');
    // As the rules host ticks: 30 times a second at most, with the time since the last tick.
    let lastMs = a.runtime.timeMs;
    let phaseMs = 0;
    let sinceMs = 0;
    let t = 0;
    a.after = () => {
      const { timeMs } = a.runtime;
      phaseMs += timeMs - lastMs;
      sinceMs += timeMs - lastMs;
      lastMs = timeMs;
      if (phaseMs < 1000 / 30) return;
      phaseMs %= 1000 / 30;
      t += sinceMs / 1000;
      sinceMs = 0;
      const pos: Vec3Tuple = [-4 + 5 * t, 1 + 5 * t - (G / 2) * t * t, 0];
      const answersMs = net.random() < lateShare ? 1000 / hz + 3 : 2;
      net.later(answersMs, () => a.runtime.drive('ball', pos, LEVEL, a.runtime.timeMs - timeMs));
    };
    net.run(1);
    // Up to 7.3 m/s on the page of the script and 6.2 on the friend's before. Only from a first late answer
    // on does the page know to wait for them, so the first half second does not count.
    expect(stutter(own.pos.slice(hz / 2), hz)).toBeLessThan(most);
    expect(stutter(friend.pos.slice(hz / 2), hz)).toBeLessThan(0.6);
    net.dispose();
  });
});

describe('FrameClock', () => {
  it('goes on evenly while the page is now and then busy, and stays with its clock', () => {
    const clock = new FrameClock();
    let last = clock.advance(1 / 90, 1000);
    for (let i = 1; i < 900; i++) {
      // The frames come a little faster than the page thinks, and every third one is read 4 ms late.
      const now = 1000 + i * 11.2 + (i % 3 === 0 ? 4 : 0);
      const ms = clock.advance(1 / 90, now);
      if (i > 100) expect(Math.abs(ms - last - 11.2)).toBeLessThan(0.3);
      expect(Math.abs(ms - now)).toBeLessThan(7);
      last = ms;
    }
    // Frames stopped for a second.
    expect(clock.advance(0.1, last + 1000)).toBe(last + 1000);
  });
});

describe('PacketTimeline', () => {
  const EVERY = 1000 / 30;

  it('gives packets that come unevenly even times', () => {
    const timeline = new PacketTimeline();
    let last = timeline.stamp(65500, 0);
    for (let i = 1; i < 100; i++) {
      const stamp = timeline.stamp((65500 + i) & 0xffff, i * EVERY + (i * 7) % 13);
      expect(Math.abs(stamp - last - EVERY)).toBeLessThan(1.5);
      last = stamp;
    }
  });

  it('allows for lost and overtaken packets, and starts over after a pause', () => {
    const timeline = new PacketTimeline();
    timeline.stamp(5, 1000);
    expect(timeline.stamp(8, 1000 + 3 * EVERY)).toBeCloseTo(1000 + 3 * EVERY);
    expect(timeline.stamp(7, 1001 + 3 * EVERY)).toBeCloseTo(1000 + 2 * EVERY);
    expect(timeline.stamp(9, 5000)).toBe(5000);
  });

  it('takes packets sent together for what they are', () => {
    const timeline = new PacketTimeline();
    timeline.stamp(1, 1000, true);
    expect(timeline.stamp(2, 1001)).toBe(1001);
  });
});
