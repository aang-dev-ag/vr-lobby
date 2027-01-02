import { describe, expect, it, vi } from 'vitest';
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import type { BodyPose, PhysicsBackend, PhysicsConfig, PhysicsContact, ShapeKind, WorldBody, WorldShape } from '../types.ts';
import { Box3dBackend, loadBox3d } from './box3dBackend.ts';
import { DetachedBox3d, type StepPort } from './box3dDetached.ts';
import { StepServer } from './box3dWorker.ts';
import { makeBodyPose } from './noneBackend.ts';
import { createPhysicsBackend, listPhysicsEngines, registerPhysicsBackend } from './registry.ts';

const EARTH: PhysicsConfig = { engine: 'simple', gravity: [0, -9.81, 0] };
const DYNAMIC: WorldBody = { type: 'dynamic' };
const DT = 1 / 72;

function at(pos: Vec3Tuple, linvel: Vec3Tuple = [0, 0, 0], rot: QuatTuple = [0, 0, 0, 1]): BodyPose {
  return { pos: [...pos], rot: [...rot], linvel: [...linvel], angvel: [0, 0, 0], sleeping: false };
}

function read(backend: PhysicsBackend, id: string): BodyPose {
  const out = makeBodyPose();
  expect(backend.readBody(id, out)).toBe(true);
  return out;
}

function run(backend: PhysicsBackend, seconds: number, each?: () => void): PhysicsContact[] {
  const contacts: PhysicsContact[] = [];
  for (let t = 0; t < seconds; t += DT) {
    backend.step(DT);
    contacts.push(...backend.drainContacts());
    each?.();
  }
  return contacts;
}

function axisAngle(axis: 0 | 1 | 2, angle: number): QuatTuple {
  const q: QuatTuple = [0, 0, 0, Math.cos(angle / 2)];
  q[axis] = Math.sin(angle / 2);
  return q;
}

describe('physics registry', () => {
  it('lists the built-in engines and rejects unknown ones', async () => {
    expect(listPhysicsEngines()).toEqual(expect.arrayContaining(['none', 'simple', 'rapier', 'box3d']));
    await expect(createPhysicsBackend({ engine: 'nope', gravity: [0, 0, 0] })).rejects.toThrow(/nope/);
  });

  it('takes further engines', async () => {
    registerPhysicsBackend('test-engine', async (config) => createPhysicsBackend({ ...config, engine: 'none' }));
    expect(listPhysicsEngines()).toContain('test-engine');
    expect((await createPhysicsBackend({ engine: 'test-engine', gravity: [0, 0, 0] })).engine).toBe('none');
  });
});

describe('none backend', () => {
  it('holds poses and remembers velocities', async () => {
    const b = await createPhysicsBackend({ ...EARTH, engine: 'none' });
    b.addBody('a', DYNAMIC, { kind: 'sphere', size: [0.1] }, 1, at([0, 2, 0], [1, 0, 0]));
    run(b, 1);
    expect(read(b, 'a')).toMatchObject({ pos: [0, 2, 0], linvel: [1, 0, 0], sleeping: true });
    expect(b.readBody('missing', makeBodyPose())).toBe(false);
  });
});

// The one that runs on a thread of its own, here with an engine that answers at once.
registerPhysicsBackend('box3d-detached', async (config) => {
  const native = await loadBox3d();
  const server = new StepServer(new Box3dBackend(native, config));
  const port: StepPort = { send: (request) => port.onAnswer(server.answer(request)), onAnswer: () => {}, onFailed: () => {}, close: () => {} };
  return new DetachedBox3d(port, config, () => new Box3dBackend(native, config));
});

/** What every simulating engine must get right. */
describe.each(['simple', 'rapier', 'box3d', 'box3d-detached'])('%s backend', (engine) => {
  const make = (config: Partial<PhysicsConfig> = {}): Promise<PhysicsBackend> =>
    createPhysicsBackend({ ...EARTH, engine, ...config });

  it('bounces a dropped ball lower each time until it rests on the floor', async () => {
    const b = await make();
    b.addBody('ball', { type: 'dynamic', restitution: 0.7 }, { kind: 'sphere', size: [0.1] }, 1, at([0, 1, 0]));
    const peaks: number[] = [];
    let y = 1;
    let rising = false;
    let lowest = 1;
    run(b, 8, () => {
      const next = read(b, 'ball').pos[1];
      if (rising && next < y && y > 0.12) peaks.push(y);
      rising = next > y;
      y = next;
      lowest = Math.min(lowest, y);
    });
    expect(peaks.length).toBeGreaterThan(2);
    // e² of the fall height: 0.1 + 0.49 * 0.9.
    expect(peaks[0]).toBeGreaterThan(0.45);
    expect(peaks[0]).toBeLessThan(0.6);
    for (let i = 1; i < peaks.length; i++) expect(peaks[i]).toBeLessThan(peaks[i - 1]);
    expect(lowest).toBeGreaterThan(0.09);
    const end = read(b, 'ball');
    expect(end.pos[1]).toBeCloseTo(0.1, 2);
    expect(end.sleeping).toBe(true);
    b.dispose();
  });

  it('keeps velocity in zero gravity', async () => {
    const b = await make({ gravity: [0, 0, 0] });
    const free: WorldBody = { type: 'dynamic', linear_damping: 0 };
    b.addBody('a', free, { kind: 'sphere', size: [0.1] }, 1, at([0, 2, 0], [0.5, 0, -0.25]));
    run(b, 4);
    const a = read(b, 'a');
    expect(a.linvel[0]).toBeCloseTo(0.5, 3);
    expect(a.linvel[2]).toBeCloseTo(-0.25, 3);
    expect(a.pos[0]).toBeCloseTo(2, 1);
    expect(a.pos[1]).toBeCloseTo(2, 3);
    b.dispose();
  });

  it('honours time_scale, gravity_scale and floor', async () => {
    const b = await make({ time_scale: 0 });
    b.addBody('a', DYNAMIC, { kind: 'sphere', size: [0.1] }, 1, at([0, 1, 0]));
    b.addBody('light', { type: 'dynamic', gravity_scale: 0 }, { kind: 'sphere', size: [0.1] }, 1, at([1, 1, 0]));
    run(b, 0.5);
    expect(read(b, 'a').pos[1]).toBeCloseTo(1, 5);
    b.configure({ ...EARTH, engine, floor: false });
    run(b, 1);
    expect(read(b, 'a').pos[1]).toBeLessThan(-2);
    expect(read(b, 'light').pos[1]).toBeCloseTo(1, 5);
    b.dispose();
  });

  it('reports a sensor once on entering and once on leaving, and does not push back', async () => {
    const b = await make({ gravity: [0, 0, 0] });
    b.addBody('goal', { type: 'fixed', sensor: true }, { kind: 'box', size: [0.4, 0.4, 0.4] }, 1, at([0, 1, 0]));
    b.addBody('ball', { type: 'dynamic', linear_damping: 0 }, { kind: 'sphere', size: [0.05] }, 1, at([-1, 1, 0], [2, 0, 0]));
    const contacts = run(b, 1.2);
    expect(contacts.map((c) => c.kind)).toEqual(['enter', 'leave']);
    expect([contacts[0].a, contacts[0].b].sort()).toEqual(['ball', 'goal']);
    expect(read(b, 'ball').linvel[0]).toBeCloseTo(2, 3);
    b.dispose();
  });

  it('sees a driven body enter a fixed sensor', async () => {
    const b = await make();
    b.addBody('goal', { type: 'fixed', sensor: true }, { kind: 'box', size: [0.4, 0.4, 0.4] }, 1, at([0, 1, 0]));
    b.addBody('held', { type: 'kinematic' }, { kind: 'sphere', size: [0.05] }, 1, at([-0.5, 1, 0]));
    let x = -0.5;
    const contacts = run(b, 1, () => b.setPose('held', [(x += 0.02), 1, 0], [0, 0, 0, 1]));
    expect(contacts.map((c) => c.kind)).toEqual(['enter', 'leave']);
    b.dispose();
  });

  it('does not report what a body already touches when the body is replaced', async () => {
    const b = await make();
    b.addBody('zone', { type: 'fixed', sensor: true }, { kind: 'box', size: [1, 1, 1] }, 1, at([0, 0.5, 0]));
    b.addBody('a', DYNAMIC, { kind: 'box', size: [0.2, 0.2, 0.2] }, 1, at([0, 0.1, 0]));
    expect(run(b, 0.5).map((c) => c.kind)).toEqual(['enter']);
    b.addBody('a', { type: 'kinematic' }, { kind: 'box', size: [0.2, 0.2, 0.2] }, 1, read(b, 'a'));
    expect(run(b, 0.3)).toEqual([]);
    b.addBody('a', DYNAMIC, { kind: 'box', size: [0.2, 0.2, 0.2] }, 1, read(b, 'a'));
    expect(run(b, 0.3)).toEqual([]);
    b.dispose();
  });

  it('reports a resting contact once', async () => {
    const b = await make();
    b.addBody('table', { type: 'fixed' }, { kind: 'box', size: [1, 0.1, 1] }, 1, at([0, 0.5, 0]));
    b.addBody('cube', { type: 'dynamic', restitution: 0 }, { kind: 'box', size: [0.2, 0.2, 0.2] }, 1, at([0, 0.7, 0]));
    const contacts = run(b, 3);
    expect(contacts).toHaveLength(1);
    expect(contacts[0].kind).toBe('contact');
    expect(read(b, 'cube').pos[1]).toBeCloseTo(0.65, 2);
    expect(read(b, 'cube').sleeping).toBe(true);
    b.dispose();
  });

  it('a stack stands, and falls when its base is taken away', async () => {
    const b = await make();
    b.addBody('base', { type: 'fixed' }, { kind: 'box', size: [0.4, 0.4, 0.4] }, 1, at([0, 0.2, 0]));
    for (let i = 0; i < 4; i++) {
      b.addBody(`c${i}`, DYNAMIC, { kind: 'box', size: [0.2, 0.2, 0.2] }, 1, at([0.005 * i, 0.51 + 0.205 * i, 0]));
    }
    run(b, 4);
    for (let i = 0; i < 4; i++) expect(read(b, `c${i}`).pos[1]).toBeCloseTo(0.5 + 0.2 * i, 1);
    expect(read(b, 'c3').sleeping).toBe(true);
    b.removeBody('base');
    run(b, 2);
    expect(read(b, 'c0').pos[1]).toBeLessThan(0.2);
    b.dispose();
  });

  it('a ball set sliding ends up rolling', async () => {
    const b = await make();
    b.addBody('ball', DYNAMIC, { kind: 'sphere', size: [0.1] }, 1, at([0, 0.1, 0], [2, 0, 0]));
    run(b, 0.6);
    const ball = read(b, 'ball');
    expect(ball.linvel[0]).toBeGreaterThan(0.8);
    expect(ball.angvel[2]).toBeCloseTo(-ball.linvel[0] / 0.1, 0);
    b.dispose();
  });

  it('a swung kinematic body knocks a ball away', async () => {
    const b = await make();
    b.addBody('bat', { type: 'kinematic' }, { kind: 'box', size: [0.1, 0.4, 0.4] }, 1, at([-0.6, 0.3, 0]));
    b.addBody('ball', DYNAMIC, { kind: 'sphere', size: [0.1] }, 1, at([0, 0.1, 0]));
    run(b, 1);
    let x = -0.6;
    const contacts = run(b, 0.4, () => {
      if (x < 0) b.setPose('bat', [(x += 3 * DT), 0.3, 0], [0, 0, 0, 1]);
    });
    expect(contacts.filter((c) => c.kind === 'contact').length).toBeGreaterThan(0);
    expect(read(b, 'ball').linvel[0]).toBeGreaterThan(1.8);
    expect(read(b, 'ball').linvel[0]).toBeLessThan(8);
    b.dispose();
  });

  it('a fast ball does not pass through a thin wall or the floor', async () => {
    const b = await make({ gravity: [0, 0, 0] });
    const ball: WorldBody = { type: 'dynamic', restitution: 0.2 };
    b.addBody('wall', { type: 'fixed' }, { kind: 'box', size: [0.02, 4, 4] }, 1, at([0, 2, 0]));
    b.addBody('shot', ball, { kind: 'sphere', size: [0.04] }, 1, at([-1.013, 2, 0], [30, 0, 0]));
    b.addBody('drop', ball, { kind: 'sphere', size: [0.04] }, 1, at([-3, 3, 0], [0, -40, 0]));
    run(b, 0.5);
    expect(read(b, 'shot').pos[0]).toBeLessThan(0);
    expect(read(b, 'drop').pos[1]).toBeGreaterThan(0);
    b.dispose();
  });

  it('30 mixed bodies stay finite, above the floor, and gain no energy over 10 s', async () => {
    const b = await make();
    const kinds: Array<[ShapeKind, number[]]> = [
      ['box', [0.3, 0.2, 0.25]],
      ['sphere', [0.12]],
      ['cylinder', [0.1, 0.3]],
      ['capsule', [0.08, 0.35]],
      ['cone', [0.12, 0.25]],
      ['torus', [0.15, 0.05]],
    ];
    const ids: string[] = [];
    let seed = 7;
    const rnd = (): number => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    for (let i = 0; i < 30; i++) {
      const [kind, size] = kinds[i % kinds.length];
      ids.push(`b${i}`);
      const pose = at([rnd() * 0.5, 0.6 + i * 0.12, rnd() * 0.5], [rnd(), 0, rnd()], axisAngle((i % 3) as 0 | 1 | 2, rnd() * 3));
      b.addBody(`b${i}`, { type: 'dynamic', mass: 1 + (i % 4), restitution: 0.4 }, { kind, size }, 1, pose);
    }
    const energy = (): number => {
      let sum = 0;
      ids.forEach((id, i) => {
        const p = read(b, id);
        expect(p.pos.every(Number.isFinite) && p.rot.every(Number.isFinite)).toBe(true);
        sum += (1 + (i % 4)) * (9.81 * p.pos[1] + 0.5 * (p.linvel[0] ** 2 + p.linvel[1] ** 2 + p.linvel[2] ** 2));
      });
      return sum;
    };
    const start = energy();
    let most = 0;
    run(b, 10, () => (most = Math.max(most, energy())));
    // The start overlaps slightly, and pushing overlaps apart lifts things a little.
    expect(most).toBeLessThan(start * 1.05);
    let asleep = 0;
    for (const id of ids) {
      const p = read(b, id);
      expect(p.pos[1]).toBeGreaterThan(0.02);
      expect(p.pos[1]).toBeLessThan(1.5);
      if (p.sleeping) asleep++;
    }
    // Rapier has no rolling resistance, so its balls and cans keep their pile awake for longer.
    expect(asleep).toBeGreaterThan(engine === 'simple' ? 20 : 5);
    b.dispose();
  });
});

describe('rapier backend', () => {
  it('lets a small ball through a torus and stops a big one', async () => {
    const b = await createPhysicsBackend({ ...EARTH, engine: 'rapier' });
    b.addBody('ring', { type: 'fixed' }, { kind: 'torus', size: [0.3, 0.05] }, 1, at([0, 1, 0]));
    b.addBody('small', DYNAMIC, { kind: 'sphere', size: [0.1] }, 1, at([0, 1.5, 0]));
    run(b, 1.5);
    b.addBody('big', DYNAMIC, { kind: 'sphere', size: [0.4] }, 1, at([0, 1.6, 0]));
    run(b, 1.5);
    expect(read(b, 'small').pos[1]).toBeLessThan(0.3);
    expect(read(b, 'big').pos[1]).toBeGreaterThan(1);
    b.dispose();
  });
});

describe('box3d with what lies still fixed', () => {
  const CUBE: WorldShape = { kind: 'box', size: [0.2, 0.2, 0.2] };
  const room = (settle?: number): Promise<PhysicsBackend> => createPhysicsBackend({ ...EARTH, engine: 'box3d', ...(settle === undefined ? {} : { params: { settle } }) });
  const awake = (b: PhysicsBackend): number => {
    const { native, room: of } = b as unknown as { native: Awaited<ReturnType<typeof loadBox3d>>; room: Parameters<Awaited<ReturnType<typeof loadBox3d>>['room_awake']>[0] };
    return native.room_awake(of);
  };
  /** A wall of `wide` by `high` blocks, at rest. */
  async function wall(wide: number, high: number, settle?: number) {
    const b = await room(settle);
    for (let y = 0; y < high; y++) for (let x = 0; x < wide; x++) b.addBody(`${x}:${y}`, DYNAMIC, CUBE, 1, at([x * 0.25, 0.1 + y * 0.2, 0]));
    run(b, 2);
    return b;
  }

  it('wakes only what is near where a ball hits, and lets what was above fall', async () => {
    const b = await wall(40, 5, 1);
    expect(awake(b)).toBe(0);
    b.addBody('ball', { type: 'dynamic', mass: 20 }, { kind: 'sphere', size: [0.15] }, 1, at([5, 0.3, 2], [0, 0, -15]));
    let most = 0;
    run(b, 3, () => (most = Math.max(most, awake(b))));
    expect(most).toBeGreaterThan(5);
    expect(most).toBeLessThan(80);
    expect(read(b, '20:0').pos[2]).toBeLessThan(-0.3);
    // Nothing is left hanging where what carried it is gone.
    for (let y = 1; y < 5; y++) expect(read(b, `20:${y}`).pos[1]).toBeLessThan(0.1 + y * 0.2 - 0.1);
    expect(read(b, '0:4').pos[1]).toBeCloseTo(0.9, 1);
    run(b, 6);
    // The ball may still roll.
    expect(awake(b)).toBeLessThanOrEqual(1);
    b.dispose();
  });

  it('lets what was carried fall when its support is taken away, put elsewhere or pushed by the page', async () => {
    for (const take of [
      (b: PhysicsBackend) => b.removeBody('0:0'),
      (b: PhysicsBackend) => b.setPose('0:0', [5, 0.1, 5], [0, 0, 0, 1]),
      (b: PhysicsBackend) => b.setVelocity('0:0', [0, 0, 6], [0, 0, 0]),
      (b: PhysicsBackend) => b.applyImpulse('0:0', [0, 0, 6]),
    ]) {
      const b = await wall(1, 2, 1);
      expect(read(b, '0:1').sleeping).toBe(true);
      take(b);
      run(b, 2);
      expect(read(b, '0:1').pos[1]).toBeLessThan(0.25);
      b.dispose();
    }
  });

  it('begins by itself with a crowd, also one that sleeps already, and ends with it', async () => {
    const b = await wall(33, 30);
    const fixes = vi.spyOn((b as unknown as { native: { room_settle: () => void } }).native, 'room_settle');
    for (let i = 0; i < 10; i++) b.addBody(`more${i}`, DYNAMIC, CUBE, 1, at([i, 0.1, 5]));
    expect(fixes).toHaveBeenLastCalledWith(expect.anything(), 1);
    run(b, 1);
    b.setVelocity('5:29', [0, 0, 3], [0, 0, 0]);
    b.step(DT);
    expect(awake(b)).toBeLessThan(40);
    for (let y = 29; y > 15; y--) for (let x = 0; x < 33; x++) b.removeBody(`${x}:${y}`);
    expect(fixes).toHaveBeenLastCalledWith(expect.anything(), 0);
    run(b, 2);
    expect(read(b, '5:15').pos[1]).toBeCloseTo(3.05, 1);
    fixes.mockRestore();
    b.dispose();
  });
});

describe('box3d backend', () => {
  const make = (): Promise<PhysicsBackend> => createPhysicsBackend({ ...EARTH, engine: 'box3d' });

  it('lets a small ball through a torus and stops a big one', async () => {
    const b = await make();
    b.addBody('ring', { type: 'fixed', restitution: 0 }, { kind: 'torus', size: [0.3, 0.05] }, 1, at([0, 1, 0]));
    b.addBody('small', DYNAMIC, { kind: 'sphere', size: [0.1] }, 1, at([0, 1.5, 0]));
    run(b, 1.5);
    b.addBody('big', { type: 'dynamic', restitution: 0 }, { kind: 'sphere', size: [0.4] }, 1, at([0, 1.6, 0]));
    const contacts = run(b, 1.5);
    expect(read(b, 'small').pos[1]).toBeLessThan(0.3);
    expect(read(b, 'big').pos[1]).toBeGreaterThan(1);
    // The ball lies on several of the ring's capsules, and that is one touch.
    expect(contacts.filter((c) => [c.a, c.b].sort().join() === 'big,ring')).toHaveLength(1);
    b.dispose();
  });

  it('gives a body the mass asked for, whatever its shape', async () => {
    const b = await make();
    b.addBody('a', { type: 'dynamic', mass: 2 }, { kind: 'cone', size: [0.1, 0.3] }, 1, at([0, 1, 0]));
    b.addBody('t', { type: 'dynamic', mass: 4 }, { kind: 'torus', size: [0.3, 0.05] }, 1, at([2, 1, 0]));
    b.applyImpulse('a', [0, 4, 0]);
    b.applyImpulse('t', [0, 4, 0]);
    expect(read(b, 'a').linvel[1]).toBeCloseTo(2, 3);
    expect(read(b, 't').linvel[1]).toBeCloseTo(1, 3);
    // A body that was held keeps its mass when it is let go.
    b.addBody('a', { type: 'kinematic', mass: 2 }, { kind: 'cone', size: [0.1, 0.3] }, 1, at([0, 1, 0]));
    b.addBody('a', { type: 'dynamic', mass: 2 }, { kind: 'cone', size: [0.1, 0.3] }, 1, at([0, 1, 0]));
    b.applyImpulse('a', [0, 4, 0]);
    expect(read(b, 'a').linvel[1]).toBeCloseTo(2, 3);
    b.dispose();
  });

  it('does not report a touch again when one of the two is picked up and let go', async () => {
    const b = await make();
    b.addBody('low', DYNAMIC, { kind: 'box', size: [0.4, 0.2, 0.4] }, 1, at([0, 0.1, 0]));
    b.addBody('top', DYNAMIC, { kind: 'box', size: [0.2, 0.2, 0.2] }, 1, at([0, 0.31, 0]));
    expect(run(b, 1).map((c) => c.kind)).toEqual(['contact']);
    b.addBody('top', { type: 'kinematic' }, { kind: 'box', size: [0.2, 0.2, 0.2] }, 1, read(b, 'top'));
    expect(run(b, 0.3)).toEqual([]);
    b.addBody('top', DYNAMIC, { kind: 'box', size: [0.2, 0.2, 0.2] }, 1, read(b, 'top'));
    expect(run(b, 0.3)).toEqual([]);
    b.dispose();
  });

  it('a kinematic body stops when it is no longer moved, and ends where it was put', async () => {
    const b = await make();
    b.addBody('held', { type: 'kinematic' }, { kind: 'box', size: [0.2, 0.2, 0.2] }, 1, at([0, 1, 0]));
    let x = 0;
    run(b, 0.5, () => b.setPose('held', [(x += 0.01), 1, 0], axisAngle(1, x)));
    b.step(DT);
    const then = read(b, 'held');
    expect(then.pos[0]).toBeCloseTo(x, 4);
    expect(then.rot[1]).toBeCloseTo(Math.sin(x / 2), 4);
    run(b, 0.5);
    expect(read(b, 'held').pos[0]).toBeCloseTo(x, 4);
    expect(read(b, 'held').linvel).toEqual([0, 0, 0]);
    b.dispose();
  });

  it('a body added asleep stays in the air until something wakes it', async () => {
    const b = await make();
    b.addBody('a', DYNAMIC, { kind: 'sphere', size: [0.1] }, 1, { ...at([0, 1, 0]), sleeping: true });
    run(b, 1);
    expect(read(b, 'a')).toMatchObject({ pos: [0, 1, 0], sleeping: true });
    b.setVelocity('a', [0, 0, 0], [0, 0, 0]);
    run(b, 1);
    expect(read(b, 'a').pos[1]).toBeLessThan(0.2);
    b.dispose();
  });

  it('costs little for a room full of bodies at rest, and for taking them out', async () => {
    const b = await make();
    const ids = Array.from({ length: 15_000 }, (_, i) => `b${i}`);
    const box = { kind: 'box' as const, size: [0.2, 0.2, 0.2] };
    ids.forEach((id, i) => b.addBody(id, DYNAMIC, box, 1, { ...at([(i % 120) * 0.2, 0.1, Math.floor(i / 120) * 0.2]), sleeping: true }));
    const out = at([0, 0, 0]);
    let best = Infinity;
    for (let n = 0; n < 15; n++) {
      const from = performance.now();
      b.step(DT);
      for (const id of ids) b.readBody(id, out);
      best = Math.min(best, performance.now() - from);
    }
    // Measured: about 1 ms. Asked of the engine each time, it was 14.
    expect(best).toBeLessThan(6);
    const from = performance.now();
    for (const id of ids) b.removeBody(id);
    expect(performance.now() - from).toBeLessThan(3000);
    b.dispose();
  });

  it('tells where a sleeping body is once something moved it', async () => {
    const b = await make();
    const box = { kind: 'box' as const, size: [0.2, 0.2, 0.2] };
    b.addBody('low', DYNAMIC, box, 1, at([0, 0.1, 0]));
    b.addBody('top', DYNAMIC, box, 1, at([0, 0.3, 0]));
    b.addBody('hit', DYNAMIC, box, 1, at([2, 0.1, 0]));
    run(b, 3, () => ['low', 'top', 'hit'].forEach((id) => read(b, id)));
    expect(['low', 'top', 'hit'].map((id) => read(b, id).sleeping)).toEqual([true, true, true]);
    // What it stood on is taken away.
    b.removeBody('low');
    run(b, 1, () => read(b, 'top'));
    expect(read(b, 'top').pos[1]).toBeCloseTo(0.1, 2);
    // Another body runs into it.
    b.addBody('ball', { type: 'dynamic', mass: 5 }, { kind: 'sphere', size: [0.1] }, 1, at([1, 0.1, 0], [5, 0, 0]));
    run(b, 1, () => read(b, 'hit'));
    expect(read(b, 'hit').pos[0]).toBeGreaterThan(2.1);
    b.dispose();
  });

  it('steps once a frame in a crowd and more finely otherwise, and a throw still hits what is in its way', async () => {
    const b = await createPhysicsBackend({ engine: 'box3d', gravity: [0, 0, 0], floor: false });
    const spy = vi.spyOn((b as unknown as { native: { room_step(): void } }).native, 'room_step');
    const steps = (): number => {
      spy.mockClear();
      b.step(DT);
      return spy.mock.calls.length;
    };
    const plate = { kind: 'box' as const, size: [0.3, 0.3, 0.03] };
    const ball = { kind: 'sphere' as const, size: [0.04] };
    b.addBody('drifting', { type: 'dynamic', linear_damping: 0 }, ball, 1, at([0, 19, 0], [0, 0.3, 0]));
    expect(steps()).toBe(2);
    for (let i = 0; i < 150; i++) b.addBody(`c${i}`, { type: 'dynamic', linear_damping: 0 }, ball, 1, at([i * 0.3, 20, 0], [0, 0.3, 0]));
    b.step(DT);
    expect(steps()).toBe(1);
    for (let i = 0; i < 20; i++) {
      b.addBody(`plate${i}`, { type: i % 2 ? 'kinematic' : 'dynamic', mass: 5 }, plate, 1, at([i, 1, 0]));
      b.addBody(`thrown${i}`, DYNAMIC, ball, 1, at([i, 1, -1 - i * 0.015], [0, 0, 20]));
    }
    run(b, 0.5);
    for (let i = 0; i < 20; i++) expect(read(b, `thrown${i}`).pos[2]).toBeLessThan(read(b, `plate${i}`).pos[2]);
    spy.mockRestore();
    b.dispose();
  });

  it('tells where a body is after it was moved or stopped between two steps', async () => {
    const b = await createPhysicsBackend({ ...EARTH, engine: 'box3d' });
    b.addBody('a', DYNAMIC, { kind: 'sphere', size: [0.1] }, 1, at([0, 2, 0]));
    b.step(DT);
    expect(read(b, 'a').pos[1]).toBeLessThan(2);
    b.setPose('a', [3, 4, 5], [0, 0, 0, 1]);
    expect(read(b, 'a')).toMatchObject({ pos: [3, 4, 5], sleeping: false });
    b.step(DT);
    b.addBody('a', { type: 'kinematic' }, { kind: 'sphere', size: [0.1] }, 1, at([1, 1, 1]));
    expect(read(b, 'a').pos).toEqual([1, 1, 1]);
    b.dispose();
  });

  it('slides on the floor, and rolls to rest, about as the simple engine has it', async () => {
    const ends = async (engine: string): Promise<number[]> => {
      const b = await createPhysicsBackend({ ...EARTH, engine });
      b.addBody('box', DYNAMIC, { kind: 'box', size: [0.2, 0.2, 0.2] }, 1, at([0, 0.1, 0], [3, 0, 0]));
      b.addBody('ball', DYNAMIC, { kind: 'sphere', size: [0.1] }, 1, at([0, 0.1, 2], [1, 0, 0]));
      run(b, 12);
      const out = [read(b, 'box').pos[0], read(b, 'ball').pos[0]];
      expect(read(b, 'ball').sleeping).toBe(true);
      b.dispose();
      return out;
    };
    const [simple, box3d] = [await ends('simple'), await ends('box3d')];
    for (const i of [0, 1]) expect(Math.abs(box3d[i]! / simple[i]! - 1)).toBeLessThan(0.1);
  });
});

describe('simple backend', () => {
  it('a perfectly bouncy ball never climbs above where it was dropped', async () => {
    const b = await createPhysicsBackend(EARTH);
    const ball: WorldBody = { type: 'dynamic', restitution: 1, linear_damping: 0 };
    b.addBody('ball', ball, { kind: 'sphere', size: [0.1] }, 1, at([0, 1, 0]));
    let highest = 0;
    run(b, 20, () => (highest = Math.max(highest, read(b, 'ball').pos[1])));
    expect(highest).toBeLessThanOrEqual(1.0001);
    expect(highest).toBeGreaterThan(0.9);
  });

  it('a rolling ball comes to rest by itself', async () => {
    const b = await createPhysicsBackend(EARTH);
    b.addBody('ball', DYNAMIC, { kind: 'sphere', size: [0.1] }, 1, at([0, 0.1, 0], [1, 0, 0]));
    run(b, 12);
    expect(read(b, 'ball').sleeping).toBe(true);
    expect(read(b, 'ball').pos[0]).toBeLessThan(5);
  });

  it('a tilted cube lands flat on a face', async () => {
    const b = await createPhysicsBackend(EARTH);
    b.addBody('cube', DYNAMIC, { kind: 'box', size: [0.2, 0.2, 0.2] }, 1, at([0, 1, 0], [0, 0, 0], axisAngle(2, 0.5)));
    run(b, 5);
    expect(read(b, 'cube').pos[1]).toBeCloseTo(0.1, 2);
    expect(read(b, 'cube').sleeping).toBe(true);
  });

  it('impulses and velocities wake a sleeping body', async () => {
    const b = await createPhysicsBackend(EARTH);
    b.addBody('a', { type: 'dynamic', mass: 2 }, { kind: 'sphere', size: [0.1] }, 1, at([0, 0.1, 0]));
    run(b, 2);
    expect(read(b, 'a').sleeping).toBe(true);
    b.applyImpulse('a', [0, 4, 0]);
    expect(read(b, 'a')).toMatchObject({ sleeping: false, linvel: [0, 2, 0] });
    run(b, 0.1);
    expect(read(b, 'a').pos[1]).toBeGreaterThan(0.2);
  });
});

describe('rapier backend at rest', () => {
  const BALL = { kind: 'sphere' as const, size: [0.1] };
  const FLOATING: WorldBody = { type: 'dynamic', gravity_scale: 0 };

  /** A backend of bodies that all rest, and how often the engine has solved since. */
  async function resting(): Promise<{ b: PhysicsBackend; solved: () => number }> {
    const b = await createPhysicsBackend({ ...EARTH, engine: 'rapier' });
    b.addBody('a', DYNAMIC, BALL, 1, at([0, 0.1, 0]));
    b.addBody('hand', { type: 'kinematic' }, BALL, 1, at([2, 1, 0]));
    run(b, 3);
    expect(read(b, 'a').sleeping).toBe(true);
    const spy = vi.spyOn((b as unknown as { world: { step(): void } }).world, 'step');
    return { b, solved: () => spy.mock.calls.length };
  }

  it('solves nothing while every body sleeps, or with no dynamic body at all', async () => {
    const { b, solved } = await resting();
    run(b, 1);
    expect(solved()).toBe(0);
    b.removeBody('a');
    run(b, 1);
    // Once, to take the change in.
    expect(solved()).toBeLessThanOrEqual(2);
    b.dispose();
  });

  it.each<[string, (b: PhysicsBackend) => void]>([
    ['an impulse', (b) => b.applyImpulse('a', [0, 2, 0])],
    ['a velocity', (b) => b.setVelocity('a', [0, 2, 0], [0, 0, 0])],
    ['a pose', (b) => b.setPose('a', [0, 1, 0], [0, 0, 0, 1])],
    ['a new dynamic body', (b) => b.addBody('b', DYNAMIC, BALL, 1, at([1, 1, 0]))],
    ['a driven body', (b) => b.setPose('hand', [2, 1.1, 0], [0, 0, 0, 1])],
  ])('solves again after %s', async (_what, disturb) => {
    const { b, solved } = await resting();
    disturb(b);
    b.step(DT);
    expect(solved()).toBeGreaterThan(0);
    b.dispose();
  });

  it('leaves a driven body that stopped with no velocity', async () => {
    const { b } = await resting();
    b.setPose('hand', [2, 1.1, 0], [0, 0, 0, 1]);
    run(b, 0.2);
    expect(read(b, 'hand')).toMatchObject({ pos: [2, expect.closeTo(1.1, 5), 0], linvel: [0, 0, 0], sleeping: true });
    b.dispose();
  });

  it('keeps count of which bodies are dynamic as their type changes', async () => {
    const { b, solved } = await resting();
    const dynamic = (b as unknown as { dynamicBodies: Set<unknown> }).dynamicBodies;
    expect(dynamic.size).toBe(1);
    b.addBody('a', { type: 'fixed' }, BALL, 1, read(b, 'a'));
    expect(dynamic.size).toBe(0);
    b.addBody('a', FLOATING, BALL, 1, at([0, 1, 0], [0.5, 0, 0]));
    expect(dynamic.size).toBe(1);
    run(b, 0.5);
    expect(solved()).toBeGreaterThan(30);
    b.removeBody('a');
    expect(dynamic.size).toBe(0);
    b.dispose();
  });

  it('gives a slow frame no more than four steps', async () => {
    const { b, solved } = await resting();
    b.applyImpulse('a', [0, 2, 0]);
    b.step(1);
    expect(solved()).toBe(4);
    b.dispose();
  });
});
