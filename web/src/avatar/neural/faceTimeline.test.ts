import { describe, expect, it } from 'vitest';
import { ARKIT52, ARKIT52_COUNT } from '../../protocol/arkit52.ts';
import { FaceTimeline, PlayoutDelay, type FaceSegment } from './faceTimeline.ts';

const JAW = ARKIT52.jawOpen;

/** A run whose frames have these jaw values, the first at `t0Ms`, 100 ms apart. */
function segment(t0Ms: number, jaws: number[]): FaceSegment {
  const values = new Float32Array(jaws.length * ARKIT52_COUNT);
  jaws.forEach((jaw, i) => (values[i * ARKIT52_COUNT + JAW] = jaw));
  return { t0Ms, stepMs: 100, count: jaws.length, values };
}

describe('FaceTimeline', () => {
  it('has nothing to show until a run arrives', () => {
    const out = new Float32Array(ARKIT52_COUNT).fill(0.5);
    expect(new FaceTimeline().sample(1000, out)).toBe('stale');
    expect(out[JAW]).toBe(0.5);
  });

  it('reads between the frames of a run', () => {
    const timeline = new FaceTimeline();
    timeline.push(segment(1000, [0, 0.4, 0.8]));
    const out = new Float32Array(ARKIT52_COUNT);
    expect(timeline.sample(1000, out)).toBe('fresh');
    expect(out[JAW]).toBeCloseTo(0);
    expect(timeline.sample(1050, out)).toBe('fresh');
    expect(out[JAW]).toBeCloseTo(0.2);
    expect(timeline.sample(1200, out)).toBe('fresh');
    expect(out[JAW]).toBeCloseTo(0.8);
    expect(timeline.endMs).toBe(1200);
  });

  it('fades from the older run into the newer where both have the moment', () => {
    const timeline = new FaceTimeline();
    // The first run thought the jaw stayed shut; the second, with more in its ears, has it open.
    timeline.push(segment(1000, [0, 0, 0, 0]));
    timeline.push(segment(1200, [1, 1, 1, 1]));
    const out = new Float32Array(ARKIT52_COUNT);
    timeline.sample(1100, out);
    expect(out[JAW]).toBeCloseTo(0);
    // They share 1200..1300.
    timeline.sample(1200, out);
    expect(out[JAW]).toBeCloseTo(0);
    timeline.sample(1250, out);
    expect(out[JAW]).toBeCloseTo(0.5);
    timeline.sample(1300, out);
    expect(out[JAW]).toBeCloseTo(1);
    timeline.sample(1400, out);
    expect(out[JAW]).toBeCloseTo(1);
  });

  it('never jumps where one run hands over to the next', () => {
    const timeline = new FaceTimeline();
    timeline.push(segment(1000, [0.1, 0.2, 0.3, 0.9]));
    timeline.push(segment(1200, [0.5, 0.6, 0.7, 0.8]));
    const out = new Float32Array(ARKIT52_COUNT);
    let last = -1;
    for (let t = 1000; t <= 1500; t += 2) {
      timeline.sample(t, out);
      if (last >= 0) expect(Math.abs(out[JAW] - last)).toBeLessThan(0.03);
      last = out[JAW];
    }
  });

  it('holds the last frame when the next run is late, then gives up', () => {
    const timeline = new FaceTimeline(120);
    timeline.push(segment(1000, [0.2, 0.6]));
    const out = new Float32Array(ARKIT52_COUNT);
    expect(timeline.sample(1160, out)).toBe('held');
    expect(out[JAW]).toBeCloseTo(0.6);
    out[JAW] = 0.33;
    expect(timeline.sample(1221, out)).toBe('stale');
    expect(out[JAW]).toBeCloseTo(0.33);
  });

  it('ignores a run that is older than the one it has, and forgets on clear', () => {
    const timeline = new FaceTimeline();
    timeline.push(segment(2000, [1, 1]));
    timeline.push(segment(1000, [0, 0]));
    const out = new Float32Array(ARKIT52_COUNT);
    expect(timeline.sample(2050, out)).toBe('fresh');
    expect(out[JAW]).toBe(1);
    timeline.clear();
    expect(timeline.sample(2050, out)).toBe('stale');
    expect(timeline.endMs).toBe(-Infinity);
  });
});

describe('PlayoutDelay', () => {
  it('reads a hop and a margin behind the slowest recent run', () => {
    const delay = new PlayoutDelay(100, 12, 0);
    // Runs whose last frame was 130 ms old on arrival: 100 ms of look-ahead and 30 ms of model.
    for (let i = 0; i < 5; i++) delay.arrived(1000 + i * 100, 1130 + i * 100);
    expect(delay.wantedMs).toBeCloseTo(242);
    expect(delay.step(16)).toBeCloseTo(242);
  });

  it('follows a slower model at once and comes back slowly', () => {
    const delay = new PlayoutDelay(100, 12, 0, 4);
    delay.arrived(0, 130);
    expect(delay.step(16)).toBeCloseTo(242);
    delay.arrived(100, 400);
    expect(delay.step(16)).toBeCloseTo(412);
    // The slow run leaves the memory after four fast ones.
    for (let i = 0; i < 4; i++) delay.arrived(200 + i * 100, 330 + i * 100);
    expect(delay.wantedMs).toBeCloseTo(242);
    const next = delay.step(16);
    expect(next).toBeLessThan(412);
    expect(next).toBeGreaterThan(410);
    for (let i = 0; i < 400; i++) delay.step(16);
    expect(delay.step(16)).toBeCloseTo(242);
  });

  it('starts where it is told until a run has arrived', () => {
    const delay = new PlayoutDelay(100, 12, 260);
    expect(delay.step(16)).toBe(260);
    delay.arrived(0, 100);
    delay.reset();
    expect(delay.wantedMs).toBe(260);
  });
});
