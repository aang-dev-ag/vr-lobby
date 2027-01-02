/**
 * Connects the page to the wrist menu's status page: takes a measurement a second from the parts the app
 * hands it, and does what that page's buttons ask.
 */
import type { TalkStream } from '../agents/talk/agentTalk.ts';
import { Diagnostics, type DiagInput, type DiagView } from './diagnostics.ts';
import { FrameStats } from './frameStats.ts';
import { NetSampler, type StatsReport } from './netStats.ts';

/** What only the app knows, read when the second is up. */
export type AppReadings = Pick<DiagInput, 'build' | 'mic' | 'bridge' | 'friendEvents' | 'connectionEvents'>;

/** What is read off the scene (`LobbyScene`). */
export interface SceneReadings {
  readonly inVR: boolean;
  readonly graphics: { readonly id: string };
  readonly renderer: { readonly info: { render: { calls: number; triangles: number }; memory: { textures: number; geometries: number } } };
}

type AvatarRates = { avatarTxPps: number; avatarRxPps: number };

export interface DiagnosticsSources {
  scene: () => SceneReadings;
  read: () => AppReadings;
  peer: () => { connectionState: string; getStatsReports: () => Promise<StatsReport[]> } | null;
  audio: () => AudioContext | null;
  /** The page's sound, started if it has not been. */
  ensureAudio: () => Promise<AudioContext>;
}

export class DiagnosticsMonitor {
  private readonly frames = new FrameStats();
  private refreshHz: number | null = null;
  private wasInVR = false;
  /** The last second's counts from the friend's connection, as the page's own display read them. */
  private telemetry: AvatarRates | null = null;
  private readonly diagnostics = new Diagnostics();
  private readonly net = new NetSampler();
  private speechToTextMs: number | null = null;

  constructor(private readonly sources: DiagnosticsSources) {}

  get view(): DiagView {
    return this.diagnostics.current;
  }

  /** A frame was drawn. */
  frame(timeMs: number, cpuMs: number, refreshHz: number | null): void {
    const { inVR } = this.sources.scene();
    // The page's frames and the headset's come on different clocks.
    if (inVR !== this.wasInVR) this.frames.reset();
    this.wasInVR = inVR;
    this.refreshHz = refreshHz;
    this.frames.frame(timeMs, cpuMs);
  }

  /** Once a second; `telemetry` is null without a friend. */
  async sample(telemetry: AvatarRates | null): Promise<void> {
    this.telemetry = telemetry;
    const peer = this.sources.peer();
    const net = peer ? this.net.sample(await peer.getStatsReports(), performance.now()) : null;
    if (!peer) this.net.reset();
    const audio = this.sources.audio();
    const outputSec = audio ? (audio.baseLatency ?? 0) + (audio.outputLatency ?? 0) : 0;
    const scene = this.sources.scene();
    const { render, memory } = scene.renderer.info;
    this.diagnostics.update({
      ...this.sources.read(),
      graphics: scene.graphics.id,
      inVR: scene.inVR,
      refreshHz: this.refreshHz,
      drawCalls: render.calls,
      triangles: render.triangles,
      textures: memory.textures,
      geometries: memory.geometries,
      avatarTxPps: this.telemetry?.avatarTxPps ?? null,
      avatarRxPps: this.telemetry?.avatarRxPps ?? null,
      frames: this.frames.summary(),
      net,
      connection: peer?.connectionState ?? null,
      heapBytes: (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? null,
      audio: { state: audio?.state ?? null, outputMs: outputSec > 0 ? outputSec * 1000 : null },
      speechToTextMs: this.speechToTextMs,
    });
  }

  press(target: 'diag_audio' | 'diag_report' | 'diag_reset'): void {
    if (target === 'diag_audio') void this.restartSound();
    else if (target === 'diag_report') void this.copyReport();
    else {
      this.diagnostics.reset();
      this.frames.reset();
    }
  }

  /** The same stream, with the time it takes to be written down measured. */
  timed(stream: TalkStream | null): TalkStream | null {
    if (!stream) return null;
    return {
      push: (samples) => stream.push(samples),
      cancel: () => stream.cancel(),
      // From here the recording is complete and only the bridge is waited for.
      finish: async () => {
        const from = performance.now();
        const text = await stream.finish();
        this.speechToTextMs = performance.now() - from;
        return text;
      },
    };
  }

  private async copyReport(): Promise<void> {
    const report = this.diagnostics.report();
    console.info(report);
    try {
      await navigator.clipboard.writeText(report);
      this.diagnostics.say('Report copied. It is also in the browser console.');
    } catch {
      // A headset's browser may refuse the clipboard from inside VR.
      this.diagnostics.say('Could not copy; the report is in the browser console.');
    }
  }

  private async restartSound(): Promise<void> {
    try {
      const ctx = await this.sources.ensureAudio();
      // A context can say "running" and be silent; stopping and starting it opens the output again.
      await ctx.suspend();
      await ctx.resume();
      this.diagnostics.say('Sound restarted.');
    } catch {
      this.diagnostics.say('The browser would not restart the sound.');
    }
  }
}
