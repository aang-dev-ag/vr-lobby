import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import perfBudgets from '../../perf-budgets.json';
import { SpatialVoiceEngine } from '../audio/spatialVoice.ts';
import { FrameStats } from '../diag/frameStats.ts';
import type { QuatTuple } from '../protocol/packets.ts';
import { BACKDROPS } from '../scene/backdrops.ts';
import { GRAPHICS_PROFILES, profileFramebufferScale } from '../scene/graphicsProfile.ts';
import { wristQuatFromJointMatrices } from '../scene/xrHands.ts';
import { createLocalScreens } from '../screen/localScreens.ts';
import { createPinnedPanels, type PanelSource } from '../screen/pinnedPanels.ts';
import { createCrispScreenMaterial } from '../screen/virtualScreen.ts';
import { jointsRelativeToWrist } from '../xr/hands.ts';
import { fetchBook } from '../xr/menu/book.ts';
import { INITIAL_UI } from '../xr/menu/menuUi.ts';
import { layoutMenu } from '../xr/menu/pages.ts';
import { MENU_H, MENU_W } from '../xr/menu/cells.ts';
import { fullMenuState } from '../xr/menu/menuState.testhelper.ts';
import { TAB_PAGES, type MenuState, type MenuView } from '../xr/menu/types.ts';
import { widgetKey } from '../xr/menu/widgets.ts';
import { WristMenu } from '../xr/wristMenu.ts';
import { makeBodyPose } from '../world/physics/noneBackend.ts';
import { createPhysicsBackend } from '../world/physics/registry.ts';
import { createWorldStore } from '../world/worldStore.ts';
import { WorldView } from '../world/worldView.ts';

interface PerfBudgets {
  target: {
    minFps: number;
    frameBudget72HzMs: number;
    frameBudget80HzMs: number;
  };
  graphics: {
    fullMaxEyeWidthPxMin: number;
    fullMaxEyeWidthPxMax: number;
    frameEyeWidthPxMin: number;
    frameEyeWidthPxMax: number;
    fullSkyFacePxMax: number;
    frameSkyFacePxMax: number;
    requireBakeSkies: boolean;
    fullFoveation: number;
    frameFoveation: number;
    fullMaxAnisotropyMax: number;
    frameMaxAnisotropyMax: number;
    crispShaderMaxTextureReads: number;
    crispShaderMaxPowCalls: number;
    cheapSkyAllowlist: string[];
  };
  cpuHotPaths: {
    wristMenuIdleRedrawsOnDiagTicks: number;
    pinnedPanelsIdlePaintsPrivate: number;
    spatialVoiceUnchangedParamWrites: number;
    wristMenuDrawKeyUsMax: number;
    handSkeletonPoseUsMax: number;
    frameStatsTickUsMax: number;
  };
}

const BUDGETS: PerfBudgets = perfBudgets;

/** What the wrist menu does every frame while it is open: lay the view out and tell whether it changed. */
function wristMenuKey(view: MenuView, state: MenuState): string {
  return layoutMenu(view, INITIAL_UI, state, { worn: true, diagReady: true }).map(widgetKey).join('|');
}

/**
 * What one call of `fn` costs, in microseconds: the fastest of many short batches. The suite runs in
 * parallel on whatever machine it is given, and a batch that was preempted, or shared its core, says
 * how busy the machine was, not what the code costs. A short batch soon gets one run to itself, so
 * the fastest one holds still under load, while code that got slower is slower in every batch.
 */
function measureBestUs(warmup: number, batchIterations: number, fn: (i: number) => void, batches = 40): number {
  for (let i = 0; i < warmup; i++) fn(i);
  let best = Infinity;
  for (let b = 0; b < batches; b++) {
    const start = performance.now();
    for (let i = 0; i < batchIterations; i++) fn(i);
    best = Math.min(best, ((performance.now() - start) * 1000) / batchIterations);
  }
  return best;
}

describe('performance gate: graphics and shader budgets', () => {
  it('keeps graphics profiles within resolution, baking, foveation, and anisotropy ceilings', () => {
    expect(BUDGETS.target.minFps).toBeGreaterThanOrEqual(72);
    expect(BUDGETS.target.frameBudget72HzMs).toBeLessThanOrEqual(13.89);
    const g = BUDGETS.graphics;
    const full = GRAPHICS_PROFILES.full;
    expect(full.maxEyeWidthPx).not.toBeNull();
    expect(full.maxEyeWidthPx!).toBeGreaterThanOrEqual(g.fullMaxEyeWidthPxMin);
    expect(full.maxEyeWidthPx!).toBeLessThanOrEqual(g.fullMaxEyeWidthPxMax);
    expect(full.bakeSkies).toBe(g.requireBakeSkies);
    expect(full.skyFacePx).toBeLessThanOrEqual(g.fullSkyFacePxMax);
    expect(full.foveation).toBe(g.fullFoveation);
    expect(full.maxAnisotropy).toBeLessThanOrEqual(g.fullMaxAnisotropyMax);

    const scaled = Math.round(3036 * profileFramebufferScale(full, 3036));
    expect(scaled).toBeGreaterThanOrEqual(g.fullMaxEyeWidthPxMin);
    expect(scaled).toBeLessThanOrEqual(g.fullMaxEyeWidthPxMax);

    const frame = GRAPHICS_PROFILES['steam-frame'];
    expect(frame.eyeWidthPx).not.toBeNull();
    expect(frame.eyeWidthPx!).toBeGreaterThanOrEqual(g.frameEyeWidthPxMin);
    expect(frame.eyeWidthPx!).toBeLessThanOrEqual(g.frameEyeWidthPxMax);
    expect(frame.bakeSkies).toBe(g.requireBakeSkies);
    expect(frame.skyFacePx).toBeLessThanOrEqual(g.frameSkyFacePxMax);
    expect(frame.foveation).toBe(g.frameFoveation);
    expect(frame.maxAnisotropy).toBeLessThanOrEqual(g.frameMaxAnisotropyMax);
  });

  it('bakes every heavy backdrop and keeps cheapSky limited to simple allowlisted shaders', () => {
    const allow = new Set(BUDGETS.graphics.cheapSkyAllowlist);
    for (const def of BACKDROPS) {
      if (def.cheapSky) {
        expect(allow.has(def.id), `backdrop "${def.id}" must not opt into cheapSky without allowlisting`).toBe(true);
        expect(def.sky, `cheapSky "${def.id}" must not call noise()`).not.toContain('noise(');
        expect(def.sky, `cheapSky "${def.id}" must not call fbm()`).not.toContain('fbm(');
        expect(def.sky, `cheapSky "${def.id}" must not contain loops`).not.toMatch(/\bfor\s*\(/);
      } else {
        expect(allow.has(def.id), `allowlisted cheapSky "${def.id}" should keep cheapSky: true`).toBe(false);
      }
    }
  });

  it('keeps the VirtualScreen crisp shader within texture-read and pow() ceilings', () => {
    const mat = createCrispScreenMaterial(0.45);
    const texReads = mat.fragmentShader.match(/\btexture(?:2D)?\s*\(/g)?.length ?? 0;
    const powCalls = mat.fragmentShader.match(/\bpow\s*\(/g)?.length ?? 0;
    expect(texReads).toBeLessThanOrEqual(BUDGETS.graphics.crispShaderMaxTextureReads);
    expect(powCalls).toBeLessThanOrEqual(BUDGETS.graphics.crispShaderMaxPowCalls);
    mat.dispose();
  });
});

describe('performance gate: zero idle churn invariants', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it('keeps every other wrist menu page unchanged across 120 diagnostics ticks', () => {
    const state = fullMenuState();
    const at = (view: MenuView, revision: number) => wristMenuKey(view, { ...state, diagnostics: { ...state.diagnostics, revision } });
    for (const view of ['menu', ...TAB_PAGES] as const) {
      const initial = at(view, 0);
      let changes = 0;
      for (let rev = 1; rev <= 120; rev++) {
        if (at(view, rev) !== initial) changes++;
      }
      expect(changes, `view "${view}" changed on diagnostics ticks`).toBeLessThanOrEqual(BUDGETS.cpuHotPaths.wristMenuIdleRedrawsOnDiagTicks);
    }
    expect(at('status', 1)).not.toBe(at('status', 0));
  });

  it('does not repaint idle private pinned panels over 800 VR frames (10 s at 80 Hz)', () => {
    const drawImage = vi.fn();
    const fillRect = vi.fn();
    const track = { contentHint: '', stop: vi.fn() } as unknown as MediaStreamTrack;
    const stream = { getVideoTracks: () => [track] } as unknown as MediaStream;
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 100,
        height: 100,
        getContext: () => ({ fillStyle: '', fillRect, drawImage }),
        captureStream: () => stream,
      }),
    });

    const screens = createLocalScreens([], '', () => {});
    const pinned = createPinnedPanels({
      screens,
      changed: () => {},
      source: (view): PanelSource => ({
        title: view,
        canvas: { width: 100, height: 100 } as HTMLCanvasElement,
        render: () => false,
        point: () => {},
        down: () => {},
        up: () => {},
        dispose: () => {},
      }),
      needsKeepalive: () => false,
      read: () => '',
      store: () => {},
    });

    pinned.pin('menu', null);
    pinned.pin('games', null);
    pinned.pin('backgrounds', null);
    drawImage.mockClear();
    fillRect.mockClear();

    for (let i = 1; i <= 800; i++) pinned.update(i * 12.5);
    expect(drawImage.mock.calls.length).toBeLessThanOrEqual(BUDGETS.cpuHotPaths.pinnedPanelsIdlePaintsPrivate);
    expect(fillRect.mock.calls.length).toBeLessThanOrEqual(BUDGETS.cpuHotPaths.pinnedPanelsIdlePaintsPrivate);
    pinned.dispose();
  });

  it('skips redundant Web Audio param writes across 120 unchanged pose updates', async () => {
    const fakeParam = () => ({ value: 0, setTargetAtTime: vi.fn() });
    const listener = {
      positionX: fakeParam(),
      positionY: fakeParam(),
      positionZ: fakeParam(),
      forwardX: fakeParam(),
      forwardY: fakeParam(),
      forwardZ: fakeParam(),
      upX: fakeParam(),
      upY: fakeParam(),
      upZ: fakeParam(),
    };
    const panner = {
      positionX: fakeParam(),
      positionY: fakeParam(),
      positionZ: fakeParam(),
      connect: vi.fn(),
      disconnect: vi.fn(),
      panningModel: '',
      distanceModel: '',
      refDistance: 0,
      maxDistance: 0,
      rolloffFactor: 0,
      coneInnerAngle: 0,
      coneOuterAngle: 0,
    };
    const fakeCtx = {
      state: 'running',
      currentTime: 1,
      listener,
      destination: {},
      resume: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
      createAnalyser: () => ({ fftSize: 256, connect: vi.fn(), disconnect: vi.fn() }),
      createPanner: () => panner,
      createGain: () => ({ gain: fakeParam(), connect: vi.fn(), disconnect: vi.fn() }),
    };

    vi.stubGlobal('AudioContext', class {
      constructor() {
        return fakeCtx;
      }
    });
    vi.stubGlobal('MediaStream', class {
      constructor(public tracks: unknown[]) {}
    });
    vi.stubGlobal('document', {
      createElement: () => ({ muted: false, autoplay: false, srcObject: null, play: () => Promise.resolve(), pause: vi.fn() }),
    });

    const engine = new SpatialVoiceEngine();
    await engine.attachRemoteTrack('peer-1', {} as MediaStreamTrack);
    const pos = new THREE.Vector3(0.5, 1.5, 1.2);
    const fwd = new THREE.Vector3(0, 0, -1);
    const up = new THREE.Vector3(0, 1, 0);
    const mouth = new THREE.Vector3(-0.6, 1.4, 1.9);

    engine.updateListener(pos, fwd, up);
    engine.setPeerPosition('peer-1', mouth);

    const allParams = [
      ...Object.values(listener),
      panner.positionX,
      panner.positionY,
      panner.positionZ,
    ];
    for (const p of allParams) p.setTargetAtTime.mockClear();

    for (let i = 0; i < 120; i++) {
      // Far enough apart that the rate limit does not stand in for the comparison of poses.
      engine.updateListener(pos, fwd, up, 1e9 + i * 100);
      engine.setPeerPosition('peer-1', mouth);
    }
    const totalWrites = allParams.reduce((sum, p) => sum + p.setTargetAtTime.mock.calls.length, 0);
    expect(totalWrites).toBeLessThanOrEqual(BUDGETS.cpuHotPaths.spatialVoiceUnchangedParamWrites);

    // A worn head never holds still: 80 frames (1 s) of movement write the listener at about 30 Hz at most.
    for (let i = 1; i <= 80; i++) engine.updateListener(pos.setX(pos.x + 0.01), fwd, up, 2e9 + i * 12.5);
    expect(listener.positionX.setTargetAtTime.mock.calls.length).toBeLessThanOrEqual(31);
    engine.dispose();
  });

  it('does not repaint unwatched direct pinned panels even when content changes at 1 Hz', () => {
    const drawImage = vi.fn();
    const fillRect = vi.fn();
    const track = { contentHint: '', stop: vi.fn() } as unknown as MediaStreamTrack;
    const stream = { getVideoTracks: () => [track] } as unknown as MediaStream;
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 100,
        height: 100,
        getContext: () => ({ fillStyle: '', fillRect, drawImage }),
        captureStream: () => stream,
      }),
    });

    const screens = createLocalScreens([], '', () => {});
    const pinned = createPinnedPanels({
      screens,
      changed: () => {},
      source: (view): PanelSource => ({
        title: view,
        canvas: { width: 100, height: 100 } as HTMLCanvasElement,
        render: () => true,
        point: () => {},
        down: () => {},
        up: () => {},
        dispose: () => {},
      }),
      needsKeepalive: () => false,
      read: () => '',
      store: () => {},
    });

    pinned.pin('menu', null);
    drawImage.mockClear();
    fillRect.mockClear();

    for (let i = 1; i <= 800; i++) pinned.update(i * 12.5);
    expect(drawImage).not.toHaveBeenCalled();
    expect(fillRect).not.toHaveBeenCalled();
    pinned.dispose();
  });

  it('batches 96 opaque untextured boxes into one InstancedMesh draw call', () => {
    const store = createWorldStore({ localPeerId: 0, engines: () => [], send: () => {} });
    const view = new WorldView({ store });
    for (let i = 0; i < 96; i++) {
      store.spawn({
        id: `brick-${i}`,
        pos: [(i % 12) * 0.25, Math.floor(i / 12) * 0.15, -2],
        shape: { kind: 'box', size: [0.2, 0.1, 0.1] },
        material: { color: `#${(i * 997 + 16).toString(16).padStart(6, '0')}` },
      });
    }
    const instanced = view.group.children.filter((c) => c instanceof THREE.InstancedMesh);
    const individual = view.group.children.filter((c) => c instanceof THREE.Mesh && !(c instanceof THREE.InstancedMesh));
    expect(instanced).toHaveLength(1);
    expect(individual).toHaveLength(0);
    view.dispose();
  });

  it('patches only the header pill when only diagnostics.summary changes', async () => {
    const clearRect = vi.fn();
    const noop = () => {};
    const grad = { addColorStop: noop };
    const ctx = {
      clearRect,
      fillRect: noop,
      beginPath: noop,
      roundRect: noop,
      rect: noop,
      arc: noop,
      moveTo: noop,
      lineTo: noop,
      closePath: noop,
      clip: noop,
      save: noop,
      restore: noop,
      scale: noop,
      fill: noop,
      stroke: noop,
      fillText: noop,
      measureText: () => ({ width: 40 }),
      drawImage: noop,
      createLinearGradient: () => grad,
      createRadialGradient: () => grad,
    };
    vi.stubGlobal('document', {
      createElement: () => ({ width: 0, height: 0, getContext: () => ctx }),
    });

    await fetchBook();
    const menu = new WristMenu(() => {});
    const base = fullMenuState();
    menu.setState({ ...base, diagnostics: { ...base.diagnostics, summary: '72 fps · all good' } });
    menu.renderView('menu');
    clearRect.mockClear();

    menu.setState({ ...base, diagnostics: { ...base.diagnostics, summary: '79 fps · all good' } });
    menu.renderView('menu');
    expect(clearRect).toHaveBeenCalledTimes(1);
    const [, , w, h] = clearRect.mock.calls[0] as [number, number, number, number];
    expect(w).toBeLessThan(MENU_W);
    expect(h).toBeLessThan(MENU_H);

    menu.renderView('menu');
    expect(clearRect).toHaveBeenCalledTimes(1);
    menu.dispose();
  });

  it('solves no physics over 800 VR frames of a room at rest', async () => {
    const backend = await createPhysicsBackend({ engine: 'rapier', gravity: [0, -9.81, 0] });
    const pose = makeBodyPose();
    pose.pos = [0, 0.1, 0];
    backend.addBody('brick', { type: 'dynamic' }, { kind: 'box', size: [0.2, 0.2, 0.2] }, 1, pose);
    for (let i = 0; i < 240; i++) backend.step(1 / 80);
    const solve = vi.spyOn((backend as unknown as { world: { step(): void } }).world, 'step');
    for (let i = 0; i < 800; i++) backend.step(1 / 80);
    expect(solve).not.toHaveBeenCalled();
    backend.dispose();
  });
});

describe('performance gate: hot-path CPU microbenchmarks', () => {
  it('keeps laying out and keying the wrist menu under its per-frame ceiling', () => {
    const state = fullMenuState();
    const avgUs = measureBestUs(200, 100, () => {
      wristMenuKey('menu', state);
    });
    expect(avgUs).toBeLessThanOrEqual(BUDGETS.cpuHotPaths.wristMenuDrawKeyUsMax);
  });

  it('keeps hand skeleton pose extraction under per-hand ceiling', () => {
    const matrices = new Float32Array(25 * 16);
    const positions = new Float32Array(25 * 3);
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, -0.8, 0.2, 'YXZ'));
    const mat = new THREE.Matrix4().compose(new THREE.Vector3(0.2, 1.1, -0.3), q, new THREE.Vector3(1, 1, 1));
    for (let j = 0; j < 25; j++) {
      matrices.set(mat.elements, j * 16);
      positions[j * 3] = (j % 5) * 0.02;
      positions[j * 3 + 1] = 1.1;
      positions[j * 3 + 2] = -0.3 - Math.floor(j / 5) * 0.03;
    }
    const quatOut: QuatTuple = [0, 0, 0, 1];
    const jointsOut = new Float32Array(24 * 3);

    const avgUs = measureBestUs(200, 100, () => {
      wristQuatFromJointMatrices(matrices, quatOut);
      jointsRelativeToWrist(positions, quatOut, jointsOut);
    });
    expect(avgUs).toBeLessThanOrEqual(BUDGETS.cpuHotPaths.handSkeletonPoseUsMax);
  });

  it('keeps FrameStats.frame under per-frame ceiling', () => {
    const stats = new FrameStats();
    const avgUs = measureBestUs(500, 500, (i) => {
      stats.frame(i * 12.5, 1.0);
    });
    expect(avgUs).toBeLessThanOrEqual(BUDGETS.cpuHotPaths.frameStatsTickUsMax);
  });
});
