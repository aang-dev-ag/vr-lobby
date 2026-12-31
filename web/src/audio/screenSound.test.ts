import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScreenSound } from './screenSound.ts';

const node = () => {
  const made = {
    channelCount: 2,
    channelCountMode: 'max',
    gain: { value: 1 },
    positionX: { value: 0 },
    positionY: { value: 0 },
    positionZ: { value: 0 },
    connected: true,
    connect: () => {},
    disconnect: () => {
      made.connected = false;
    },
  };
  return made;
};

function setup() {
  const panners: ReturnType<typeof node>[] = [];
  const context = {
    destination: {},
    createMediaStreamSource: node,
    createGain: node,
    createChannelSplitter: node,
    createAnalyser: () => ({ ...node(), fftSize: 0, getFloatTimeDomainData: (into: Float32Array) => void into.fill(0.5) }),
    createPanner: () => {
      const panner = node();
      panners.push(panner);
      return panner;
    },
  } as unknown as AudioContext;
  return { panners, sound: new ScreenSound(async () => context) };
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const track = {} as MediaStreamTrack;

beforeEach(() => {
  vi.stubGlobal('MediaStream', class {});
  vi.stubGlobal('document', { createElement: () => ({ play: async () => {}, pause: () => {} }) });
});
afterEach(() => vi.unstubAllGlobals());

describe('a forwarded screen', () => {
  it('is heard from its two edges, follows it, and is let go', async () => {
    const t = setup();
    t.sound.set(new Map([['one', track]]));
    await settle();
    expect(t.panners).toHaveLength(2);
    expect(t.sound.peak()).toBe(0.5);
    const screen = { widthM: 2, group: { position: new THREE.Vector3(1, 1.5, -1), quaternion: new THREE.Quaternion() } };
    t.sound.follow(() => screen);
    expect(t.panners.map((p) => p.positionX.value)).toEqual([expect.closeTo(0.2), expect.closeTo(1.8)]);
    screen.group.position.x = 3;
    t.sound.follow(() => screen);
    expect(t.panners[0]!.positionX.value).toBeCloseTo(2.2);
    t.sound.set(new Map());
    expect(t.panners.every((p) => !p.connected)).toBe(true);
  });

  it('that is gone before the audio is ready makes no sound', async () => {
    const t = setup();
    t.sound.set(new Map([['one', track]]));
    t.sound.set(new Map());
    await settle();
    expect(t.panners).toHaveLength(0);
  });
});
