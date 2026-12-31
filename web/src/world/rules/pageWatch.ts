/**
 * Tells a script that does not answer from a page, or a computer, that is slow itself. The watchdog
 * (scriptSet.ts) counts a script's silence only in time that this module vouches for:
 *
 * - **The page's own timer.** A look that comes much later than it was due means the page stood still
 *   (a long task, a paused tab, the computer asleep): that time is not counted, and is noted as a stall.
 * - **A control.** A sandbox with no script in it is asked along with the scripts, down the same path
 *   (frame, worker, message port). While it does not answer either, what is slow is the browser or the
 *   computer and not a script, and no time is counted. One that stays silent for `CONTROL_PATIENCE_MS`
 *   is given up, so that a broken control cannot keep a real endless loop running for ever.
 *
 * Free of the DOM, like the host: the sandbox and whether the page is hidden are handed in.
 */
import { buildWorkerSource } from './scriptSource.ts';
import type { PageStallInfo, Sandbox, SandboxFactory } from './types.ts';

/** How often the scripts are looked at. On a timer rather than per frame: a hidden page has no frames. */
export const WATCH_INTERVAL_MS = 500;
/** A look this much later than it was due: the page stood still. */
export const PAGE_STALL_MS = 1000;
/** A stall this long ago still explains a script that stops answering. */
export const STALL_RECENT_MS = 15_000;
/** A control that has not answered for this long, in time the page ran, is broken itself. */
export const CONTROL_PATIENCE_MS = 30_000;
const KEPT_STALLS = 8;

interface Stall {
  atMs: number;
  ms: number;
  what: PageStallInfo['what'];
}

export interface Look {
  /** Time since the last look that counts against a script that has not answered. */
  creditMs: number;
  /** The same by the page's timer alone: for what does not depend on a sandbox answering. */
  timerMs: number;
}

export interface PageWatch {
  /** Once per `WATCH_INTERVAL_MS`, before the scripts are looked at. */
  look(nowMs: number): Look;
  /** The longest stall of the last `STALL_RECENT_MS`, or one that is going on. */
  recent(nowMs: number): Stall | null;
  list(nowMs: number): PageStallInfo[];
  /** Nothing is watched any more: the next look starts anew, and the control goes. */
  rest(): void;
}

export function createPageWatch(opts: { createControl?: SandboxFactory | undefined; hidden?: (() => boolean) | undefined }): PageWatch {
  const stalls: Stall[] = [];
  let lastMs = -1;
  let control: Sandbox | null = null;
  let controlGivenUp = false;
  /** The question the control has yet to answer, and for how long, by the page's timer, it has not. */
  let asked: string | null = null;
  let silentMs = 0;
  let nextKey = 1;

  function note(atMs: number, ms: number, what: Stall['what']): void {
    stalls.push({ atMs, ms, what });
    if (stalls.length > KEPT_STALLS) stalls.shift();
  }

  function endControl(): void {
    control?.close();
    control = null;
    asked = null;
    silentMs = 0;
  }

  function giveUp(nowMs: number): void {
    if (silentMs > 0) note(nowMs, silentMs, 'sandbox');
    endControl();
    controlGivenUp = true;
  }

  function startControl(): void {
    if (control || controlGivenUp || !opts.createControl) return;
    try {
      control = opts.createControl(buildWorkerSource(''), {
        message(text) {
          let m: { t?: unknown; k?: unknown } | null = null;
          try {
            m = JSON.parse(text) as { t?: unknown; k?: unknown } | null;
          } catch {
            return;
          }
          if (m?.t === 'pong' && asked !== null && m.k === asked) asked = null;
        },
        failed: () => giveUp(lastMs),
      });
    } catch {
      controlGivenUp = true;
    }
  }

  /** False while the control owes an answer. */
  function controlAnswers(nowMs: number, timerMs: number): boolean {
    startControl();
    if (!control) return true;
    if (asked !== null) {
      silentMs += timerMs;
      if (silentMs >= CONTROL_PATIENCE_MS) giveUp(nowMs);
      return !control;
    }
    // More than one look went by before it answered: the sandboxes were slow, whatever the page did.
    if (silentMs > WATCH_INTERVAL_MS) note(nowMs, silentMs, 'sandbox');
    silentMs = 0;
    asked = `c${nextKey++}`;
    control.post(JSON.stringify({ t: 'ping', k: asked }));
    return true;
  }

  return {
    look(nowMs) {
      const gapMs = lastMs < 0 ? WATCH_INTERVAL_MS : Math.max(0, nowMs - lastMs);
      lastMs = nowMs;
      const lateMs = gapMs - WATCH_INTERVAL_MS;
      // A hidden page's timers are slowed by the browser, down to one a minute: that is no stall, and
      // each look still counts, so that an endless loop ends there too.
      const stalled = lateMs >= PAGE_STALL_MS && opts.hidden?.() !== true;
      if (stalled) note(nowMs, lateMs, 'page');
      const timerMs = stalled ? 0 : Math.min(gapMs, WATCH_INTERVAL_MS);
      return { timerMs, creditMs: controlAnswers(nowMs, timerMs) ? timerMs : 0 };
    },

    recent(nowMs) {
      let worst: Stall | null = silentMs > WATCH_INTERVAL_MS ? { atMs: nowMs, ms: silentMs, what: 'sandbox' } : null;
      for (const stall of stalls) {
        if (nowMs - stall.atMs <= STALL_RECENT_MS && (!worst || stall.ms > worst.ms)) worst = stall;
      }
      return worst;
    },

    list: (nowMs) => stalls.map(({ atMs, ms, what }) => ({ ago_s: round((nowMs - atMs) / 1000), for_s: round(ms / 1000), what })),

    rest() {
      lastMs = -1;
      endControl();
    },
  };
}

const round = (v: number): number => Math.round(v * 10) / 10;

/** "the page stood still for 3.2 s", for a log, a reason or a caption. */
export function describeStall({ ms, what }: { ms: number; what: PageStallInfo['what'] }): string {
  const seconds = `${round(ms / 1000)} s`;
  return what === 'page' ? `the page itself stood still for ${seconds}` : `the browser's sandboxes, an empty one too, did not answer for ${seconds}`;
}
