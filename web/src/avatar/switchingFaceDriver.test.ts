import { afterEach, describe, expect, it, vi } from 'vitest';
import { ARKIT52 } from '../protocol/arkit52.ts';
import { neuralFaceStatus, setAvatarSettings } from './avatarSettings.ts';
import type { NeuralFaceLayer, NeuralLayerOptions, NeuralStatus } from './neural/neuralFaceLayer.ts';
import { SwitchingFaceDriver, describeNeuralFace } from './switchingFaceDriver.ts';
import { createNeutralFaceFrame, type FaceDriver, type FaceFrame } from './types.ts';

class FakeBase implements FaceDriver {
  readonly id = 'fake-v1';
  mode: FaceDriver['mode'] = 'headaudio';
  attached = 0;
  disposed = false;
  private readonly frame = createNeutralFaceFrame(0);
  async attachAudioStream(): Promise<void> {
    this.attached++;
  }
  update(): FaceFrame {
    this.frame.arkit52.fill(0);
    this.frame.arkit52[ARKIT52.jawOpen] = 50;
    return this.frame;
  }
  dispose(): void {
    this.disposed = true;
  }
}

class FakeLayer {
  static made: FakeLayer[] = [];
  status: NeuralStatus = { state: 'loading', progress: 0, ready: null, error: '', delayMs: 0, inferMs: 0, mix: 0, segments: 0 };
  attached = 0;
  disposed = false;
  constructor(readonly options: NeuralLayerOptions) {
    FakeLayer.made.push(this);
  }
  async attach(): Promise<void> {
    this.attached++;
  }
  apply(frame: FaceFrame): void {
    if (this.status.mix > 0) frame.arkit52[ARKIT52.jawOpen] = 200;
  }
  dispose(): void {
    this.disposed = true;
  }
}

const load = vi.fn(async () => ({ NeuralFaceLayer: FakeLayer as unknown as new (options: NeuralLayerOptions) => NeuralFaceLayer }));
const stream = {} as MediaStream;
const ctx = {} as AudioContext;
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  setAvatarSettings({ neuralFace: false, head: 'bust' });
  FakeLayer.made = [];
  load.mockClear();
});

describe('SwitchingFaceDriver', () => {
  it('is the v1 driver, and downloads nothing, while the neural face is off', async () => {
    const base = new FakeBase();
    const driver = new SwitchingFaceDriver(base, load);
    await driver.attachAudioStream(stream, ctx);
    expect(driver.update(16, 100).arkit52[ARKIT52.jawOpen]).toBe(50);
    expect(driver.mode).toBe('headaudio');
    expect(driver.neural).toBeNull();
    await settle();
    expect(load).not.toHaveBeenCalled();
    expect(neuralFaceStatus()).toBe('');
    driver.dispose();
    expect(base.disposed).toBe(true);
  });

  it('loads the neural face when it is turned on, gives it the microphone, and says what it does', async () => {
    const base = new FakeBase();
    const driver = new SwitchingFaceDriver(base, load);
    await driver.attachAudioStream(stream, ctx);
    setAvatarSettings({ neuralFace: true });
    // Until the module is there the v1 face goes on.
    expect(driver.update(16, 100).arkit52[ARKIT52.jawOpen]).toBe(50);
    expect(neuralFaceStatus()).toBe('Starting…');
    await settle();
    const layer = FakeLayer.made[0];
    expect(layer.attached).toBe(1);
    expect(driver.mode).toBe('headaudio');

    layer.options.onStatus?.({ ...layer.status, progress: 0.42 });
    expect(neuralFaceStatus()).toBe('Downloading the model: 42%');

    layer.status = { ...layer.status, state: 'running', mix: 1 };
    expect(driver.update(16, 116).arkit52[ARKIT52.jawOpen]).toBe(200);
    expect(driver.mode).toBe('neural');

    // A new microphone goes to both.
    await driver.attachAudioStream(stream, ctx);
    expect(base.attached).toBe(2);
    expect(layer.attached).toBe(2);
    driver.dispose();
    expect(layer.disposed).toBe(true);
  });

  it('gives the layer the microphone that comes after it was turned on', async () => {
    setAvatarSettings({ neuralFace: true });
    const driver = new SwitchingFaceDriver(new FakeBase(), load);
    await settle();
    expect(FakeLayer.made[0].attached).toBe(0);
    await driver.attachAudioStream(stream, ctx);
    expect(FakeLayer.made[0].attached).toBe(1);
    driver.dispose();
  });

  it('stops the neural face when it is turned off, at once back on the v1 face', async () => {
    const driver = new SwitchingFaceDriver(new FakeBase(), load);
    setAvatarSettings({ neuralFace: true });
    await settle();
    const layer = FakeLayer.made[0];
    layer.status = { ...layer.status, state: 'running', mix: 1 };
    setAvatarSettings({ neuralFace: false });
    expect(layer.disposed).toBe(true);
    expect(driver.update(16, 100).arkit52[ARKIT52.jawOpen]).toBe(50);
    expect(driver.mode).toBe('headaudio');
    expect(neuralFaceStatus()).toBe('');
    driver.dispose();
  });

  it('makes no layer when it was turned off again before the module arrived', async () => {
    const driver = new SwitchingFaceDriver(new FakeBase(), load);
    setAvatarSettings({ neuralFace: true });
    setAvatarSettings({ neuralFace: false });
    await settle();
    expect(FakeLayer.made).toHaveLength(0);
    driver.dispose();
  });

  it('keeps the v1 face and says why when the module cannot be had', async () => {
    const driver = new SwitchingFaceDriver(new FakeBase(), () => Promise.reject(new Error('offline')));
    setAvatarSettings({ neuralFace: true });
    await settle();
    expect(driver.update(16, 100).arkit52[ARKIT52.jawOpen]).toBe(50);
    expect(neuralFaceStatus()).toBe('Not running: offline');
    driver.dispose();
  });

  it('no longer follows the setting once disposed', async () => {
    const driver = new SwitchingFaceDriver(new FakeBase(), load);
    driver.dispose();
    setAvatarSettings({ neuralFace: true });
    await settle();
    expect(FakeLayer.made).toHaveLength(0);
  });
});

describe('describeNeuralFace', () => {
  const status: NeuralStatus = { state: 'running', progress: 1, ready: null, error: '', delayMs: 243.4, inferMs: 25.6, mix: 1, segments: 9 };
  it('says where it runs, how long a step takes and how late the mouth is', () => {
    expect(describeNeuralFace({ ...status, ready: { backend: 'webgpu', model: 'fp32', cached: true, fetchMs: 0, sessionMs: 0, warmupMs: 0, inferMs: 25, threads: 0, note: '' } })).toBe(
      'Running on the graphics card: 26 ms a step, mouth 243 ms behind',
    );
    expect(describeNeuralFace({ ...status, state: 'failed', error: 'no WebGPU' })).toBe('Not running: no WebGPU');
    expect(describeNeuralFace({ ...status, state: 'loading', progress: 0 })).toBe('Starting…');
    expect(describeNeuralFace({ ...status, state: 'stopped' })).toBe('');
  });
});
