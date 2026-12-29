import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import perfBudgets from '../../perf-budgets.json';
import { SpatialVoiceEngine } from '../audio/spatialVoice.ts';
import { FrameStats } from '../diag/frameStats.ts';
import type { QuatTuple } from '../protocol/packets.ts';
import { BACKDROPS } from '../scene/backdrops.ts';
import { GRAPHICS_PROFILES, profileFramebufferScale } from '../scene/graphicsProfile.ts';
import { wristQuatFromJointMatrices } from '../scene/lobbyScene.ts';
import { createLocalScreens } from '../screen/localScreens.ts';
import { createPinnedPanels, type PanelSource } from '../screen/pinnedPanels.ts';
import { createCrispScreenMaterial } from '../screen/virtualScreen.ts';
import { DEFAULT_COMFORT } from '../xr/comfort.ts';
import { jointsRelativeToWrist } from '../xr/hands.ts';
import { wristMenuDrawKey, type WristMenuKeyInput } from '../xr/wristMenuKey.ts';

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

function makeWristKeyInput(onlyView: WristMenuKeyInput['onlyView'], revision: number): WristMenuKeyInput {
  return {
    worn: true,
    onlyView,
    hovered: null,
    drawer: onlyView && onlyView !== 'menu' ? onlyView : null,
    drawerWanted: onlyView !== null && onlyView !== 'menu',
    drawerOut: onlyView !== null && onlyView !== 'menu' ? 1 : 0,
    selectedId: 'synthwave',
    thumbnailCount: 8,
    agentTab: 'provider',
    agentPage: 0,
    screenPage: 0,
    diagTab: 'overview',
    settingsTab: 'moving',
    hasDiagDraw: true,
    hasAgentConfig: true,
    gameSlots: 4,
    state: {
      gameTable: false,
      gamesLabel: 'Games',
      gamesStatus: 'Off',
      helperLabel: 'Helper',
      helperStatus: 'Idle',
      talkLabel: 'Talk',
      talkStatus: 'Ready',
      pictureLabel: 'Shot',
      pictureStatus: '',
      dictation: null,
      voices: true,
      agentTarget: 'Auto',
      chatLabel: 'Chat',
      panelLabel: 'Panel',
      panelUnread: false,
      savedGames: [
        { title: 'Game A', running: false },
        { title: 'Game B', running: false },
      ],
      agentConfig: {
        providers: [{ id: 'p1', name: 'Provider', active: true }],
        model: { current: 'm1', currentLabel: 'Model', options: [{ value: 'm1', name: 'Model' }] },
        effort: { current: 'high', currentLabel: 'High', options: [{ value: 'high', name: 'High' }] },
        busy: false,
      },
      screen: {
        status: 'Idle',
        sources: [{ id: 's1', label: 'Desktop 1', state: 'off' }],
        mouse: false,
        mouseStatus: 'Off',
      },
      diagnostics: { revision, note: '' },
      settings: { ...DEFAULT_COMFORT },
    },
  };
}

function measureMedianUs(warmup: number, batchIterations: number, fn: (i: number) => void, batches = 5): number {
  for (let i = 0; i < warmup; i++) fn(i);
  const samples: number[] = [];
  for (let b = 0; b < batches; b++) {
    const start = performance.now();
    for (let i = 0; i < batchIterations; i++) fn(i);
    samples.push(((performance.now() - start) * 1000) / batchIterations);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)]!;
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

  it('keeps non-diagnostics standalone wrist drawers unchanged across 120 diagnostics ticks', () => {
    const nonDiag: Array<Exclude<WristMenuKeyInput['onlyView'], null | 'menu' | 'diagnostics'>> = [
      'games',
      'backgrounds',
      'agent',
      'screen',
      'settings',
      'try',
    ];
    for (const view of nonDiag) {
      const initial = wristMenuDrawKey(makeWristKeyInput(view, 0));
      let changes = 0;
      for (let rev = 1; rev <= 120; rev++) {
        if (wristMenuDrawKey(makeWristKeyInput(view, rev)) !== initial) changes++;
      }
      expect(changes, `drawer "${view}" changed on diagnostics ticks`).toBeLessThanOrEqual(
        BUDGETS.cpuHotPaths.wristMenuIdleRedrawsOnDiagTicks,
      );
    }

    expect(wristMenuDrawKey(makeWristKeyInput('menu', 1))).not.toBe(wristMenuDrawKey(makeWristKeyInput('menu', 0)));
    expect(wristMenuDrawKey(makeWristKeyInput('diagnostics', 1))).not.toBe(
      wristMenuDrawKey(makeWristKeyInput('diagnostics', 0)),
    );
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
      engine.updateListener(pos, fwd, up);
      engine.setPeerPosition('peer-1', mouth);
    }
    const totalWrites = allParams.reduce((sum, p) => sum + p.setTargetAtTime.mock.calls.length, 0);
    expect(totalWrites).toBeLessThanOrEqual(BUDGETS.cpuHotPaths.spatialVoiceUnchangedParamWrites);
    engine.dispose();
  });
});

describe('performance gate: hot-path CPU microbenchmarks', () => {
  it('keeps wristMenuDrawKey under per-call ceiling', () => {
    const input = makeWristKeyInput('games', 10);
    const avgUs = measureMedianUs(200, 1000, () => {
      wristMenuDrawKey(input);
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

    const avgUs = measureMedianUs(200, 1000, () => {
      wristQuatFromJointMatrices(matrices, quatOut);
      jointsRelativeToWrist(positions, quatOut, jointsOut);
    });
    expect(avgUs).toBeLessThanOrEqual(BUDGETS.cpuHotPaths.handSkeletonPoseUsMax);
  });

  it('keeps FrameStats.frame under per-frame ceiling', () => {
    const stats = new FrameStats();
    const avgUs = measureMedianUs(500, 2000, (i) => {
      stats.frame(i * 12.5, 1.0);
    });
    expect(avgUs).toBeLessThanOrEqual(BUDGETS.cpuHotPaths.frameStatsTickUsMax);
  });
});
