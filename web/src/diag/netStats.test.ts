import { describe, expect, it } from 'vitest';
import { NetSampler, type StatsReport } from './netStats.ts';

const reports = (n: number): StatsReport[] => [
  { id: 'T', type: 'transport', selectedCandidatePairId: 'P' },
  {
    id: 'P', type: 'candidate-pair', localCandidateId: 'L', remoteCandidateId: 'R',
    currentRoundTripTime: 0.04, bytesSent: 100_000 * n, bytesReceived: 250_000 * n,
  },
  { id: 'L', type: 'local-candidate', candidateType: 'srflx', protocol: 'udp' },
  { id: 'R', type: 'remote-candidate', candidateType: 'host' },
  {
    id: 'A', type: 'inbound-rtp', kind: 'audio', bytesReceived: 4_000 * n, packetsReceived: 95 * n, packetsLost: 5 * n,
    jitter: 0.012, jitterBufferDelay: 2400 * n, jitterBufferEmittedCount: 48_000 * n,
    concealedSamples: 480 * n, totalSamplesReceived: 48_000 * n,
  },
  { id: 'D1', type: 'data-channel', bytesSent: 1_000 * n, bytesReceived: 2_000 * n },
  { id: 'D2', type: 'data-channel', bytesSent: 1_000 * n, bytesReceived: 0 },
];

describe('NetSampler', () => {
  it('has delays at once and rates from the second sample on', () => {
    const sampler = new NetSampler();
    const first = sampler.sample(reports(1), 1000);
    expect(first.rttMs).toBe(40);
    expect(first.path).toBe('internet');
    expect(first.total).toEqual({ upKbps: null, downKbps: null });

    const second = sampler.sample(reports(2), 2000);
    expect(second.total).toEqual({ upKbps: 800, downKbps: 2000 });
    expect(second.audio).toEqual({ upKbps: null, downKbps: 32 });
    expect(second.data).toEqual({ upKbps: 16, downKbps: 16 });
    expect(second.audioBufferMs).toBeCloseTo(50);
    expect(second.audioLossPct).toBeCloseTo(5);
    expect(second.audioConcealedPct).toBeCloseTo(1);
  });

  it('names a relay, and says nothing of a connection without reports', () => {
    const relayed = reports(1).map((r) => (r.id === 'R' ? { ...r, candidateType: 'relay' } : r));
    expect(new NetSampler().sample(relayed, 0).path).toBe('relay');
    const none = new NetSampler().sample([], 0);
    expect([none.rttMs, none.path, none.audioBufferMs]).toEqual([null, null, null]);
  });
});
