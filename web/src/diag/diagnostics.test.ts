import { describe, expect, it } from 'vitest';
import { Diagnostics, HISTORY, findProblems, voiceDelayMs, type DiagInput } from './diagnostics.ts';
import { NetSampler } from './netStats.ts';

const net = { ...new NetSampler().sample([], 0), rttMs: 60, audioBufferMs: 40, path: 'internet' as const };
const fine: DiagInput = {
  build: 'test', graphics: 'full', inVR: true, refreshHz: 72,
  frames: { fps: 72, p95Ms: 14, worstMs: 16, cpuMs: 4, lateShare: 0 },
  drawCalls: 100, triangles: 50_000, textures: 10, geometries: 20, heapBytes: null,
  connection: 'connected', net, avatarTxPps: 30, avatarRxPps: 30, mic: 'sending',
  audio: { state: 'running', outputMs: 30 }, bridge: null, speechToTextMs: null,
  friendEvents: [{ at: 0, kind: 'left', name: 'Ada' }],
};

describe('diagnostics', () => {
  it('adds up the delay of a voice', () => {
    expect(voiceDelayMs(net, 30)).toBe(20 + 30 + 40 + 30);
    expect(voiceDelayMs(null, 30)).toBeNull();
  });

  it('finds nothing wrong with a good evening, and says what is wrong with a bad one', () => {
    expect(findProblems(fine)).toEqual([]);
    const bad = findProblems({
      ...fine,
      frames: { ...fine.frames!, fps: 40 },
      net: { ...net, path: 'relay', rttMs: 400 },
      audio: { state: 'suspended', outputMs: null },
    });
    expect(bad.map((p) => p.level)).toEqual(['bad', 'bad', 'warn', 'bad']);
  });

  it('keeps a minute of history and writes it all into a report', () => {
    const diag = new Diagnostics();
    for (let i = 0; i < HISTORY + 5; i++) diag.update(fine);
    expect(diag.current.graphs[0]!.points).toHaveLength(HISTORY);
    expect(diag.current.summary).toContain('72 fps');
    expect(diag.report()).toContain('Friend to you (estimate): 120 ms');
    expect(diag.current.history[0]!.value).toBe('Ada left');
    expect(diag.report()).toContain('friend left');
    expect(diag.report()).not.toContain('Ada');
    diag.reset();
    expect(diag.current.graphs).toEqual([]);
  });
});
