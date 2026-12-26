import {
  normalizeQuat,
  type LobbyLayout,
  type QuatTuple,
  type Vec3Tuple,
} from '../protocol/packets.ts';

export const SHARED_EYE_HEIGHT_M = 1.5;
export const HORIZONTAL_SOFT_CLAMP_M = 1.0;
export const VERTICAL_SOFT_CLAMP_M = 0.45;

export interface SeatAnchor {
  seatIndex: number;
  position: Vec3Tuple;
  /** Yaw in radians around +Y (0 faces -Z toward shared screen at z = 0). */
  yawRad: number;
}

export interface NeutralOrigin {
  position: Vec3Tuple;
  yawRad: number;
}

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

function mulQuat(a: Readonly<QuatTuple>, b: Readonly<QuatTuple>): QuatTuple {
  return normalizeQuat([
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ]);
}

function rotateY(v: Readonly<Vec3Tuple>, yawRad: number): Vec3Tuple {
  const c = Math.cos(yawRad);
  const s = Math.sin(yawRad);
  return [c * v[0] + s * v[2], v[1], -s * v[0] + c * v[2]];
}

/**
 * Smooth tanh soft-clamp keeping real-world steps natural near the seat while
 * guaranteeing users stay within their personal bubble (~1.0 m horizontal, ±0.45 m vertical).
 */
export function softClampDelta(delta: Readonly<Vec3Tuple>): Vec3Tuple {
  const rHoriz = Math.hypot(delta[0], delta[2]);
  let sx = delta[0];
  let sz = delta[2];
  if (rHoriz > 1e-6) {
    const clampedR = HORIZONTAL_SOFT_CLAMP_M * Math.tanh(rHoriz / HORIZONTAL_SOFT_CLAMP_M);
    const scale = clampedR / rHoriz;
    sx *= scale;
    sz *= scale;
  }
  const sy = VERTICAL_SOFT_CLAMP_M * Math.tanh(delta[1] / VERTICAL_SOFT_CLAMP_M);
  return [sx, sy, sz];
}

export class SpatialTemplate {
  private origin: NeutralOrigin | null = null;
  layout: LobbyLayout;

  constructor(layout: LobbyLayout = 'co-watch') {
    this.layout = layout;
  }

  setLayout(layout: LobbyLayout): void {
    this.layout = layout;
  }

  recenter(headPos: Readonly<Vec3Tuple>, headQuat: Readonly<QuatTuple>): NeutralOrigin {
    this.origin = {
      position: [headPos[0], headPos[1], headPos[2]],
      yawRad: yawFromQuat(headQuat),
    };
    return this.origin;
  }

  clearOrigin(): void {
    this.origin = null;
  }

  /**
   * Computes seat-relative local 6DoF delta (clamped) from a raw tracking head pose.
   */
  toLocalDelta(headPos: Readonly<Vec3Tuple>, headQuat: Readonly<QuatTuple>): {
    deltaPos: Vec3Tuple;
    deltaRot: QuatTuple;
  } {
    if (!this.origin) {
      this.recenter(headPos, headQuat);
    }
    const o = this.origin!;
    const rawPos: Vec3Tuple = [
      headPos[0] - o.position[0],
      headPos[1] - o.position[1],
      headPos[2] - o.position[2],
    ];
    const localPos = softClampDelta(rotateY(rawPos, -o.yawRad));
    const localRot = mulQuat(quatFromYaw(-o.yawRad), headQuat);
    return { deltaPos: localPos, deltaRot: localRot };
  }

  /**
   * Maps a clamped seat-relative local delta into shared lobby world coordinates.
   */
  toWorldPose(seatIndex: number, deltaPos: Readonly<Vec3Tuple>, deltaRot: Readonly<QuatTuple>): {
    position: Vec3Tuple;
    quaternion: QuatTuple;
  } {
    const seat = getSeatAnchor(this.layout, seatIndex);
    const clamped = softClampDelta(deltaPos);
    const rotated = rotateY(clamped, seat.yawRad);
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
