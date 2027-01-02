/** The line of numbers on the page about the connection, once a second, and the samples the diagnostics are made of. */
import type { PeerTelemetry } from '../net/telemetry.ts';
import type { WebRTCPeer } from '../net/webrtcPeer.ts';
import { element } from '../ui/dom.ts';

export interface TelemetryHudDeps {
  inVR: () => boolean;
  peer: () => WebRTCPeer | null;
  voice: { readonly paused: boolean; readonly muted: boolean };
  watch: { poll(): void; voicePackets(received: number): void };
  sample: (telemetry: PeerTelemetry | null) => Promise<unknown>;
  /** Each second with a friend. */
  second: () => void;
}

const codecOf = (mime: string): string => mime.replace(/^(audio|video)\//, '');

export function createTelemetryHud(deps: TelemetryHudDeps) {
  const line = element<HTMLDivElement>('telemetry-hud');
  let shown = '';

  function show(html: string): void {
    if (html === shown) return;
    shown = html;
    line.innerHTML = html;
  }

  function voiceText(t: PeerTelemetry | null): string {
    if (deps.voice.paused) return 'paused for game';
    if (deps.voice.muted) return 'muted';
    if (!t || (t.audioTxPackets === 0 && t.audioRxPackets === 0)) return 'ready';
    return `${codecOf(t.audioCodec)} ${t.audioTxPackets}/${t.audioRxPackets}`;
  }

  function videoText(t: PeerTelemetry): string {
    if (t.videoRxFps !== null) {
      const decode = t.videoDecodeMs !== null ? ` dec ${t.videoDecodeMs.toFixed(1)}ms` : '';
      return `${codecOf(t.videoCodec)} ${t.videoWidth ?? 0}x${t.videoHeight ?? 0} ${t.videoRxFps}fps ${t.videoRxKbps ?? 0}k${decode}`;
    }
    return t.videoTxKbps !== null ? `tx ${t.videoTxKbps}k` : '—';
  }

  async function update(): Promise<void> {
    deps.watch.poll();
    const peer = deps.peer();
    if (!peer) {
      void deps.sample(null);
      if (!deps.inVR()) show(`<span>Avatar: 0/0 pps</span><span>Voice: ${voiceText(null)}</span><span>Video: —</span><span>RTT: —</span>`);
      return;
    }
    // The shared window may have been resized.
    peer.refreshScreenTuning();
    deps.second();
    const t = await peer.getTelemetry();
    deps.watch.voicePackets(t.audioRxPackets);
    void deps.sample(t);
    if (deps.inVR()) return;
    show(
      `<span>Avatar: ${Math.round(t.avatarTxPps)}/${Math.round(t.avatarRxPps)} pps</span>` +
        `<span>Voice: ${voiceText(t)}</span>` +
        `<span>ICE: ${t.candidatePair}</span>` +
        `<span>Video: ${videoText(t)}</span>` +
        `<span>RTT: ${t.rttMs !== null ? `${t.rttMs} ms` : '—'}</span>`,
    );
  }

  const timer = window.setInterval(() => void update(), 1000);
  return {
    /** The page is looked at again: the line is written anew. */
    redraw(): void {
      shown = '';
    },
    dispose: (): void => window.clearInterval(timer),
  };
}
