import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import type { BodyPose, PhysicsBackend, PhysicsContact } from '../types.ts';

export function copyBodyPose(from: Readonly<BodyPose>, to: BodyPose): void {
  for (let i = 0; i < 3; i++) {
    to.pos[i] = from.pos[i];
    to.linvel[i] = from.linvel[i];
    to.angvel[i] = from.angvel[i];
  }
  for (let i = 0; i < 4; i++) to.rot[i] = from.rot[i];
  to.sleeping = from.sleeping;
}

export function makeBodyPose(): BodyPose {
  return { pos: [0, 0, 0], rot: [0, 0, 0, 1], linvel: [0, 0, 0], angvel: [0, 0, 0], sleeping: false };
}

const NO_CONTACTS: PhysicsContact[] = [];

/**
 * No simulation: bodies stay where they are put, for board games and static scenes. Velocities are
 * remembered (not acted on), so swapping to `none` and back lets a ball carry on where it stopped.
 * Everything reads as sleeping, and nothing is ever reported as touching.
 */
export function createNoneBackend(): PhysicsBackend {
  const bodies = new Map<string, BodyPose>();
  return {
    engine: 'none',
    configure() {},
    addBody(id, _body, _shape, _scale, pose) {
      const own = makeBodyPose();
      copyBodyPose(pose, own);
      own.sleeping = true;
      bodies.set(id, own);
    },
    removeBody(id) {
      bodies.delete(id);
    },
    setPose(id: string, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>) {
      const body = bodies.get(id);
      if (!body) return;
      for (let i = 0; i < 3; i++) body.pos[i] = pos[i];
      for (let i = 0; i < 4; i++) body.rot[i] = rot[i];
    },
    setVelocity(id, linvel, angvel) {
      const body = bodies.get(id);
      if (!body) return;
      for (let i = 0; i < 3; i++) {
        body.linvel[i] = linvel[i];
        body.angvel[i] = angvel[i];
      }
    },
    applyImpulse() {},
    step() {},
    readBody(id, out) {
      const body = bodies.get(id);
      if (!body) return false;
      copyBodyPose(body, out);
      return true;
    },
    drainContacts: () => NO_CONTACTS,
    dispose() {
      bodies.clear();
    },
  };
}
