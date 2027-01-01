/**
 * The page's side of the neural face: the frames the worker sends, read back a little behind the
 * microphone, so that a frame is there by the time it is shown. No browser API in here.
 */
import { ARKIT52_COUNT } from '../../protocol/arkit52.ts';

export interface FaceSegment {
  /** When the first frame was said, on the page's clock (`performance.timeOrigin + performance.now()`). */
  t0Ms: number;
  /** The time from one frame to the next. */
  stepMs: number;
  count: number;
  /** `count` times 52 weights 0..1, in the order of the wire. */
  values: Float32Array;
}

const endOf = (s: FaceSegment): number => s.t0Ms + (s.count - 1) * s.stepMs;

function read(s: FaceSegment, tMs: number, out: Float32Array): void {
  const at = Math.min(Math.max((tMs - s.t0Ms) / s.stepMs, 0), s.count - 1);
  const i = Math.min(Math.floor(at), Math.max(0, s.count - 2));
  const f = s.count > 1 ? at - i : 0;
  const a = i * ARKIT52_COUNT;
  const b = Math.min(i + 1, s.count - 1) * ARKIT52_COUNT;
  for (let c = 0; c < ARKIT52_COUNT; c++) out[c] = s.values[a + c] + (s.values[b + c] - s.values[a + c]) * f;
}

export type TimelineRead = 'fresh' | 'held' | 'stale';

/**
 * The newest runs of the model. Each run redoes the last frames of the one before it, with more of
 * what followed in its ears; where two runs have the same moment, the older is faded into the newer.
 */
export class FaceTimeline {
  private newest: FaceSegment | null = null;
  private previous: FaceSegment | null = null;
  private readonly older = new Float32Array(ARKIT52_COUNT);

  constructor(
    /** How long the last frame is kept showing when the next run is late. */
    private readonly holdMs = 120,
  ) {}

  push(segment: FaceSegment): void {
    if (segment.count <= 0) return;
    // A run that ends before the newest one adds nothing.
    if (this.newest && endOf(segment) <= endOf(this.newest)) return;
    this.previous = this.newest;
    this.newest = segment;
  }

  /** The time of the last frame there is; -Infinity while there is none. */
  get endMs(): number {
    return this.newest ? endOf(this.newest) : -Infinity;
  }

  clear(): void {
    this.newest = null;
    this.previous = null;
  }

  /**
   * The face at `tMs` into `out`. `held`: the last frame, because the next run is late. `stale`:
   * nothing recent enough, `out` is left as it was.
   */
  sample(tMs: number, out: Float32Array): TimelineRead {
    const { newest, previous } = this;
    if (!newest) return 'stale';
    const end = endOf(newest);
    if (tMs > end + this.holdMs) return 'stale';
    if (tMs < newest.t0Ms) {
      // Before the newest run begins, the one before it has the moment, if it is not too old.
      if (previous && tMs >= previous.t0Ms - previous.stepMs) {
        read(previous, tMs, out);
        return 'fresh';
      }
      if (newest.t0Ms - tMs > this.holdMs) return 'stale';
    }
    read(newest, tMs, out);
    if (previous) {
      const overlap = endOf(previous) - newest.t0Ms;
      if (overlap > 0 && tMs < newest.t0Ms + overlap) {
        const fade = Math.max(0, (tMs - newest.t0Ms) / overlap);
        read(previous, tMs, this.older);
        for (let c = 0; c < ARKIT52_COUNT; c++) out[c] = this.older[c] + (out[c] - this.older[c]) * fade;
      }
    }
    return tMs > end ? 'held' : 'fresh';
  }
}

/**
 * How far behind the microphone the face is read. A frame can be shown once the run that has it has
 * arrived; the worst case is a frame just past the end of the run before, which waits a whole hop
 * and then for the model. So: the lag of the newest runs (their last frame's age on arrival), a hop
 * and a margin. It follows a slower model up at once and comes back down slowly.
 */
export class PlayoutDelay {
  private lags: number[] = [];
  private current: number;

  constructor(
    private readonly hopMs: number,
    private readonly marginMs = 12,
    startMs = 260,
    private readonly remember = 24,
  ) {
    this.current = startMs;
  }

  /** A run arrived at `arrivedMs` whose last frame was said at `lastFrameMs`. */
  arrived(lastFrameMs: number, arrivedMs: number): void {
    this.lags.push(arrivedMs - lastFrameMs);
    if (this.lags.length > this.remember) this.lags.shift();
  }

  get wantedMs(): number {
    if (this.lags.length === 0) return this.current;
    return Math.max(...this.lags) + this.hopMs + this.marginMs;
  }

  /** The delay to read at now; `dtMs` since the last call. */
  step(dtMs: number): number {
    const wanted = this.wantedMs;
    if (wanted > this.current) this.current = wanted;
    // Coming down, time on the face runs at most 6% faster than the clock: not seen.
    else this.current = Math.max(wanted, this.current - dtMs * 0.06);
    return this.current;
  }

  reset(): void {
    this.lags = [];
  }
}
