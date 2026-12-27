import { ARKIT52_COUNT } from '../protocol/arkit52.ts';
import {
  AVATAR_FLAG_HAS_EYE_GAZE,
  AVATAR_FLAG_HAS_FACE,
  AVATAR_FLAG_SPEAKING,
  HAND_JOINTS_BYTES,
  clamp,
  isNewerSeq,
  normalizeQuat,
  unpackBlinkFlags,
  type AvatarPacket,
  type QuatTuple,
  type Vec3Tuple,
} from '../protocol/packets.ts';
import { wireToHandPose, type HandPose } from '../xr/hands.ts';
import type { FaceFrame } from './types.ts';

export interface SampledHands {
  left: HandPose | null;
  right: HandPose | null;
}

function lerpHand(
  a: HandPose | null,
  b: HandPose | null,
  t: number,
  outPose: HandPose,
  outJoints: Float32Array,
): HandPose | null {
  if (!a || !b) return t >= 0.5 ? b : a;
  if (a.joints && b.joints) {
    const n = Math.min(a.joints.length, b.joints.length, outJoints.length);
    for (let i = 0; i < n; i++) outJoints[i] = lerp(a.joints[i], b.joints[i], t);
    outPose.joints = outJoints;
  } else {
    outPose.joints = b.joints ?? a.joints;
  }
  outPose.wristPos[0] = lerp(a.wristPos[0], b.wristPos[0], t);
  outPose.wristPos[1] = lerp(a.wristPos[1], b.wristPos[1], t);
  outPose.wristPos[2] = lerp(a.wristPos[2], b.wristPos[2], t);
  outPose.wristQuat = slerpQuat(a.wristQuat, b.wristQuat, t);
  return outPose;
}

export interface PoseSnapshot {
  seq: number;
  recvTimeMs: number;
  mediaTsMs: number;
  posMeters: Vec3Tuple;
  rotQuat: QuatTuple;
  eyeGazeDeg: [number, number];
  hasEyeGaze: boolean;
  leftBlink: boolean;
  rightBlink: boolean;
  openness: number;
  speaking: boolean;
  hasFace: boolean;
  arkit52: Uint8Array | null;
  hands: SampledHands;
}

export interface SampledAvatarState {
  posMeters: Vec3Tuple;
  rotQuat: QuatTuple;
  face: FaceFrame;
  /** Seat-relative hands (same frame as posMeters/rotQuat). */
  hands: SampledHands;
  extrapolating: boolean;
  stale: boolean;
}

export interface PoseJitterBufferOptions {
  /** Playout delay behind newest arrival (~60 ms ≈ 2 packets at 30 Hz). */
  playoutDelayMs?: number;
  /** Maximum dead-reckoning horizon after last received snapshot. */
  maxExtrapolateMs?: number;
  /** Exponential velocity damping time constant during dead reckoning. */
  dampingTauMs?: number;
  /** Max buffered snapshots before pruning oldest. */
  maxSnapshots?: number;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function slerpQuat(a: Readonly<QuatTuple>, b: Readonly<QuatTuple>, t: number): QuatTuple {
  let bx = b[0];
  let by = b[1];
  let bz = b[2];
  let bw = b[3];
  let dot = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  if (dot > 0.9995) {
    return normalizeQuat([lerp(a[0], bx, t), lerp(a[1], by, t), lerp(a[2], bz, t), lerp(a[3], bw, t)]);
  }
  const theta0 = Math.acos(clamp(dot, -1, 1));
  const theta = theta0 * t;
  const sinTheta0 = Math.sin(theta0);
  const sinTheta = Math.sin(theta);
  const s0 = Math.cos(theta) - (dot * sinTheta) / sinTheta0;
  const s1 = sinTheta / sinTheta0;
  return normalizeQuat([
    s0 * a[0] + s1 * bx,
    s0 * a[1] + s1 * by,
    s0 * a[2] + s1 * bz,
    s0 * a[3] + s1 * bw,
  ]);
}

function quatDeltaAxisAngle(prev: Readonly<QuatTuple>, next: Readonly<QuatTuple>): { axis: Vec3Tuple; angle: number } {
  // q_delta = next * conj(prev)
  const px = -prev[0];
  const py = -prev[1];
  const pz = -prev[2];
  const pw = prev[3];
  let dx = next[3] * px + next[0] * pw + next[1] * pz - next[2] * py;
  let dy = next[3] * py - next[0] * pz + next[1] * pw + next[2] * px;
  let dz = next[3] * pz + next[0] * py - next[1] * px + next[2] * pw;
  let dw = next[3] * pw - next[0] * px - next[1] * py - next[2] * pz;
  if (dw < 0) {
    dx = -dx;
    dy = -dy;
    dz = -dz;
    dw = -dw;
  }
  const angle = 2 * Math.acos(clamp(dw, -1, 1));
  const sinHalf = Math.hypot(dx, dy, dz);
  if (sinHalf < 1e-6 || angle < 1e-6) {
    return { axis: [0, 1, 0], angle: 0 };
  }
  return { axis: [dx / sinHalf, dy / sinHalf, dz / sinHalf], angle };
}

function mulQuatAxisAngle(base: Readonly<QuatTuple>, axis: Readonly<Vec3Tuple>, angle: number): QuatTuple {
  if (Math.abs(angle) < 1e-6) return normalizeQuat(base);
  const half = angle * 0.5;
  const s = Math.sin(half);
  const ax = axis[0] * s;
  const ay = axis[1] * s;
  const az = axis[2] * s;
  const aw = Math.cos(half);
  return normalizeQuat([
    aw * base[0] + ax * base[3] + ay * base[2] - az * base[1],
    aw * base[1] - ax * base[2] + ay * base[3] + az * base[0],
    aw * base[2] + ax * base[1] - ay * base[0] + az * base[3],
    aw * base[3] - ax * base[0] - ay * base[1] - az * base[2],
  ]);
}

/**
 * 6DoF pose + face jitter buffer with ~60 ms playout delay, LERP/SLERP interpolation,
 * wrap-aware sequence drop, and <=120 ms velocity-damped dead reckoning on packet loss.
 */
export class PoseJitterBuffer {
  readonly playoutDelayMs: number;
  readonly maxExtrapolateMs: number;
  readonly dampingTauMs: number;
  readonly maxSnapshots: number;

  private snapshots: PoseSnapshot[] = [];
  private lastSeq: number | null = null;
  private droppedOutOfOrder = 0;
  private readonly interpJoints: Record<'left' | 'right', Float32Array> = {
    left: new Float32Array(HAND_JOINTS_BYTES),
    right: new Float32Array(HAND_JOINTS_BYTES),
  };
  private readonly interpHands: Record<'left' | 'right', HandPose> = {
    left: { wristPos: [0, 0, 0], wristQuat: [0, 0, 0, 1], joints: null },
    right: { wristPos: [0, 0, 0], wristQuat: [0, 0, 0, 1], joints: null },
  };

  constructor(options: PoseJitterBufferOptions = {}) {
    this.playoutDelayMs = options.playoutDelayMs ?? 60;
    this.maxExtrapolateMs = options.maxExtrapolateMs ?? 120;
    this.dampingTauMs = options.dampingTauMs ?? 55;
    this.maxSnapshots = options.maxSnapshots ?? 16;
  }

  get outOfOrderDrops(): number {
    return this.droppedOutOfOrder;
  }

  get size(): number {
    return this.snapshots.length;
  }

  reset(): void {
    this.snapshots = [];
    this.lastSeq = null;
    this.droppedOutOfOrder = 0;
  }

  pushPacket(packet: AvatarPacket, recvTimeMs: number): boolean {
    if (this.lastSeq !== null && !isNewerSeq(packet.seq, this.lastSeq)) {
      this.droppedOutOfOrder++;
      return false;
    }
    this.lastSeq = packet.seq;
    const blink = unpackBlinkFlags(packet.blinkFlags);
    const snap: PoseSnapshot = {
      seq: packet.seq,
      recvTimeMs,
      mediaTsMs: packet.mediaTsMs,
      posMeters: [
        packet.deltaPosMm[0] * 0.001,
        packet.deltaPosMm[1] * 0.001,
        packet.deltaPosMm[2] * 0.001,
      ],
      rotQuat: normalizeQuat(packet.deltaRotQuat),
      eyeGazeDeg: [
        (packet.eyeGaze[0] / 127) * 60,
        (packet.eyeGaze[1] / 127) * 60,
      ],
      hasEyeGaze: (packet.flags & AVATAR_FLAG_HAS_EYE_GAZE) !== 0,
      leftBlink: blink.leftBlink,
      rightBlink: blink.rightBlink,
      openness: blink.openness,
      speaking: (packet.flags & AVATAR_FLAG_SPEAKING) !== 0,
      hasFace: (packet.flags & AVATAR_FLAG_HAS_FACE) !== 0 && packet.arkit52 !== undefined,
      arkit52: packet.arkit52 ? packet.arkit52.slice() : null,
      hands: {
        left: packet.hands?.left ? wireToHandPose(packet.hands.left) : null,
        right: packet.hands?.right ? wireToHandPose(packet.hands.right) : null,
      },
    };
    this.snapshots.push(snap);
    if (this.snapshots.length > this.maxSnapshots) {
      this.snapshots.splice(0, this.snapshots.length - this.maxSnapshots);
    }
    return true;
  }

  sample(nowMs: number): SampledAvatarState | null {
    const n = this.snapshots.length;
    if (n === 0) return null;

    const targetTime = nowMs - this.playoutDelayMs;

    // Older than oldest snapshot: hold oldest cleanly until buffer fills.
    if (targetTime <= this.snapshots[0].recvTimeMs) {
      return this.fromSingleSnapshot(this.snapshots[0], false, false);
    }

    // Interpolate between bracketing snapshots [a, b].
    for (let i = 0; i < n - 1; i++) {
      const a = this.snapshots[i];
      const b = this.snapshots[i + 1];
      if (targetTime >= a.recvTimeMs && targetTime <= b.recvTimeMs) {
        const span = b.recvTimeMs - a.recvTimeMs;
        const t = span > 0.001 ? clamp((targetTime - a.recvTimeMs) / span, 0, 1) : 1;
        // Prune snapshots well behind playout cursor while keeping a predecessor for velocity.
        if (i > 1) {
          this.snapshots.splice(0, i - 1);
        }
        return this.interpolate(a, b, t);
      }
    }

    // Target time is ahead of newest arrival: velocity-damped dead reckoning up to maxExtrapolateMs.
    const latest = this.snapshots[n - 1];
    const overMs = targetTime - latest.recvTimeMs;
    if (n >= 2 && overMs > 0) {
      const prev = this.snapshots[n - 2];
      const dt = latest.recvTimeMs - prev.recvTimeMs;
      if (dt > 1 && dt < 500) {
        const clampedOver = Math.min(overMs, this.maxExtrapolateMs);
        // Integral of exp(-t / tau) from 0..clampedOver gives smooth bounded displacement.
        const effMs = this.dampingTauMs * (1 - Math.exp(-clampedOver / this.dampingTauMs));
        const scale = effMs / dt;
        const pos: Vec3Tuple = [
          latest.posMeters[0] + (latest.posMeters[0] - prev.posMeters[0]) * scale,
          latest.posMeters[1] + (latest.posMeters[1] - prev.posMeters[1]) * scale,
          latest.posMeters[2] + (latest.posMeters[2] - prev.posMeters[2]) * scale,
        ];
        const { axis, angle } = quatDeltaAxisAngle(prev.rotQuat, latest.rotQuat);
        const rot = mulQuatAxisAngle(latest.rotQuat, axis, angle * scale);
        return {
          posMeters: pos,
          rotQuat: rot,
          face: this.buildFace(latest, null, 0),
          hands: latest.hands,
          extrapolating: overMs <= this.maxExtrapolateMs,
          stale: overMs > this.maxExtrapolateMs,
        };
      }
    }

    return this.fromSingleSnapshot(latest, false, overMs > this.maxExtrapolateMs);
  }

  private fromSingleSnapshot(s: PoseSnapshot, extrapolating: boolean, stale: boolean): SampledAvatarState {
    return {
      posMeters: [s.posMeters[0], s.posMeters[1], s.posMeters[2]],
      rotQuat: [s.rotQuat[0], s.rotQuat[1], s.rotQuat[2], s.rotQuat[3]],
      face: this.buildFace(s, null, 0),
      hands: s.hands,
      extrapolating,
      stale,
    };
  }

  private interpolate(a: PoseSnapshot, b: PoseSnapshot, t: number): SampledAvatarState {
    return {
      posMeters: [
        lerp(a.posMeters[0], b.posMeters[0], t),
        lerp(a.posMeters[1], b.posMeters[1], t),
        lerp(a.posMeters[2], b.posMeters[2], t),
      ],
      rotQuat: slerpQuat(a.rotQuat, b.rotQuat, t),
      face: this.buildFace(a, b, t),
      hands: {
        left: lerpHand(a.hands.left, b.hands.left, t, this.interpHands.left, this.interpJoints.left),
        right: lerpHand(a.hands.right, b.hands.right, t, this.interpHands.right, this.interpJoints.right),
      },
      extrapolating: false,
      stale: false,
    };
  }

  private buildFace(a: PoseSnapshot, b: PoseSnapshot | null, t: number): FaceFrame {
    const out = new Uint8Array(ARKIT52_COUNT);
    const hasFace = b ? b.hasFace || a.hasFace : a.hasFace;
    if (a.arkit52 && b && b.arkit52) {
      for (let i = 0; i < ARKIT52_COUNT; i++) {
        out[i] = Math.round(lerp(a.arkit52[i], b.arkit52[i], t));
      }
    } else if (b && b.arkit52) {
      out.set(b.arkit52);
    } else if (a.arkit52) {
      out.set(a.arkit52);
    }
    const eyeYaw = b ? lerp(a.eyeGazeDeg[0], b.eyeGazeDeg[0], t) : a.eyeGazeDeg[0];
    const eyePitch = b ? lerp(a.eyeGazeDeg[1], b.eyeGazeDeg[1], t) : a.eyeGazeDeg[1];
    const openness = b ? lerp(a.openness, b.openness, t) : a.openness;
    const dominant = b && t >= 0.5 ? b : a;
    return {
      arkit52: out,
      eyeGazeDeg: [eyeYaw, eyePitch],
      hasEyeGaze: dominant.hasEyeGaze,
      leftBlink: dominant.leftBlink,
      rightBlink: dominant.rightBlink,
      openness,
      rms: dominant.speaking ? 0.5 : 0,
      speaking: dominant.speaking,
      mediaTsMs: dominant.mediaTsMs,
      hasFace,
    };
  }
}
