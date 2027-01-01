/**
 * The page's time as its frames show it. `performance.now()` read inside a frame is late by however
 * long the page was busy before it got there, a few milliseconds more in one frame than in the
 * next; what is placed by it jitters on the screen by that much. This clock goes on by the time
 * between frames, and is only led gently towards the page's own, which packets are stamped with.
 */

/** The part of what it is off by that each frame takes back. */
const FOLLOW = 0.05;
/** Further off than this it is set: frames stopped for a while, or a slow one was cut short. */
const SET_MS = 50;

export class FrameClock {
  private ms = -Infinity;

  /** The time of this frame, `dtSec` after the last one; `nowMs` is the page's clock. Never goes back, unless that does. */
  advance(dtSec: number, nowMs: number): number {
    const next = this.ms + dtSec * 1000;
    const off = nowMs - next;
    this.ms = Math.abs(off) <= SET_MS ? Math.max(this.ms, next + off * FOLLOW) : nowMs;
    return this.ms;
  }
}
