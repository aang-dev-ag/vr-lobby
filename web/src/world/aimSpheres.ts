/**
 * The sphere round each thing in the room, in one flat list of numbers: which things a ray or a hand could meet is
 * asked several times a frame, and going through thousands of objects for it would take longer than the rest of the page's work.
 */
import type { Vec3Tuple } from '../protocol/packets.ts';

export interface SphereMember {
  /** Kept by `AimSpheres`: its place in the list. */
  slot: number;
}

const FIRST_CAPACITY = 64;
/** x, y, z and the radius. */
const STRIDE = 4;
/** Of a thing that nothing can meet. */
const NONE = -1;

export class AimSpheres<M extends SphereMember> {
  private readonly members: M[] = [];
  private data = new Float64Array(FIRST_CAPACITY * STRIDE);
  private readonly found: M[] = [];

  add(member: M): void {
    member.slot = this.members.length;
    this.members.push(member);
    if (this.members.length * STRIDE > this.data.length) {
      const old = this.data;
      this.data = new Float64Array(old.length * 2);
      this.data.set(old);
    }
    this.data.fill(0, member.slot * STRIDE, (member.slot + 1) * STRIDE);
    this.resize(member, NONE);
  }

  remove(member: M): void {
    const last = this.members.pop()!;
    if (last === member) return;
    const { slot } = member;
    this.data.copyWithin(slot * STRIDE, last.slot * STRIDE, (last.slot + 1) * STRIDE);
    this.members[slot] = last;
    last.slot = slot;
  }

  move({ slot }: M, x: number, y: number, z: number): void {
    const at = slot * STRIDE;
    this.data[at] = x;
    this.data[at + 1] = y;
    this.data[at + 2] = z;
  }

  /** A radius below 0: nothing meets it. */
  resize({ slot }: M, radius: number): void {
    this.data[slot * STRIDE + 3] = radius;
  }

  /** Those whose sphere the ray (unit `way`) meets. The list is used again by the next call of either kind. */
  along(from: Readonly<Vec3Tuple>, way: Readonly<Vec3Tuple>): readonly M[] {
    const { data, members, found } = this;
    const [fx, fy, fz] = from;
    const [wx, wy, wz] = way;
    found.length = 0;
    for (let i = 0, at = 0; i < members.length; i++, at += STRIDE) {
      const r = data[at + 3]!;
      const x = data[at]! - fx;
      const y = data[at + 1]! - fy;
      const z = data[at + 2]! - fz;
      const along = x * wx + y * wy + z * wz;
      if (r < 0 || along < -r || x * x + y * y + z * z - along * along > r * r) continue;
      found.push(members[i]!);
    }
    return found;
  }

  /** Those whose sphere comes within `reach` of the point. The list is used again by the next call of either kind. */
  near(point: Readonly<Vec3Tuple>, reach: number): readonly M[] {
    const { data, members, found } = this;
    const [px, py, pz] = point;
    found.length = 0;
    for (let i = 0, at = 0; i < members.length; i++, at += STRIDE) {
      const r = data[at + 3]!;
      if (r < 0) continue;
      const x = data[at]! - px;
      const y = data[at + 1]! - py;
      const z = data[at + 2]! - pz;
      if (x * x + y * y + z * z <= (r + reach) * (r + reach)) found.push(members[i]!);
    }
    return found;
  }
}
