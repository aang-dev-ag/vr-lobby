/** What a connection is doing, in numbers, for the page's line of figures, the status page and the checks. */

export interface PeerTelemetry {
  connectionState: RTCPeerConnectionState;
  iceState: RTCIceConnectionState;
  rttMs: number | null;
  candidatePair: string;
  avatarTxPps: number;
  avatarRxPps: number;
  avatarTxBytes: number;
  avatarRxBytes: number;
  audioTxPackets: number;
  audioRxPackets: number;
  audioCodec: string;
  audioRxLevel: number | null;
  videoRxFps: number | null;
  videoRxKbps: number | null;
  videoTxKbps: number | null;
  videoCodec: string;
  /** Received shared-screen size, and average time to decode one frame of it. */
  videoWidth: number | null;
  videoHeight: number | null;
  videoDecodeMs: number | null;
}

/** What the connection counts of the poses itself. */
export interface PoseCounts {
  txPackets: number;
  rxPackets: number;
  txBytes: number;
  rxBytes: number;
}

/** An audio report of the section `mid`; a browser that names none is taken to mean it. */
function isAudioOf(report: Record<string, unknown>, mid: string | null | undefined): boolean {
  return report.kind === 'audio' && (report.mid === undefined || report.mid === mid);
}

/** Gives the numbers each time it is called; rates are since the call before. */
export function createTelemetry() {
  let lastRateSampleMs = performance.now();
  let lastTxCount = 0;
  let lastRxCount = 0;
  let lastVideoRxBytes = 0;
  let lastVideoTxBytes = 0;
  let lastFramesDecoded = 0;
  let lastDecodeSec = 0;
  let lastVideoSampleMs = performance.now();

  return async (pc: RTCPeerConnection | null, counts: PoseCounts, voiceMid: string | null | undefined): Promise<PeerTelemetry> => {
    const now = performance.now();
    const elapsedSec = Math.max(0.25, (now - lastRateSampleMs) / 1000);
    const txPps = (counts.txPackets - lastTxCount) / elapsedSec;
    const rxPps = (counts.rxPackets - lastRxCount) / elapsedSec;
    lastTxCount = counts.txPackets;
    lastRxCount = counts.rxPackets;
    lastRateSampleMs = now;

    const base: PeerTelemetry = {
      connectionState: pc?.connectionState ?? 'new',
      iceState: pc?.iceConnectionState ?? 'new',
      rttMs: null,
      candidatePair: '—',
      avatarTxPps: txPps,
      avatarRxPps: rxPps,
      avatarTxBytes: counts.txBytes,
      avatarRxBytes: counts.rxBytes,
      audioTxPackets: 0,
      audioRxPackets: 0,
      audioCodec: '—',
      audioRxLevel: null,
      videoRxFps: null,
      videoRxKbps: null,
      videoTxKbps: null,
      videoCodec: '—',
      videoWidth: null,
      videoHeight: null,
      videoDecodeMs: null,
    };

    if (!pc) return base;
    try {
      const stats = await pc.getStats();
      const codecMap = new Map<string, string>();
      const vElapsed = Math.max(0.25, (now - lastVideoSampleMs) / 1000);
      stats.forEach((report: Record<string, unknown>) => {
        if (report.type === 'codec' && typeof report.id === 'string' && typeof report.mimeType === 'string') {
          codecMap.set(report.id, report.mimeType);
        }
      });
      const receivedVideo = (report: Record<string, unknown>): void => {
        if (typeof report.framesPerSecond === 'number') base.videoRxFps = Math.round(report.framesPerSecond);
        if (typeof report.bytesReceived === 'number') {
          base.videoRxKbps = Math.round(((report.bytesReceived - lastVideoRxBytes) * 8) / 1000 / vElapsed);
          lastVideoRxBytes = report.bytesReceived;
        }
        if (typeof report.codecId === 'string') base.videoCodec = codecMap.get(report.codecId) ?? 'video';
        if (typeof report.frameWidth === 'number') base.videoWidth = report.frameWidth;
        if (typeof report.frameHeight === 'number') base.videoHeight = report.frameHeight;
        if (typeof report.totalDecodeTime === 'number' && typeof report.framesDecoded === 'number') {
          const frames = report.framesDecoded - lastFramesDecoded;
          if (frames > 0) base.videoDecodeMs = ((report.totalDecodeTime - lastDecodeSec) * 1000) / frames;
          lastFramesDecoded = report.framesDecoded;
          lastDecodeSec = report.totalDecodeTime;
        }
      };
      stats.forEach((report: Record<string, unknown>) => {
        if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
          if (typeof report.currentRoundTripTime === 'number') {
            base.rttMs = Math.round(report.currentRoundTripTime * 1000);
          }
          const local = stats.get(report.localCandidateId as string) as Record<string, unknown> | undefined;
          const remote = stats.get(report.remoteCandidateId as string) as Record<string, unknown> | undefined;
          if (local && remote) {
            base.candidatePair = `${typeof local.candidateType === 'string' ? local.candidateType : '?'}→${typeof remote.candidateType === 'string' ? remote.candidateType : '?'}`;
          }
        }
        // The voice only: a screen's sound has a section of its own.
        const voiceStats = isAudioOf(report, voiceMid);
        if (report.type === 'inbound-rtp' && voiceStats) {
          if (typeof report.packetsReceived === 'number') base.audioRxPackets = report.packetsReceived;
          if (typeof report.audioLevel === 'number') base.audioRxLevel = report.audioLevel;
          if (typeof report.codecId === 'string') base.audioCodec = codecMap.get(report.codecId) ?? 'audio';
        }
        if (report.type === 'outbound-rtp' && voiceStats) {
          if (typeof report.packetsSent === 'number') base.audioTxPackets = report.packetsSent;
          if (base.audioCodec === '—' && typeof report.codecId === 'string') {
            base.audioCodec = codecMap.get(report.codecId) ?? 'audio';
          }
        }
        if (report.type === 'inbound-rtp' && report.kind === 'video') receivedVideo(report);
        if (report.type === 'outbound-rtp' && report.kind === 'video') {
          if (typeof report.bytesSent === 'number') {
            base.videoTxKbps = Math.round(((report.bytesSent - lastVideoTxBytes) * 8) / 1000 / vElapsed);
            lastVideoTxBytes = report.bytesSent;
          }
          if (base.videoCodec === '—' && typeof report.codecId === 'string') {
            base.videoCodec = codecMap.get(report.codecId) ?? 'video';
          }
        }
      });
      lastVideoSampleMs = now;
    } catch {
      // ignore stats errors
    }
    return base;
  };
}
