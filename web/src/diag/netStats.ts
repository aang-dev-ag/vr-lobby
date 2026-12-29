/**
 * Turns the reports of `RTCPeerConnection.getStats()` into rates and delays. Reports only count up,
 * so what happened lately is the difference to the sample before. Browsers leave fields out; each
 * value here is null until there is something to say.
 */

export type StatsReport = Record<string, unknown>;

export interface Flow {
  upKbps: number | null;
  downKbps: number | null;
}

export interface NetSample {
  rttMs: number | null;
  /** How the two ends reach each other: `direct` on one network, `internet` through NATs, or through a `relay`. */
  path: 'direct' | 'internet' | 'relay' | null;
  /** `udp` or `tcp`. */
  protocol: string | null;
  /** Everything on the connection, and what the browser thinks it could send. */
  total: Flow;
  availableUpKbps: number | null;
  /** Bytes since the connection began. */
  sentBytes: number | null;
  receivedBytes: number | null;
  audio: Flow;
  video: Flow;
  /** The data channels: avatar, control and world together. */
  data: Flow;
  /** The friend's voice as it arrives here. */
  audioJitterMs: number | null;
  audioBufferMs: number | null;
  audioLossPct: number | null;
  /** Sound the browser had to make up for what did not arrive in time. */
  audioConcealedPct: number | null;
  /** Of what this end sends, as the other end reports it. */
  sendLossPct: number | null;
  videoFps: number | null;
  videoSize: string | null;
  videoDecodeMs: number | null;
  videoBufferMs: number | null;
  videoFreezes: number | null;
  /** Why the browser sends less than it was asked to: `cpu`, `bandwidth` or `other`. */
  videoLimit: string | null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export class NetSampler {
  private last = new Map<string, StatsReport>();
  private lastMs: number | null = null;

  reset(): void {
    this.last.clear();
    this.lastMs = null;
  }

  sample(reports: readonly StatsReport[], nowMs: number): NetSample {
    const elapsedSec = this.lastMs === null ? null : (nowMs - this.lastMs) / 1000;
    const byId = new Map(reports.map((r) => [String(r.id), r]));
    /** How much a counter of this report grew since the last sample. */
    const grew = (r: StatsReport, field: string): number | null => {
      const now = num(r[field]);
      const before = num(this.last.get(String(r.id))?.[field]);
      return now === null || before === null || now < before ? null : now - before;
    };
    const kbps = (rs: readonly StatsReport[], field: string): number | null => {
      if (!elapsedSec || elapsedSec <= 0) return null;
      const grown = rs.map((r) => grew(r, field)).filter((v) => v !== null);
      return grown.length === 0 ? null : (grown.reduce((a, b) => a + b, 0) * 8) / 1000 / elapsedSec;
    };
    const flow = (up: readonly StatsReport[], down: readonly StatsReport[]): Flow => ({
      upKbps: kbps(up, 'bytesSent'),
      downKbps: kbps(down, 'bytesReceived'),
    });
    /** `part` as a share of what grew in `part` and `rest` together, or of `rest` alone with `ofRest`. */
    const percent = (r: StatsReport | undefined, part: string, rest: string, ofRest = false): number | null => {
      if (!r) return null;
      const a = grew(r, part);
      const b = grew(r, rest);
      if (a === null || b === null) return null;
      const whole = ofRest ? b : a + b;
      return whole > 0 ? (a * 100) / whole : null;
    };
    /** Seconds spent per thing counted since the last sample, in ms. */
    const msPer = (r: StatsReport | undefined, seconds: string, count: string): number | null => {
      if (!r) return null;
      const time = grew(r, seconds);
      const things = grew(r, count);
      return time === null || !things ? null : (time * 1000) / things;
    };

    const of = (type: string, kind?: string): StatsReport[] =>
      reports.filter((r) => r.type === type && (kind === undefined || r.kind === kind));
    const transport = of('transport')[0];
    const pair =
      byId.get(String(transport?.selectedCandidatePairId)) ??
      of('candidate-pair').find((r) => r.state === 'succeeded' && r.nominated);
    const local = pair && byId.get(String(pair.localCandidateId));
    const remote = pair && byId.get(String(pair.remoteCandidateId));
    const types = [local?.candidateType, remote?.candidateType].filter((t) => typeof t === 'string');
    const rtt = num(pair?.currentRoundTripTime);
    const available = num(pair?.availableOutgoingBitrate);

    const audioIn = of('inbound-rtp', 'audio')[0];
    const videoIn = of('inbound-rtp', 'video')[0];
    const videoOut = of('outbound-rtp', 'video');
    const sendLoss = of('remote-inbound-rtp')
      .map((r) => num(r.fractionLost))
      .filter((v) => v !== null);
    const jitter = num(audioIn?.jitter);
    const channels = of('data-channel');
    const limit = videoOut.map((r) => r.qualityLimitationReason).find((v) => typeof v === 'string' && v !== 'none');
    const width = num(videoIn?.frameWidth);
    const height = num(videoIn?.frameHeight);
    const pairs = pair ? [pair] : [];

    const sample: NetSample = {
      rttMs: rtt === null ? null : rtt * 1000,
      path: types.length === 0 ? null : types.includes('relay') ? 'relay' : types.every((t) => t === 'host') ? 'direct' : 'internet',
      protocol: typeof local?.protocol === 'string' ? local.protocol : null,
      total: flow(pairs, pairs),
      availableUpKbps: available === null ? null : available / 1000,
      sentBytes: num(pair?.bytesSent),
      receivedBytes: num(pair?.bytesReceived),
      audio: flow(of('outbound-rtp', 'audio'), of('inbound-rtp', 'audio')),
      video: flow(videoOut, of('inbound-rtp', 'video')),
      data: flow(channels, channels),
      audioJitterMs: jitter === null ? null : jitter * 1000,
      audioBufferMs: msPer(audioIn, 'jitterBufferDelay', 'jitterBufferEmittedCount'),
      audioLossPct: percent(audioIn, 'packetsLost', 'packetsReceived'),
      audioConcealedPct: percent(audioIn, 'concealedSamples', 'totalSamplesReceived', true),
      sendLossPct: sendLoss.length === 0 ? null : Math.max(...sendLoss) * 100,
      videoFps: num(videoIn?.framesPerSecond),
      videoSize: width !== null && height !== null ? `${width}×${height}` : null,
      videoDecodeMs: msPer(videoIn, 'totalDecodeTime', 'framesDecoded'),
      videoBufferMs: msPer(videoIn, 'jitterBufferDelay', 'jitterBufferEmittedCount'),
      videoFreezes: num(videoIn?.freezeCount),
      videoLimit: typeof limit === 'string' ? limit : null,
    };
    this.last = byId;
    this.lastMs = nowMs;
    return sample;
  }
}
