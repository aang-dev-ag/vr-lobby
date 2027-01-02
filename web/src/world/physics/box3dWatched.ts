/**
 * Box3D on the page's thread, for as long as the room is light: nothing is faster for a few things, and what is
 * thrown or hit shows in the same frame. Once it takes too much of the frame, the room goes on in
 * a thread of its own (`box3dDetached.ts`), and comes back here when it has calmed down. The runtime moves
 * the bodies over, as it does between two engines (`moveOn`).
 */
import type { PhysicsBackend, PhysicsConfig } from '../types.ts';
import { Box3dBackend, loadBox3d } from './box3dBackend.ts';
import type { Native } from './box3d/native.ts';
import { startDetached } from './box3dDetached.ts';

/** More than this per frame, on average over about a dozen, is too much. All the page's work is to stay within 1.5 ms. */
const HEAVY_MS = 1.5;
const WEIGHT = 1 / 12;
/** One frame like this is enough. */
const TOO_HEAVY_MS = 5;
/** When no thread could be started, it is tried again after this long. */
const RETRY_MS = 60_000;

let triedAt = -Infinity;

/** One step says little where the clock is coarse or the page was busy, hence the average. */
export class Watched extends Box3dBackend {
  private config: PhysicsConfig;
  private averageMs = 0;
  private starting = false;
  private ended = false;
  private next: PhysicsBackend | null = null;

  constructor(native: Native, config: PhysicsConfig) {
    super(native, config);
    this.config = config;
  }

  override configure(config: PhysicsConfig): void {
    super.configure(config);
    this.config = config;
  }

  override step(dtSec: number): void {
    const from = performance.now();
    super.step(dtSec);
    const tookMs = performance.now() - from;
    this.averageMs += (tookMs - this.averageMs) * WEIGHT;
    if ((this.averageMs > HEAVY_MS || tookMs > TOO_HEAVY_MS) && !this.starting) this.leave();
  }

  moveOn(): PhysicsBackend | null {
    const { next } = this;
    this.next = null;
    return next;
  }

  override dispose(): void {
    super.dispose();
    this.ended = true;
    this.next?.dispose();
    this.next = null;
  }

  private leave(): void {
    if (typeof Worker === 'undefined' || performance.now() - triedAt < RETRY_MS) return;
    this.starting = true;
    const { native } = this;
    startDetached(this.config, (config, failed) => {
      if (failed) triedAt = performance.now();
      return new Watched(native, config);
    }).then(
      (detached) => {
        if (this.ended) detached.dispose();
        else this.next = detached;
      },
      (err: unknown) => {
        triedAt = performance.now();
        this.starting = false;
        console.warn('Physics stays on the page\'s thread:', err);
      },
    );
  }
}

export async function createBox3dBackend(config: PhysicsConfig): Promise<PhysicsBackend> {
  return new Watched(await loadBox3d(), config);
}
