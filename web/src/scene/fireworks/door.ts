import type * as THREE from 'three';
import type { FireworksShow } from './show.ts';

/** The show takes this long; the page knows it before the show's code is there. */
export const FIREWORKS_MS = 526_000;

/**
 * When the room turns to the night sky by itself for the show of New Year's Eve 2026: 23:51:40 where the player
 * who asked for it lives (Chicago), which lets the show's "2027" come at their midnight. A page open at that
 * moment does it, each for itself; after it, this does nothing more.
 */
export const NIGHT_SKY_AT_MS = Date.UTC(2027, 0, 1, 5, 51, 40);

/** How long before that moment a page waits for it: one that is opened days before is not meant. */
const WAITS_AT_MOST_MS = 24 * 3600 * 1000;

/** How long it is until the room turns to the night sky by itself; null when a page at `nowMs` does not wait for it. */
export function untilNightSky(nowMs: number): number | null {
  const ms = NIGHT_SKY_AT_MS - nowMs;
  return ms > 0 && ms <= WAITS_AT_MOST_MS ? ms : null;
}

export interface Fireworks {
  /** The show is running, or about to. */
  readonly on: boolean;
  /** How far into the show it is. */
  elapsedMs(nowMs?: number): number;
  /** Starts it `elapsedMs` into the show, or ends it. */
  set(on: boolean, elapsedMs?: number): void;
  /** This player starts or ends it: for the friend too. */
  choose(on: boolean): void;
  /** The friend's page says it started (and how far in it is) or ended. */
  receive(on: boolean, elapsedMs: number): void;
  /** The friend came in: during the show they are told how far it is, and see the rest. */
  greet(): void;
  /** Every frame. */
  update(nowMs: number): void;
}

/**
 * The fireworks show, as the page holds it: whether it runs and since when. The show itself is fetched when it
 * is first started, as the entry chunk has no room for it. `tell`: says it to the friend's page. `changed`: it
 * started or ended without this player doing it. `nightSky`: shows the darkest background, against which the show
 * is seen best; every page does it for itself when the show starts, so nothing more is sent.
 */
export function createFireworks(scene: THREE.Scene, audio: () => AudioContext | null, tell: (on: boolean, elapsedMs: number) => void, changed: () => void, nightSky: () => void): Fireworks {
  let startedAt: number | null = null;
  let show: FireworksShow | null = null;
  let loading: Promise<void> | null = null;
  const begin = (): void => {
    if (startedAt === null) return;
    const now = performance.now();
    show?.start(now - startedAt, now);
  };
  const wait = untilNightSky(Date.now());
  if (wait !== null)
    setTimeout(() => {
      nightSky();
      changed();
    }, wait);
  const fireworks: Fireworks = {
    get on() {
      return startedAt !== null;
    },
    elapsedMs: (nowMs = performance.now()) => (startedAt === null ? 0 : nowMs - startedAt),
    set(on, elapsedMs = 0) {
      if (!on || elapsedMs >= FIREWORKS_MS) {
        startedAt = null;
        show?.stop();
        return;
      }
      startedAt = performance.now() - Math.max(0, elapsedMs);
      nightSky();
      if (show) begin();
      else
        loading ??= import('./show.ts').then((m) => {
          show = new m.FireworksShow(scene, audio);
          begin();
        });
    },
    choose(on) {
      fireworks.set(on);
      tell(on, 0);
    },
    receive(on, elapsedMs) {
      // Both may start it at once: what runs here already, at about that moment, is left as it is.
      if (on === fireworks.on && (!on || Math.abs(fireworks.elapsedMs() - elapsedMs) <= 1500)) return;
      fireworks.set(on, elapsedMs);
      changed();
    },
    greet() {
      if (startedAt !== null) tell(true, Math.round(fireworks.elapsedMs()));
    },
    update(nowMs) {
      if (startedAt === null || !show) return;
      if (!show.update(nowMs)) {
        startedAt = null;
        changed();
      }
    },
  };
  return fireworks;
}
