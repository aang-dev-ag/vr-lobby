/** The bodies of the simple solver (simpleBackend.ts) that touch or are about to, two by two, from substep to substep. */
import type { PhysicsContact } from '../types.ts';
import type { SimBody } from './simpleBody.ts';
import { MAX_POINTS } from './simpleCollision.ts';

/** A pair must be apart this long before touching again counts as a new contact. */
const CONTACT_GRACE_TICKS = 12;
const PAIR_KEY_STRIDE = 2 ** 26;

/** One contact point, with everything the solver needs about it. */
export class Point {
  rax = 0;
  ray = 0;
  raz = 0;
  rbx = 0;
  rby = 0;
  rbz = 0;
  gap = 0;
  /** Approach speed before the substep; negative is approaching. */
  approach = 0;
  normalMass = 0;
  mass1 = 0;
  mass2 = 0;
  jn = 0;
  j1 = 0;
  j2 = 0;
  peak = 0;
}

export class Pair {
  a!: SimBody;
  b!: SimBody;
  key = 0;
  sensor = false;
  /** From a to b. */
  nx = 0;
  ny = 1;
  nz = 0;
  t1x = 1;
  t1y = 0;
  t1z = 0;
  t2x = 0;
  t2y = 0;
  t2z = 1;
  points: Point[] = Array.from({ length: MAX_POINTS }, () => new Point());
  count = 0;
  /** Last substep's points, to start this one's solve from. */
  oldPoints: Point[] = Array.from({ length: MAX_POINTS }, () => new Point());
  oldCount = 0;
  restitution = 0;
  friction = 0;
  touching = false;
  lastTouch = 0;
  /** Substep it was last solved in; older impulses say nothing about the next one. */
  lastSolved = 0;
}

/** All pairs there are. Dropped ones are used again, so that touching things make no garbage. */
export class PairStore {
  private readonly byKey = new Map<number, Pair>();
  private readonly list: Pair[] = [];
  private readonly pool: Pair[] = [];

  /** The pair of these two, made if they have none. */
  of(a: SimBody, b: SimBody, tick: number): Pair {
    const key = a.index * PAIR_KEY_STRIDE + b.index;
    let pair = this.byKey.get(key);
    if (!pair) {
      pair = this.pool.pop() ?? new Pair();
      pair.a = a;
      pair.b = b;
      pair.key = key;
      pair.count = pair.oldCount = 0;
      pair.touching = false;
      pair.lastTouch = tick;
      this.byKey.set(key, pair);
      this.list.push(pair);
    }
    pair.sensor = a.sensor || b.sensor;
    return pair;
  }

  /** Wakes whatever is in a pair with the body. */
  wakeNeighbours(body: SimBody): void {
    for (const pair of this.list) {
      if (pair.a === body) pair.b.wake();
      else if (pair.b === body) pair.a.wake();
    }
  }

  /** Drops every pair of a body that is being removed. */
  forget(body: SimBody): void {
    for (let i = this.list.length - 1; i >= 0; i--) {
      if (this.list[i].a === body || this.list[i].b === body) this.drop(i);
    }
  }

  /** Drops the pairs that are apart, and reports the sensors that were left. */
  expire(tick: number, contacts: PhysicsContact[]): void {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const pair = this.list[i];
      if (!pair.a.active && !pair.b.active) continue;
      if (pair.sensor) {
        if (pair.lastTouch === tick) continue;
        contacts.push({ kind: 'leave', a: pair.a.id, b: pair.b.id });
        this.drop(i);
      } else if (tick - pair.lastTouch > CONTACT_GRACE_TICKS) {
        this.drop(i);
      }
    }
  }

  clear(): void {
    this.byKey.clear();
    this.list.length = 0;
    this.pool.length = 0;
  }

  private drop(i: number): void {
    const { list } = this;
    const pair = list[i];
    this.byKey.delete(pair.key);
    list[i] = list[list.length - 1];
    list.length--;
    this.pool.push(pair);
  }
}
