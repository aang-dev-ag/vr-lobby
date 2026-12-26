import {
  normalizeQuat,
  type LobbyLayout,
  type QuatTuple,
  type Vec3Tuple,
} from '../protocol/packets.ts';

export const SHARED_EYE_HEIGHT_M = 1.5;
/** Joystick locomotion keeps the play-space rig within this horizontal radius of its seat. */
export const ARENA_RADIUS_M = 8;

export interface SeatAnchor {
  seatIndex: number;
  position: Vec3Tuple;
  /** Yaw in radians around +Y (0 faces -Z toward shared screen at z = 0). */
  yawRad: number;
}

/**
 * Rigid yaw + translation transform. Used seat-locally for the player's rig: it maps raw
 * tracking-space coordinates (WebXR reference space, or the flatscreen camera's parent frame)
 * into the seat's frame, so `seat ∘ rig ∘ trackedPose` is the world pose.
 */
export interface RigPose {
  position: Vec3Tuple;
  yawRad: number;
}

export const IDENTITY_RIG: Readonly<RigPose> = { position: [0, 0, 0], yawRad: 0 };

/**
 * 2-person SpatialTemplate matching Apple visionOS GroupActivities geometry:
 * shared screen at world origin (0, SHARED_EYE_HEIGHT_M, 0) facing +Z,
 * seats arranged ergonomically in front of it.
 */
const LAYOUT_SEATS: Record<LobbyLayout, readonly SeatAnchor[]> = {
  'co-watch': [
    { seatIndex: 0, position: [-0.62, SHARED_EYE_HEIGHT_M, 1.95], yawRad: -0.14 },
    { seatIndex: 1, position: [0.62, SHARED_EYE_HEIGHT_M, 1.95], yawRad: 0.14 },
  ],
  conversational: [
    { seatIndex: 0, position: [-0.78, SHARED_EYE_HEIGHT_M, 1.72], yawRad: -0.68 },
    { seatIndex: 1, position: [0.78, SHARED_EYE_HEIGHT_M, 1.72], yawRad: 0.68 },
  ],
};

export function getSeatAnchor(layout: LobbyLayout, seatIndex: number): SeatAnchor {
  const seats = LAYOUT_SEATS[layout];
  return seats[Math.max(0, Math.min(seats.length - 1, seatIndex))];
}

export function getAllSeats(layout: LobbyLayout): readonly SeatAnchor[] {
  return LAYOUT_SEATS[layout];
}

export function yawFromQuat(q: Readonly<QuatTuple>): number {
  const [x, y, z, w] = normalizeQuat(q);
  // Forward vector is (0, 0, -1) rotated by q.
  const fx = -2 * (x * z + w * y);
  const fz = -(1 - 2 * (x * x + y * y));
  return Math.atan2(-fx, -fz);
}

export function quatFromYaw(yawRad: number): QuatTuple {
  const half = yawRad * 0.5;
  return [0, Math.sin(half), 0, Math.cos(half)];
}

export function mulQuat(a: Readonly<QuatTuple>, b: Readonly<QuatTuple>): QuatTuple {
  return normalizeQuat([
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ]);
}

export function rotateY(v: Readonly<Vec3Tuple>, yawRad: number): Vec3Tuple {
  const c = Math.cos(yawRad);
  const s = Math.sin(yawRad);
  return [c * v[0] + s * v[2], v[1], -s * v[0] + c * v[2]];
}

/** Applies a rig transform to a point. */
export function applyRigToPoint(rig: Readonly<RigPose>, p: Readonly<Vec3Tuple>): Vec3Tuple {
  const r = rotateY(p, rig.yawRad);
  return [r[0] + rig.position[0], r[1] + rig.position[1], r[2] + rig.position[2]];
}

/** Applies a rig transform to an orientation. */
export function applyRigToQuat(rig: Readonly<RigPose>, q: Readonly<QuatTuple>): QuatTuple {
  return mulQuat(quatFromYaw(rig.yawRad), q);
}

/**
 * Rig that puts a tracked head pose exactly on the seat anchor, facing the seat's forward:
 * the inverse of the head's (position, yaw) transform. This is what keeps the player inside
 * their own seat ring no matter where they physically stand in the play space.
 */
export function recenterRig(headPos: Readonly<Vec3Tuple>, headYawRad: number): RigPose {
  const inv = rotateY(headPos, -headYawRad);
  return { position: [-inv[0], -inv[1], -inv[2]], yawRad: -headYawRad };
}

/** Translates the rig by a seat-local offset, keeping it inside the arena. */
export function moveRig(rig: Readonly<RigPose>, delta: Readonly<Vec3Tuple>): RigPose {
  let x = rig.position[0] + delta[0];
  let z = rig.position[2] + delta[2];
  const r = Math.hypot(x, z);
  if (r > ARENA_RADIUS_M) {
    x *= ARENA_RADIUS_M / r;
    z *= ARENA_RADIUS_M / r;
  }
  return { position: [x, rig.position[1] + delta[1], z], yawRad: rig.yawRad };
}

/** Rotates the rig by `angleRad` about a vertical axis through a seat-local pivot (the head). */
export function turnRigAround(rig: Readonly<RigPose>, pivot: Readonly<Vec3Tuple>, angleRad: number): RigPose {
  const rel: Vec3Tuple = [rig.position[0] - pivot[0], 0, rig.position[2] - pivot[2]];
  const r = rotateY(rel, angleRad);
  return {
    position: [r[0] + pivot[0], rig.position[1], r[2] + pivot[2]],
    yawRad: rig.yawRad + angleRad,
  };
}

/** World-space rig transform for a seat: `seat ∘ rig`. */
export function rigToWorld(seat: Readonly<SeatAnchor>, rig: Readonly<RigPose>): RigPose {
  const r = rotateY(rig.position, seat.yawRad);
  return {
    position: [seat.position[0] + r[0], seat.position[1] + r[1], seat.position[2] + r[2]],
    yawRad: seat.yawRad + rig.yawRad,
  };
}

export class SpatialTemplate {
  layout: LobbyLayout;

  constructor(layout: LobbyLayout = 'co-watch') {
    this.layout = layout;
  }

  setLayout(layout: LobbyLayout): void {
    this.layout = layout;
  }

  /** Maps a seat-relative pose (as carried on the wire) into shared lobby world coordinates. */
  toWorldPose(seatIndex: number, deltaPos: Readonly<Vec3Tuple>, deltaRot: Readonly<QuatTuple>): {
    position: Vec3Tuple;
    quaternion: QuatTuple;
  } {
    const seat = getSeatAnchor(this.layout, seatIndex);
    const rotated = rotateY(deltaPos, seat.yawRad);
    return {
      position: [
        seat.position[0] + rotated[0],
        seat.position[1] + rotated[1],
        seat.position[2] + rotated[2],
      ],
      quaternion: mulQuat(quatFromYaw(seat.yawRad), deltaRot),
    };
  }
}
