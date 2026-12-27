import { expect, it, vi } from 'vitest';
import doc from '../../../../docs/WORLD-PHYSICS.md?raw';
import self from './exampleBackend.test.ts?raw';
import { createWorldStore, type WorldStoreOptions } from '../worldStore.ts';
import { createWorldRuntime } from '../worldRuntime.ts';
import { encodeBodyStatePackets } from '../stateCodec.ts';
import { listPhysicsEngines } from './registry.ts';

// The code between the two marks is quoted in docs/WORLD-PHYSICS.md; a test below compares them.
// --- example start
import type { BodyPose, PhysicsBackend, PhysicsConfig, PhysicsContact, WorldBody } from '../types.ts';
import { shapeBoundingRadius } from '../shapeMath.ts';
import { copyBodyPose, makeBodyPose } from './noneBackend.ts';
import { registerPhysicsBackend } from './registry.ts';

interface Bubble {
  type: WorldBody['type'];
  radius: number;
  pose: BodyPose;
}

/** Every dynamic body is a bubble: it sinks slowly at a constant speed, lands, and passes through the others. */
function createBubbleBackend(config: PhysicsConfig): PhysicsBackend {
  const bodies = new Map<string, Bubble>();
  let timeScale = 1;
  let floor = true;
  let speed = 0.2;

  const backend: PhysicsBackend = {
    engine: 'bubble',
    configure(next) {
      timeScale = next.time_scale ?? 1;
      floor = next.floor ?? true;
      speed = typeof next.params?.speed === 'number' ? next.params.speed : 0.2;
      for (const { pose } of bodies.values()) pose.sleeping = false;
    },
    addBody(id, body, shape, scale, pose) {
      const own = makeBodyPose();
      copyBodyPose(pose, own); // The caller goes on using `pose`.
      bodies.set(id, { type: body.type, radius: shapeBoundingRadius(shape, scale), pose: own });
    },
    removeBody: (id) => void bodies.delete(id),
    setPose(id, pos, rot) {
      const pose = bodies.get(id)?.pose;
      if (!pose) return;
      pose.pos = [...pos];
      pose.rot = [...rot];
      pose.sleeping = false;
    },
    setVelocity(id, linvel, angvel) {
      const body = bodies.get(id);
      if (body?.type !== 'dynamic') return;
      body.pose.linvel = [...linvel];
      body.pose.angvel = [...angvel];
      body.pose.sleeping = false;
    },
    applyImpulse() {}, // A bubble weighs nothing.
    step(dtSec) {
      const dt = dtSec * timeScale;
      if (dt <= 0) return;
      for (const { type, radius, pose } of bodies.values()) {
        if (type !== 'dynamic' || pose.sleeping) continue; // Others move only through `setPose`.
        pose.linvel = [0, -speed, 0];
        pose.angvel = [0, 0, 0];
        pose.pos[1] -= speed * dt;
        if (!floor || pose.pos[1] > radius) continue;
        pose.pos[1] = radius;
        pose.linvel = [0, 0, 0];
        pose.sleeping = true;
      }
    },
    readBody(id, out) {
      const body = bodies.get(id);
      if (body) copyBodyPose(body.pose, out);
      return body !== undefined;
    },
    drainContacts: (): PhysicsContact[] => [],
    dispose: () => bodies.clear(),
  };
  backend.configure(config);
  return backend;
}

registerPhysicsBackend('bubble', async (config) => createBubbleBackend(config));
// --- example end

it('runs in a room: swapped in under a falling ball, streamed, and asleep at the end', async () => {
  const send: WorldStoreOptions['send'] = () => undefined;
  const store = createWorldStore({ localPeerId: 0, engines: listPhysicsEngines, send });
  const status = vi.fn();
  let packets = 0;
  const runtime = createWorldRuntime({
    store,
    localPeerId: 0,
    encodeStates: (p) => encodeBodyStatePackets(p.peer_id, p.seq, p.bodies),
    sendState: () => packets++,
    status,
  });
  let now = 0;
  const run = (seconds: number): void => {
    for (let t = 0; t < seconds; t += 1 / 72) runtime.step(1 / 72, (now += 1000 / 72));
  };
  store.spawn({ id: 'ball', pos: [1, 1.1, 0], shape: { kind: 'sphere', size: [0.1] }, body: { type: 'dynamic' } });
  await vi.waitFor(() => {
    run(0.01);
    expect(runtime.engine).toBe('simple');
  });

  store.setPhysics({ engine: 'bubble', gravity: [0, -9.81, 0], params: { speed: 0.5 } });
  await vi.waitFor(() => {
    run(0.01);
    expect(runtime.engine).toBe('bubble');
  });
  expect(status).toHaveBeenLastCalledWith({ state: 'ready', engine: 'bubble' });

  const start = store.get('ball')!.pos[1];
  run(1);
  expect(store.get('ball')!.pos[1]).toBeCloseTo(start - 0.5, 1);
  run(3);
  expect(store.get('ball')!.pos).toEqual([1, 0.1, 0]);
  const sent = packets;
  run(1);
  expect(packets).toBe(sent); // At rest: nothing more to stream.
  runtime.dispose();
});

it('is quoted in docs/WORLD-PHYSICS.md as it is here', () => {
  const code = /\/\/ --- example start\n(.*?)\/\/ --- example end/s.exec(self)![1].trim();
  expect(doc).toContain(code);
});
