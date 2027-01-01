import type * as THREE from 'three';
import type { FireworksShow } from './show.ts';

/** The show takes this long; the page knows it before the show's code is there. */
export const FIREWORKS_MS = 526_000;

/**
 * When the show of New Year's Eve 2026 starts by itself: 23:51:40 where the player who asked for it lives
 * (Chicago), so that the show's "2027" comes at their midnight. Every page open at that moment starts it, and
 * a page opened during it joins in where the show is by then. After that night this does nothing more.
 */
export const NEW_YEAR_SHOW_AT_MS = Date.UTC(2027, 0, 1, 5, 51, 40);

/** Their midnight, which the last seconds are counted down to. */
export const MIDNIGHT_MS = Date.UTC(2027, 0, 1, 6, 0, 0);

/** The countdown is this long. */
const COUNTDOWN_SEC = 30;

/** How long before the show a page waits for it: one that is opened days before is not meant. */
const WAITS_AT_MOST_MS = 24 * 3600 * 1000;

/**
 * How long it is until the show starts by itself: 0 during it, and null for a page at `nowMs` that does not
 * wait for it (too early, or the show is over).
 */
export function untilNewYearShow(nowMs: number): number | null {
  const ms = NEW_YEAR_SHOW_AT_MS - nowMs;
  return ms > -FIREWORKS_MS && ms <= WAITS_AT_MOST_MS ? Math.max(0, ms) : null;
}

/**
 * What the countdown says at `nowMs`: the seconds left in the last half minute before midnight, a greeting in
 * the second after it, and null at any other time. It goes by the clock of the computer, not by the show.
 */
export function countdownText(nowMs: number): string | null {
  const left = Math.ceil((MIDNIGHT_MS - nowMs) / 1000);
  if (left > COUNTDOWN_SEC || left < 0) return null;
  return left > 0 ? `Midnight in ${left}` : 'Happy New Year 2027!';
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
 * is seen best; every page does it for itself when the show starts, so nothing more is sent. `caption`: a line
 * in front of the player, for the countdown.
 */
export function createFireworks(scene: THREE.Scene, audio: () => AudioContext | null, tell: (on: boolean, elapsedMs: number) => void, changed: () => void, nightSky: () => void, caption: (text: string) => void): Fireworks {
  let startedAt: number | null = null;
  let show: FireworksShow | null = null;
  let loading: Promise<void> | null = null;
  const begin = (): void => {
    if (startedAt === null) return;
    const now = performance.now();
    show?.start(now - startedAt, now);
  };
  let said: string | null = null;
  const wait = untilNewYearShow(Date.now());
  if (wait !== null)
    setTimeout(() => {
      // Started already, by a player, an agent or the friend's page: that show goes on.
      if (startedAt !== null) return;
      const elapsedMs = Math.max(0, Date.now() - NEW_YEAR_SHOW_AT_MS);
      fireworks.set(true, elapsedMs);
      // The friend's page starts it too; should it not have this, it is told.
      tell(true, Math.round(elapsedMs));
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
      // Switched on while it runs (a second press, an agent's timer): it is not begun again.
      if (on && startedAt !== null) return;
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
      const text = countdownText(Date.now());
      if (text !== said) {
        said = text;
        if (text !== null) caption(text);
      }
      if (startedAt === null || !show) return;
      if (!show.update(nowMs)) {
        startedAt = null;
        changed();
      }
    },
  };
  return fireworks;
}
