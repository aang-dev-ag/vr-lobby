import { describe, expect, it } from 'vitest';
import {
  BALL_RADIUS,
  BOLA_FLOATS,
  BOLA_PARTICLES,
  ROPE_LENGTH,
  RUNG_HEIGHTS,
  RUNG_RADIUS,
  SIM_STEP_SEC,
  WIRE_VEL_LIMIT,
  bolaFromWire,
  bolaToWire,
  createBola,
  drapeBola,
  hangingRung,
  layBolaOnGround,
  layOutBola,
  runToRest,
  stepBola,
  type Bola,
} from './bolaSim.ts';

/** A bola lobbed from the throwing line so its middle would cross the ladder at `targetY`. */
function lob(targetY: number, flightSec = 0.9, spin = 1): Bola {
  const bola = createBola();
  const y0 = 1.2;
  const z0 = -3.3;
  layOutBola(bola, [-ROPE_LENGTH / 2, y0, z0], [ROPE_LENGTH / 2, y0, z0]);
  const mid = (BOLA_PARTICLES - 1) / 2;
  for (let i = 0; i < BOLA_PARTICLES; i++) {
    bola.v[i * 3 + 1] = (targetY - y0) / flightSec + 0.5 * 9.81 * flightSec;
    bola.v[i * 3 + 2] = -z0 / flightSec + ((i - mid) / mid) * spin;
  }
  const wire = bolaToWire(bola);
  bolaFromWire(bola, wire.p, wire.v);
  return bola;
}

function ropeLength(bola: Bola): number {
  let total = 0;
  for (let i = 0; i < BOLA_PARTICLES - 1; i++) {
    total += Math.hypot(
      bola.p[i * 3 + 3] - bola.p[i * 3],
      bola.p[i * 3 + 4] - bola.p[i * 3 + 1],
      bola.p[i * 3 + 5] - bola.p[i * 3 + 2],
    );
  }
  return total;
}

describe('bola physics', () => {
  it('leaves a bola hung over a rung hanging there', () => {
    RUNG_HEIGHTS.forEach((y, i) => {
      const bola = createBola();
      drapeBola(bola, 0.1, y, 0, RUNG_RADIUS);
      expect(runToRest(bola)).toBe(i + 1);
      expect(bola.t).toBeLessThan(3);
      expect(bola.p[1]).toBeGreaterThan(BALL_RADIUS + 0.05);
    });
  });

  it('calls a bola on the ground a miss, even right under the ladder', () => {
    const bola = createBola();
    layBolaOnGround(bola, 0, 0);
    expect(runToRest(bola)).toBe(0);
    const short = lob(0.8, 0.5);
    for (let i = 0; i < BOLA_PARTICLES; i++) short.v[i * 3 + 2] *= 0.4;
    expect(runToRest(short)).toBe(0);
    expect(short.p[2]).toBeLessThan(-0.5);
  });

  it('can be hung on every rung from the throwing line, and misses between them', () => {
    const counts = [0, 0, 0, 0];
    for (let y = 0.3; y <= 1.4; y += 0.02) {
      const bola = lob(y);
      counts[runToRest(bola)]++;
      for (let i = 0; i < BOLA_FLOATS; i++) expect(Number.isFinite(bola.p[i])).toBe(true);
      // The rope neither stretches much nor collapses.
      expect(ropeLength(bola)).toBeGreaterThan(ROPE_LENGTH * 0.9);
      expect(ropeLength(bola)).toBeLessThan(ROPE_LENGTH * 1.1);
    }
    for (const count of counts) expect(count).toBeGreaterThan(2);
  });

  it('gives both players the same flight from the same wire numbers', () => {
    const a = lob(0.83);
    const wire = bolaToWire(a);
    const b = createBola();
    bolaFromWire(b, JSON.parse(JSON.stringify(wire.p)), JSON.parse(JSON.stringify(wire.v)));
    expect(runToRest(a)).toBe(runToRest(b));
    expect(Array.from(a.p)).toEqual(Array.from(b.p));
    expect(a.t).toBe(b.t);
  });

  it('puts whole, bounded numbers on the wire', () => {
    const bola = lob(0.8);
    bola.v[1] = 1e9;
    bola.v[2] = -0.0001;
    const { p, v } = bolaToWire(bola);
    expect(p).toHaveLength(BOLA_FLOATS);
    expect(v).toHaveLength(BOLA_FLOATS);
    for (const n of [...p, ...v]) expect(Number.isInteger(n)).toBe(true);
    expect(v[1]).toBe(WIRE_VEL_LIMIT);
    expect(Object.is(v[2], 0)).toBe(true);
  });

  it('swings from a held ball and follows the hand', () => {
    const bola = createBola();
    layOutBola(bola, [0, 1.2, -3], [0, 1.2 - ROPE_LENGTH, -3]);
    for (let n = 0; n < 600; n++) stepBola(bola, [0, 1.2, -3]);
    // Hanging from a still hand, it stays hanging straight down.
    expect(bola.p[BOLA_FLOATS - 2]).toBeLessThan(1.2 - ROPE_LENGTH * 0.95);
    expect(Math.abs(bola.p[BOLA_FLOATS - 1] + 3)).toBeLessThan(0.01);
    expect(ropeLength(bola)).toBeCloseTo(ROPE_LENGTH, 1);
    // The hand moves off at 3 m/s: the far ball comes along at about that speed.
    for (let n = 1; n <= 300; n++) stepBola(bola, [0, 1.2, -3 + 3 * n * SIM_STEP_SEC]);
    expect(bola.p[2]).toBeCloseTo(-3 + 3 * 300 * SIM_STEP_SEC, 5);
    expect(bola.v[BOLA_FLOATS - 1]).toBeGreaterThan(1.5);
    expect(bola.v[BOLA_FLOATS - 1]).toBeLessThan(6);
    expect(hangingRung(bola)).toBe(0);
  });
});
