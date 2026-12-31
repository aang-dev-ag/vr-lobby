import * as THREE from 'three';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { realisticHeadStatus, setAvatarSettings } from './avatarSettings.ts';
import type { RealisticHead } from './realisticHead.ts';
import { SwitchingAvatarRenderer } from './switchingAvatarRenderer.ts';
import { createNeutralFaceFrame, type AvatarRendererState } from './types.ts';

/** A canvas that takes every call and draws nothing, for the name over the head. */
const ctx = new Proxy({ measureText: (text: string) => ({ width: text.length * 20 }) }, { get: (target, name) => (name in target ? target[name as keyof typeof target] : () => ({ addColorStop: () => {} })), set: () => true });

beforeAll(() => vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) }));
afterAll(() => vi.unstubAllGlobals());
afterEach(() => setAvatarSettings({ head: 'bust', neuralFace: false }));

class FakeHead {
  static made: FakeHead[] = [];
  static fail = false;
  readonly object = new THREE.Group();
  readonly ready: Promise<void>;
  loaded = false;
  disposed = false;
  updates: { jaw: number; bodyYaw: number }[] = [];
  constructor() {
    FakeHead.made.push(this);
    this.ready = FakeHead.fail ? Promise.reject(new Error('the head could not be loaded (HTTP 404)')) : Promise.resolve().then(() => void (this.loaded = true));
  }
  getMouthWorldPosition(out: THREE.Vector3): THREE.Vector3 {
    return out.set(7, 7, 7);
  }
  update(face: AvatarRendererState['face'], _head: THREE.Quaternion, bodyYaw: number): void {
    this.updates.push({ jaw: face.arkit52[25], bodyYaw });
  }
  dispose(): void {
    this.disposed = true;
  }
}

const load = vi.fn(async () => ({ RealisticHead: FakeHead as unknown as new () => RealisticHead }));
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const make = (): SwitchingAvatarRenderer => new SwitchingAvatarRenderer({ displayName: 'Friend', accentColor: 0x3366ff, isLocal: false }, load);
const state = (): AvatarRendererState => ({
  pose: { position: [0, 1.5, 0], quaternion: [0, 0, 0, 1] } as AvatarRendererState['pose'],
  face: createNeutralFaceFrame(0),
  displayName: 'Friend',
  muted: false,
  isLocal: false,
  accentColor: 0x3366ff,
});

afterEach(() => {
  FakeHead.made = [];
  FakeHead.fail = false;
  load.mockClear();
});

describe('SwitchingAvatarRenderer', () => {
  it('is the simple bust, and downloads nothing, until the realistic head is chosen', async () => {
    const renderer = make();
    await settle();
    expect(load).not.toHaveBeenCalled();
    expect(renderer.showing).toBe('bust');
    renderer.update(state(), 0.014);
    expect(realisticHeadStatus()).toBe('');
    renderer.dispose();
  });

  it('shows the realistic head in place of the bust once it has loaded, with the same face', async () => {
    const renderer = make();
    const before = renderer.object.children.length;
    setAvatarSettings({ head: 'realistic' });
    expect(renderer.showing).toBe('bust');
    expect(realisticHeadStatus()).toBe('Loading…');
    await settle();
    const head = FakeHead.made[0];
    expect(renderer.showing).toBe('realistic');
    expect(renderer.object.children).toContain(head.object);
    expect(realisticHeadStatus()).toBe('Shown');
    const s = state();
    s.face.arkit52[25] = 99;
    renderer.update(s, 0.014);
    expect(head.updates).toHaveLength(1);
    expect(head.updates[0].jaw).toBe(99);
    expect(renderer.getMouthWorldPosition(new THREE.Vector3()).x).toBe(7);

    setAvatarSettings({ head: 'bust' });
    expect(renderer.showing).toBe('bust');
    expect(head.disposed).toBe(true);
    expect(renderer.object.children).toHaveLength(before);
    expect(renderer.getMouthWorldPosition(new THREE.Vector3()).x).not.toBe(7);
    renderer.dispose();
  });

  it('stays with the bust and says why when the head cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    FakeHead.fail = true;
    const renderer = make();
    setAvatarSettings({ head: 'realistic' });
    await settle();
    expect(renderer.showing).toBe('bust');
    expect(realisticHeadStatus()).toBe('Not shown: the head could not be loaded (HTTP 404)');
    expect(FakeHead.made[0].disposed).toBe(true);
    renderer.update(state(), 0.014);
    renderer.dispose();
    warn.mockRestore();
  });

  it('drops a head that arrives after the player chose the bust again, or after it was disposed', async () => {
    const renderer = make();
    setAvatarSettings({ head: 'realistic' });
    setAvatarSettings({ head: 'bust' });
    await settle();
    expect(FakeHead.made).toHaveLength(0);
    expect(renderer.showing).toBe('bust');
    setAvatarSettings({ head: 'realistic' });
    renderer.dispose();
    await settle();
    expect(FakeHead.made).toHaveLength(0);
  });
});
