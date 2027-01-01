import { describe, expect, it } from 'vitest';
import { FIREWORKS_MS, MIDNIGHTS_MS, NEW_YEAR_SHOWS_AT_MS, countdownText, untilNewYearShow } from './door.ts';
import { ACTS, buildProgram } from './program.ts';
import { placeAt, rocket, seeded, type SparkSink } from './shells.ts';
import { POOL } from './sparks.ts';

/** Counts sparks and keeps when each is born and gone. */
function counting(): SparkSink & { born: number[]; gone: number[]; rows: number[][] } {
  const born: number[] = [];
  const gone: number[] = [];
  const rows: number[][] = [];
  return {
    born,
    gone,
    rows,
    put(...row) {
      rows.push(row);
      born.push(row[6]!);
      gone.push(row[6]! + row[7]!);
    },
  };
}

describe('the fireworks show', () => {
  const program = buildProgram();

  it('lasts about five minutes, as long as the page says', () => {
    expect(program.seconds).toBeGreaterThanOrEqual(4.5 * 60);
    expect(program.seconds).toBeLessThanOrEqual(5.5 * 60);
    expect(program.seconds * 1000).toBe(FIREWORKS_MS);
    expect(program.events.at(-1)!.t).toBeLessThan(program.seconds);
  });

  it('is the same show on both pages', () => {
    const other = buildProgram();
    expect(other.events.map((e) => [e.t, e.seed])).toEqual(program.events.map((e) => [e.t, e.seed]));
    const a = counting();
    const b = counting();
    program.events[40]!.fire(a, seeded(program.events[40]!.seed));
    other.events[40]!.fire(b, seeded(other.events[40]!.seed));
    expect(a.rows).toEqual(b.rows);
  });

  it('gets busier towards the end, and the finale is the busiest', () => {
    const perSec = (from: number, to: number): number => program.events.filter((e) => e.t >= from && e.t < to).length / (to - from);
    const finale = perSec(ACTS.finale, ACTS.midnight);
    for (const [from, to] of [[ACTS.whistles, ACTS.colour], [ACTS.colour, ACTS.spins], [ACTS.spins, ACTS.gold], [ACTS.gold, ACTS.crescendo], [ACTS.crescendo, ACTS.hush]] as const) {
      expect(finale).toBeGreaterThan(perSec(from, to));
    }
    expect(perSec(ACTS.crescendo, ACTS.hush)).toBeGreaterThan(perSec(ACTS.whistles, ACTS.colour));
    expect(perSec(ACTS.midnight - 12, ACTS.midnight - 3)).toBeGreaterThan(perSec(ACTS.finale, ACTS.finale + 10));
  });

  it('whistles: screamers and whistling shells are in every part before the finale, and many in all', () => {
    const whistles = program.events.flatMap((e) => e.cues.filter((cue) => cue.kind === 'whistle'));
    expect(whistles.length).toBeGreaterThan(100);
    for (const [from, to] of [[ACTS.opening, ACTS.whistles], [ACTS.whistles, ACTS.colour], [ACTS.colour, ACTS.spins], [ACTS.spins, ACTS.gold], [ACTS.gold, ACTS.crescendo], [ACTS.crescendo, ACTS.hush], [ACTS.finale, ACTS.midnight]] as const) {
      expect(whistles.some((cue) => cue.t >= from && cue.t < to)).toBe(true);
    }
  });

  it('never writes over a spark that is still to be seen, and every spark is fired before it shows', () => {
    const sink = counting();
    const firedAt: number[] = [];
    for (const event of program.events) {
      const before = sink.born.length;
      event.fire(sink, seeded(event.seed));
      for (let i = before; i < sink.born.length; i++) firedAt.push(event.t);
    }
    // Counted, and asserted once: an assertion for each of several hundred thousand sparks takes too long.
    let early = 0;
    let endless = 0;
    let writtenOver = 0;
    for (let i = 0; i < sink.born.length; i++) {
      if (sink.born[i]! < firedAt[i]!) early += 1;
      if (!Number.isFinite(sink.gone[i])) endless += 1;
      // The spark that takes this one's place in the pool is written when it has gone out.
      const over = i + POOL;
      if (over < firedAt.length && firedAt[over]! <= sink.gone[i]!) writtenOver += 1;
    }
    expect({ early, endless, writtenOver }).toEqual({ early: 0, endless: 0, writtenOver: 0 });
    expect(sink.born.length).toBeGreaterThan(100_000);
  });

  it('brings a shell to where it bursts', () => {
    const sink = counting();
    rocket(sink, seeded(1), 20, 5, [30, 100, -160]);
    const head = sink.rows[0]!;
    const at = placeAt([0, 0, 0], head.slice(0, 3), head.slice(3, 6), head[8]!, head[9]!, 20 - head[6]!);
    expect(at[0]).toBeCloseTo(30, 3);
    expect(at[1]).toBeCloseTo(100, 3);
  });

  it('starts by itself for each of the two midnights, and a page opened during a show joins in', () => {
    const chicago = (ms: number): string => new Date(ms).toLocaleString('en-US', { timeZone: 'America/Chicago', hour12: false });
    expect(NEW_YEAR_SHOWS_AT_MS.map(chicago)).toEqual(['12/31/2026, 22:55:20', '12/31/2026, 23:55:20']);
    expect(chicago(MIDNIGHTS_MS[0]!)).toBe('12/31/2026, 23:00:00');
    NEW_YEAR_SHOWS_AT_MS.forEach((at, i) => {
      expect(untilNewYearShow(at - 60_000, at)).toBe(60_000);
      expect(untilNewYearShow(at, at)).toBe(0);
      expect(untilNewYearShow(at + 200_000, at)).toBe(0);
      expect(untilNewYearShow(at + FIREWORKS_MS, at)).toBeNull();
      expect(untilNewYearShow(at - 25 * 3600 * 1000, at)).toBeNull();
      // The "2027" of the show comes at that midnight.
      expect(at + ACTS.midnight * 1000).toBe(MIDNIGHTS_MS[i]);
    });
  });

  it('counts the last thirty seconds down to each midnight by the clock, and greets the new year', () => {
    for (const midnight of MIDNIGHTS_MS) {
      expect(countdownText(midnight - 30_001)).toBeNull();
      expect(countdownText(midnight - 30_000)).toBe('Midnight in 30');
      expect(countdownText(midnight - 1)).toBe('Midnight in 1');
      expect(countdownText(midnight)).toBe('Happy New Year 2027!');
      expect(countdownText(midnight + 999)).toBe('Happy New Year 2027!');
      expect(countdownText(midnight + 1_001)).toBeNull();
    }
  });
});
