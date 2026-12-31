/**
 * The face driver the page uses: the v1 driver (headAudioDriver.ts), and over it the neural face
 * while the player has it on (avatarSettings.ts). The neural part, its worker and the ONNX runtime
 * are downloaded only then.
 */
import { avatarSettings, onAvatarSettings, reportNeuralFace } from './avatarSettings.ts';
import { HeadAudioFaceDriver } from './headAudioDriver.ts';
import type { NeuralFaceLayer, NeuralLayerOptions, NeuralStatus } from './neural/neuralFaceLayer.ts';
import type { FaceDriver, FaceFrame } from './types.ts';

/** What the neural face is doing, for the settings. */
export function describeNeuralFace(status: Readonly<NeuralStatus>): string {
  switch (status.state) {
    case 'loading':
      return status.progress > 0 && status.progress < 1 ? `Downloading the model: ${Math.round(status.progress * 100)}%` : 'Starting…';
    case 'running': {
      const on = status.ready?.backend === 'webgpu' ? 'the graphics card' : 'the processor';
      return `Running on ${on}: ${Math.round(status.inferMs)} ms a step, mouth ${Math.round(status.delayMs)} ms behind`;
    }
    case 'failed':
      return `Not running: ${status.error}`;
    default:
      return '';
  }
}

export class SwitchingFaceDriver implements FaceDriver {
  readonly id = 'switching-v2';
  private readonly base: FaceDriver;
  private layer: NeuralFaceLayer | null = null;
  private wanted = false;
  /** Counts the changes of mind, so that the answer to an old one is dropped. */
  private asked = 0;
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private readonly stop: () => void;

  constructor(
    base: FaceDriver = new HeadAudioFaceDriver(),
    private readonly load: () => Promise<{ NeuralFaceLayer: new (options: NeuralLayerOptions) => NeuralFaceLayer }> = () => import('./neural/neuralFaceLayer.ts'),
    /** How the model is run, for a benchmark; the page takes the defaults. */
    private readonly layerOptions: NeuralLayerOptions = {},
  ) {
    this.base = base;
    this.stop = onAvatarSettings((settings) => this.want(settings.neuralFace));
    this.want(avatarSettings().neuralFace);
  }

  /** What the neural face is doing; null while it is off or not yet downloaded. */
  get neural(): Readonly<NeuralStatus> | null {
    return this.layer?.status ?? null;
  }

  get mode(): FaceDriver['mode'] {
    return this.layer && this.layer.status.mix > 0.5 ? 'neural' : this.base.mode;
  }

  private want(on: boolean): void {
    if (on === this.wanted) return;
    this.wanted = on;
    const ask = ++this.asked;
    if (!on) {
      this.layer?.dispose();
      this.layer = null;
      reportNeuralFace('');
      return;
    }
    reportNeuralFace('Starting…');
    this.load().then(
      ({ NeuralFaceLayer }) => {
        if (ask !== this.asked) return;
        this.layer = new NeuralFaceLayer({ ...this.layerOptions, onStatus: (status) => reportNeuralFace(describeNeuralFace(status)) });
        if (this.stream && this.audioCtx) this.attachLayer();
      },
      (err: unknown) => {
        if (ask === this.asked) reportNeuralFace(`Not running: ${err instanceof Error ? err.message : String(err)}`);
      },
    );
  }

  private attachLayer(): void {
    this.layer?.attach(this.stream!, this.audioCtx!).catch((err: unknown) => {
      console.warn('[vr-lobby] The neural face has no microphone; the simple one carries on:', err);
    });
  }

  async attachAudioStream(stream: MediaStream, audioCtx: AudioContext): Promise<void> {
    this.stream = stream;
    this.audioCtx = audioCtx;
    await this.base.attachAudioStream(stream, audioCtx);
    this.attachLayer();
  }

  update(dtMs: number, nowMs: number): FaceFrame {
    const frame = this.base.update(dtMs, nowMs);
    const { layer } = this;
    if (layer) {
      layer.apply(frame, dtMs, nowMs);
      // The words in the settings follow what it does about twice a second.
      if (layer.status.state === 'running' && ((nowMs / 500) | 0) !== (((nowMs - dtMs) / 500) | 0)) reportNeuralFace(describeNeuralFace(layer.status));
    }
    return frame;
  }

  dispose(): void {
    this.stop();
    this.asked++;
    this.layer?.dispose();
    this.layer = null;
    this.base.dispose();
  }
}
