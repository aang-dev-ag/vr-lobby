import * as THREE from 'three';
import {
  HAND_FINGER_JOINT_COUNT,
  HAND_JOINTS_BYTES,
  HAND_JOINT_COUNT,
  HAND_JOINT_UNIT_MM,
  clamp,
  type QuatTuple,
  type Vec3Tuple,
  type WireHand,
} from '../protocol/packets.ts';

export type Handedness = 'left' | 'right';

/**
 * One tracked hand in some rigid frame (WebXR reference space locally, seat-relative on the
 * wire, lobby world for remote avatars).
 */
export interface HandPose {
  wristPos: Vec3Tuple;
  wristQuat: QuatTuple;
  /**
   * 24 finger joints × (x, y, z) in metres, relative to the wrist in the wrist's own frame
   * (WebXR XRHand order minus the wrist). Null for a controller without a hand skeleton.
   */
  joints: Float32Array | null;
}

/** [from, to] indices into the 25-joint WebXR hand skeleton (0 = wrist). */
export const HAND_BONES: ReadonlyArray<readonly [number, number]> = (() => {
  const bones: Array<readonly [number, number]> = [];
  // Thumb has 4 joints (1..4); index/middle/ring/pinky have 5 each (5..24).
  const chains = [
    [0, 1, 2, 3, 4],
    [0, 5, 6, 7, 8, 9],
    [0, 10, 11, 12, 13, 14],
    [0, 15, 16, 17, 18, 19],
    [0, 20, 21, 22, 23, 24],
  ];
  for (const chain of chains) {
    for (let i = 0; i < chain.length - 1; i++) bones.push([chain[i], chain[i + 1]]);
  }
  return bones;
})();

const tmpV = new THREE.Vector3();
const tmpQ = new THREE.Quaternion();

/**
 * Converts 25 joint positions (flat xyz, any rigid frame) plus the wrist orientation in that
 * same frame into wrist-relative finger offsets.
 */
export function jointsRelativeToWrist(
  positions: ArrayLike<number>,
  wristQuat: Readonly<QuatTuple>,
  out: Float32Array = new Float32Array(HAND_JOINTS_BYTES),
): Float32Array {
  tmpQ.set(wristQuat[0], wristQuat[1], wristQuat[2], wristQuat[3]).invert();
  for (let j = 1; j < HAND_JOINT_COUNT; j++) {
    tmpV
      .set(positions[j * 3] - positions[0], positions[j * 3 + 1] - positions[1], positions[j * 3 + 2] - positions[2])
      .applyQuaternion(tmpQ);
    out[(j - 1) * 3] = tmpV.x;
    out[(j - 1) * 3 + 1] = tmpV.y;
    out[(j - 1) * 3 + 2] = tmpV.z;
  }
  return out;
}

export function handPoseToWire(pose: Readonly<HandPose>): WireHand {
  const wire: WireHand = {
    wristPosMm: [pose.wristPos[0] * 1000, pose.wristPos[1] * 1000, pose.wristPos[2] * 1000],
    wristRotQuat: [pose.wristQuat[0], pose.wristQuat[1], pose.wristQuat[2], pose.wristQuat[3]],
  };
  if (pose.joints) {
    const q = new Int8Array(HAND_JOINTS_BYTES);
    for (let i = 0; i < HAND_JOINTS_BYTES; i++) {
      q[i] = clamp(Math.round((pose.joints[i] * 1000) / HAND_JOINT_UNIT_MM), -127, 127);
    }
    wire.joints = q;
  }
  return wire;
}

export function wireToHandPose(wire: Readonly<WireHand>): HandPose {
  let joints: Float32Array | null = null;
  if (wire.joints && wire.joints.length === HAND_JOINTS_BYTES) {
    joints = new Float32Array(HAND_JOINTS_BYTES);
    for (let i = 0; i < HAND_JOINTS_BYTES; i++) {
      joints[i] = (wire.joints[i] * HAND_JOINT_UNIT_MM) / 1000;
    }
  }
  return {
    wristPos: [wire.wristPosMm[0] / 1000, wire.wristPosMm[1] / 1000, wire.wristPosMm[2] / 1000],
    wristQuat: [wire.wristRotQuat[0], wire.wristRotQuat[1], wire.wristRotQuat[2], wire.wristRotQuat[3]],
    joints,
  };
}

const JOINT_RADIUS_M = 0.0085;
const BONE_RADIUS_M = 0.006;
const Y_AXIS = new THREE.Vector3(0, 1, 0);

/**
 * Lightweight hand visual: instanced joint spheres + bone capsules for a tracked skeleton, or
 * a small mitt for a controller with no skeleton. Positioned in its parent's frame.
 */
export class HandVisual {
  readonly object = new THREE.Group();

  private readonly jointMesh: THREE.InstancedMesh;
  private readonly boneMesh: THREE.InstancedMesh;
  private readonly mitt: THREE.Mesh;
  private readonly material: THREE.MeshStandardMaterial;
  private readonly jointPos: THREE.Vector3[] = [];
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly s = new THREE.Vector3();
  private readonly mid = new THREE.Vector3();
  private readonly dir = new THREE.Vector3();

  constructor(color: number) {
    this.material = new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.1 });
    this.jointMesh = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 10, 8), this.material, HAND_JOINT_COUNT);
    this.boneMesh = new THREE.InstancedMesh(
      new THREE.CylinderGeometry(1, 1, 1, 8, 1, true),
      this.material,
      HAND_BONES.length,
    );
    // Joint positions change every frame, so skip per-mesh culling against a stale bounding sphere.
    this.jointMesh.frustumCulled = false;
    this.boneMesh.frustumCulled = false;
    this.mitt = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), this.material);
    this.mitt.scale.set(0.038, 0.022, 0.055);
    this.object.add(this.jointMesh, this.boneMesh, this.mitt);
    for (let i = 0; i < HAND_JOINT_COUNT; i++) this.jointPos.push(new THREE.Vector3());
    this.object.visible = false;
  }

  hide(): void {
    this.object.visible = false;
  }

  /** What is currently shown: a full finger skeleton, a controller mitt, or nothing. */
  get mode(): 'skeleton' | 'controller' | 'hidden' {
    if (!this.object.visible) return 'hidden';
    return this.jointMesh.visible ? 'skeleton' : 'controller';
  }

  /** Shows the hand at a pose expressed in the visual's parent frame. */
  setPose(pose: Readonly<HandPose>): void {
    this.object.visible = true;
    this.object.position.set(pose.wristPos[0], pose.wristPos[1], pose.wristPos[2]);
    this.object.quaternion.set(pose.wristQuat[0], pose.wristQuat[1], pose.wristQuat[2], pose.wristQuat[3]);

    const joints = pose.joints;
    this.jointMesh.visible = joints !== null;
    this.boneMesh.visible = joints !== null;
    this.mitt.visible = joints === null;
    if (!joints) return;

    this.jointPos[0].set(0, 0, 0);
    for (let j = 0; j < HAND_FINGER_JOINT_COUNT; j++) {
      this.jointPos[j + 1].set(joints[j * 3], joints[j * 3 + 1], joints[j * 3 + 2]);
    }
    this.q.identity();
    for (let j = 0; j < HAND_JOINT_COUNT; j++) {
      // Tips slightly smaller than knuckles.
      const r = j === 0 ? JOINT_RADIUS_M * 1.5 : JOINT_RADIUS_M;
      this.s.set(r, r, r);
      this.m.compose(this.jointPos[j], this.q, this.s);
      this.jointMesh.setMatrixAt(j, this.m);
    }
    for (let b = 0; b < HAND_BONES.length; b++) {
      const a = this.jointPos[HAND_BONES[b][0]];
      const c = this.jointPos[HAND_BONES[b][1]];
      this.dir.subVectors(c, a);
      const len = this.dir.length();
      this.mid.addVectors(a, c).multiplyScalar(0.5);
      if (len > 1e-5) this.q.setFromUnitVectors(Y_AXIS, this.dir.multiplyScalar(1 / len));
      else this.q.identity();
      this.s.set(BONE_RADIUS_M, Math.max(len, 1e-5), BONE_RADIUS_M);
      this.m.compose(this.mid, this.q, this.s);
      this.boneMesh.setMatrixAt(b, this.m);
    }
    this.jointMesh.instanceMatrix.needsUpdate = true;
    this.boneMesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.jointMesh.geometry.dispose();
    this.boneMesh.geometry.dispose();
    this.mitt.geometry.dispose();
    this.material.dispose();
    this.jointMesh.dispose();
    this.boneMesh.dispose();
  }
}
