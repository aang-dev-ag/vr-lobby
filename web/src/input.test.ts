import { Vector3 } from 'three';
import { describe, expect, it, vi } from 'vitest';
import { PoseJitterBuffer } from './avatar/jitterBuffer.ts';
import { UPDATE_NOTICE_MS, UPDATE_WAITING_NOTICE, shouldAutoUpdate, shouldTriggerAutoJoin, waitForQuiet, watchForUpdates } from './live/hotUpdate.ts';
import { AVATAR_FLAG_HAS_HANDS, HAND_JOINTS_BYTES, HAND_JOINT_COUNT, decodeAvatarPacket, encodeAvatarPacket } from './protocol/packets.ts';
import {
  RECENTER_HOLD_SEC,
  resolveHandedness,
  routeGizmoStick,
  selectXRInputSources,
  stepHoldTrigger,
} from './scene/xrInputs.ts';
import { CLICK_HOLD_RAD, rayHoldsAnchor, steadyAim, TREMOR_RAD } from './scene/rayHold.ts';
import { describeCaptureTarget, agentInputMessage } from './screen/desktopAgent.ts';
import { ScrollLock, nextTriggerState, readThumbstick, readTrigger } from './xr/gamepad.ts';
import { handPoseToWire, jointsRelativeToWrist, wireToHandPose } from './xr/hands.ts';

describe('scroll lock', () => {
  it('holds from an off-axis scroll until the stick is back at the centre', () => {
    const lock = new ScrollLock();
    expect(lock.turn(0.4, -0.7, true, null)).toBe(0);
    // Drifted sideways, and the ray has left the panel.
    expect(lock.turn(0.9, -0.1, false, null)).toBe(0);
    lock.turn(0, 0, true, null);
    expect(lock.turn(0.9, 0, true, null)).toBe(0.9);
  });

  it('leaves a sideways push, or one over nothing that scrolls, to turn', () => {
    expect(new ScrollLock().turn(0.9, 0.2, true, null)).toBe(0.9);
    expect(new ScrollLock().turn(0.4, -0.7, false, null)).toBe(0.4);
    expect(new ScrollLock().turn(0.4, -0.7, false, {})).toBe(0);
  });
});

describe('thumbstick', () => {
  it('reads the xr-standard thumbstick (axes 2/3), not the touchpad', () => {
    expect(readThumbstick([0.9, 0.9, 0, -1])).toEqual({ x: 0, y: -1 });
    expect(readThumbstick([0, 1]).y).toBeCloseTo(1, 6);
    expect(readThumbstick(undefined)).toEqual({ x: 0, y: 0 });
  });

  it('ignores drift inside the deadzone and ramps from its edge', () => {
    expect(readThumbstick([0, 0, 0.1, -0.1])).toEqual({ x: 0, y: 0 });
    const half = readThumbstick([0, 0, 0.59, 0]);
    expect(half.x).toBeCloseTo(0.5, 2);
  });
});

describe('click hold', () => {
  const origin = new Vector3(0, 1.4, 2);
  const anchor = new Vector3(0, 1.4, -0.4);
  const aim = (offRad: number) => new Vector3(Math.sin(offRad), 0, -Math.cos(offRad));

  it('keeps a shaking hand on the spot it pressed, at any distance', () => {
    expect(rayHoldsAnchor(origin, aim(0), anchor)).toBe(true);
    expect(rayHoldsAnchor(origin, aim(CLICK_HOLD_RAD * 0.9), anchor)).toBe(true);
    expect(rayHoldsAnchor(new Vector3(0, 1.4, 8), aim(-CLICK_HOLD_RAD * 0.9), anchor)).toBe(true);
  });

  it('lets a deliberate move become a drag', () => {
    expect(rayHoldsAnchor(origin, aim(CLICK_HOLD_RAD * 1.2), anchor)).toBe(false);
  });
});

describe('tremor', () => {
  const origin = new Vector3(0, 1.4, 2);
  const aim = (offRad: number) => new Vector3(Math.sin(offRad), 0, -Math.cos(offRad));
  const held = aim(0).multiplyScalar(2.4).add(origin);
  const offOf = (direction: Vector3) => Math.atan2(direction.x, -direction.z);
  const steady = (offRad: number) => offOf(steadyAim(origin, aim(offRad), held, new Vector3()));

  it('does not move the pointer while the hand only shakes', () => {
    expect(steady(TREMOR_RAD * 0.9)).toBeCloseTo(0, 9);
    expect(steady(-TREMOR_RAD * 0.9)).toBeCloseTo(0, 9);
  });

  it('follows a deliberate move from behind, without a jump', () => {
    expect(steady(TREMOR_RAD * 1.1)).toBeCloseTo(TREMOR_RAD * 0.1, 5);
    expect(steady(-0.5)).toBeCloseTo(-0.5 + TREMOR_RAD, 3);
  });

  it('points along the ray when nothing was held', () => {
    expect(offOf(steadyAim(origin, aim(0.2), origin, new Vector3()))).toBeCloseTo(0.2, 9);
  });
});

describe('trigger', () => {
  const run = (pulls: number[], start: boolean | null = false) => {
    let state = start;
    return pulls.map((p) => (state = nextTriggerState(state, p)));
  };

  it('presses before the physical click and does not flicker around the threshold', () => {
    expect(run([0.3, 0.6, 0.8, 0.65, 0.72, 0.5, 0.6])).toEqual([false, false, true, true, true, false, false]);
  });

  it('ignores a trigger already held when first seen until it is let go', () => {
    expect(run([1, 0.6, 0.1, 0.9], null)).toEqual([null, null, false, true]);
  });

  it('reads controllers but leaves tracked hands to their pinch events', () => {
    const gamepad = { buttons: [{ value: 0.8 }] };
    expect(readTrigger({ profiles: ['valve-index', 'generic-trigger-squeeze'], gamepad })).toBe(0.8);
    expect(readTrigger({ profiles: ['generic-hand-select', 'generic-hand'], gamepad })).toBeNull();
    expect(readTrigger({ profiles: [], gamepad: null })).toBeNull();
  });
});

describe('hand wire format', () => {
  it('round-trips a tracked hand through packet encode/decode within 1 mm', () => {
    // A hand rotated 90° about Y: joints fan out along world +X.
    const s = Math.SQRT1_2;
    const wristQuat: [number, number, number, number] = [0, s, 0, s];
    const positions = new Float32Array(HAND_JOINT_COUNT * 3);
    for (let j = 0; j < HAND_JOINT_COUNT; j++) {
      positions[j * 3] = 0.3 + j * 0.007;
      positions[j * 3 + 1] = 1.1 + (j % 5) * 0.004;
      positions[j * 3 + 2] = -0.4;
    }
    const joints = jointsRelativeToWrist(positions, wristQuat);
    // A +90° yaw turns the wrist's local +Z to world +X.
    expect(joints[0]).toBeCloseTo(0, 5);
    expect(joints[2]).toBeCloseTo(0.007, 5);

    const pose = { wristPos: [0.3, 1.1, -0.4] as [number, number, number], wristQuat, joints };
    const bytes = encodeAvatarPacket({
      peerId: 0,
      flags: AVATAR_FLAG_HAS_HANDS,
      seq: 1,
      mediaTsMs: 0,
      deltaPosMm: [0, 0, 0],
      deltaRotQuat: [0, 0, 0, 1],
      eyeGaze: [0, 0],
      blinkFlags: 0,
      hands: { left: handPoseToWire(pose) },
    });
    const back = wireToHandPose(decodeAvatarPacket(bytes)!.hands!.left!);
    expect(back.wristPos[0]).toBeCloseTo(0.3, 3);
    expect(back.joints).not.toBeNull();
    for (let i = 0; i < joints.length; i++) {
      expect(Math.abs(back.joints![i] - joints[i])).toBeLessThanOrEqual(0.001);
    }
  });

  it('carries hands through the jitter buffer and interpolates wrist and joints', () => {
    const jb = new PoseJitterBuffer({ playoutDelayMs: 0 });
    const j0 = new Int8Array(HAND_JOINTS_BYTES).fill(0);
    const j1 = new Int8Array(HAND_JOINTS_BYTES).fill(10); // 20 mm = 0.02 m
    const packet = (seq: number, x: number, joints?: Int8Array) => ({
      peerId: 0,
      flags: AVATAR_FLAG_HAS_HANDS,
      seq,
      mediaTsMs: seq * 33,
      deltaPosMm: [0, 0, 0] as [number, number, number],
      deltaRotQuat: [0, 0, 0, 1] as [number, number, number, number],
      eyeGaze: [0, 0] as [number, number],
      blinkFlags: 0,
      hands: {
        right: {
          wristPosMm: [x, 0, 0] as [number, number, number],
          wristRotQuat: [0, 0, 0, 1] as [number, number, number, number],
          ...(joints ? { joints } : {}),
        },
      },
    });
    jb.pushPacket(packet(1, 0, j0), 1000);
    jb.pushPacket(packet(2, 100, j1), 1100);
    const mid = jb.sample(1050)!;
    expect(mid.hands.left).toBeNull();
    expect(mid.hands.right!.wristPos[0]).toBeCloseTo(0.05, 4);
    expect(mid.hands.right!.joints![0]).toBeCloseTo(0.01, 4);
    const firstJointBuf = mid.hands.right!.joints;

    const quarter = jb.sample(1025)!;
    expect(quarter.hands.right!.wristPos[0]).toBeCloseTo(0.025, 4);
    expect(quarter.hands.right!.joints![0]).toBeCloseTo(0.005, 4);
    expect(quarter.hands.right!.joints).toBe(firstJointBuf); // reuses scratch buffer
  });
});

describe('XR input selection and hold recalibration', () => {
  it('ignores handedness none and prevents auxiliary sources from stealing right', () => {
    expect(resolveHandedness('left')).toBe('left');
    expect(resolveHandedness('right')).toBe('right');
    expect(resolveHandedness('none')).toBeNull();
    expect(resolveHandedness(undefined)).toBeNull();

    const gaze = { id: 'gaze', handedness: 'none' };
    const leftHand = { id: 'l-hand', handedness: 'left', hand: {} };
    const leftCtrl = { id: 'l-ctrl', handedness: 'left', gamepad: {} };
    const rightCtrl = { id: 'r-ctrl', handedness: 'right', gamepad: {} };
    const grouped = selectXRInputSources([gaze, leftHand, leftCtrl, rightCtrl]);
    expect(grouped.right.gamepadSource).toBe(rightCtrl);
    expect(grouped.right.pointerSource).toBe(rightCtrl);
    expect(grouped.left.handSource).toBe(leftHand);
    expect(grouped.left.gamepadSource).toBe(leftCtrl);
    expect(grouped.left.pointerSource).toBe(leftCtrl);
  });

  it('requires a continuous hold to recalibrate and fires once per hold', () => {
    let s = stepHoldTrigger(true, 0.25, 0, false);
    expect(s.fired).toBe(false);
    expect(s.heldSec).toBeCloseTo(0.25, 6);

    s = stepHoldTrigger(true, RECENTER_HOLD_SEC, s.heldSec, s.triggered);
    expect(s.fired).toBe(true);
    expect(s.triggered).toBe(true);

    // Holding past threshold does not re-fire until released.
    s = stepHoldTrigger(true, 0.2, s.heldSec, s.triggered);
    expect(s.fired).toBe(false);

    // Release resets state.
    s = stepHoldTrigger(false, 0.016, s.heldSec, s.triggered);
    expect(s).toEqual({ heldSec: 0, triggered: false, fired: false });
  });

  it('keeps the turning stick sideways axis turning the player while holding a gizmo', () => {
    expect(routeGizmoStick(false, false, true, { x: 0.7, y: -0.4 })).toEqual({ x: 0.7, y: -0.4 });
    expect(routeGizmoStick(true, false, true, { x: 0.8, y: -0.2 })).toEqual({ x: 0.8, y: 0 });
    expect(routeGizmoStick(true, true, true, { x: 0.2, y: -0.9 })).toEqual({ x: 0, y: 0 });
    expect(routeGizmoStick(true, false, false, { x: 0.8, y: -0.2 })).toEqual({ x: 0, y: 0 });
    expect(routeGizmoStick(true, true, false, { x: 0.2, y: -0.9 })).toEqual({ x: 0, y: 0 });
  });
});

describe('live update and autoJoin guards', () => {
  it('applies live updates by itself unless ?autoupdate=0 is passed', () => {
    expect(shouldAutoUpdate('')).toBe(true);
    expect(shouldAutoUpdate('?autoupdate=1')).toBe(true);
    expect(shouldAutoUpdate('?autoupdate=0')).toBe(false);
  });

  it('waits until the player has been idle for the whole quiet period', async () => {
    const start = performance.now();
    let lastInput = start;
    const wait = waitForQuiet({
      busy: () => performance.now() - start < 60,
      quietMs: () => 50,
      cancelled: () => false,
      lastInputMs: () => lastInput,
      pollMs: 5,
    });
    setTimeout(() => (lastInput = performance.now()), 90);
    expect(await wait).toBe(true);
    expect(performance.now() - start).toBeGreaterThanOrEqual(135);
  });

  it('gives up waiting when cancelled', async () => {
    const opts = { busy: () => true, quietMs: () => 0, cancelled: () => true, lastInputMs: () => 0 };
    expect(await waitForQuiet(opts)).toBe(false);
  });

  it('ignores autoJoin interactions inside HUD or form controls', () => {
    const dockTarget = { closest: (sel: string) => (sel.includes('#control-dock') ? {} : null) };
    const topHudTarget = { closest: (sel: string) => (sel.includes('.hud-top') ? {} : null) };
    const inputTarget = { closest: (sel: string) => (sel.includes('input') ? {} : null) };
    const canvasTarget = { closest: () => null };
    expect(shouldTriggerAutoJoin(dockTarget)).toBe(false);
    expect(shouldTriggerAutoJoin(topHudTarget)).toBe(false);
    expect(shouldTriggerAutoJoin(inputTarget)).toBe(false);
    expect(shouldTriggerAutoJoin(canvasTarget)).toBe(true);
    expect(shouldTriggerAutoJoin(null)).toBe(true);
  });
});

describe('an update that has to wait', () => {
  it('is mentioned to the player once, and only while it waits', async () => {
    vi.useFakeTimers();
    let visible = (): void => {};
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('document', { addEventListener: (...args: [string, () => void]) => (visible = args[1]), removeEventListener: () => {} });
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ buildId: 'next' }) }));
    const told: string[] = [];
    let finish: (done: boolean) => void = () => {};
    const stop = watchForUpdates(
      () => new Promise<boolean>((resolve) => (finish = resolve)),
      (notice) => told.push(notice),
      // Only the looks this test asks for.
      UPDATE_NOTICE_MS * 1000,
    );
    try {
      visible();
      await vi.advanceTimersByTimeAsync(UPDATE_NOTICE_MS - 1);
      expect(told).toEqual([]);
      await vi.advanceTimersByTimeAsync(UPDATE_NOTICE_MS * 3);
      expect(told).toEqual([UPDATE_WAITING_NOTICE]);
      finish(true);
      // One that goes in at once is not mentioned.
      await vi.advanceTimersByTimeAsync(0);
      const first = finish;
      visible();
      await vi.waitFor(() => expect(finish).not.toBe(first));
      finish(true);
      await vi.advanceTimersByTimeAsync(UPDATE_NOTICE_MS * 2);
      expect(told).toHaveLength(1);
    } finally {
      stop();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe('desktop agent messages', () => {
  it('parses the native id and surface from a Chromium capture track', () => {
    expect(describeCaptureTarget('window:132456:0', { displaySurface: 'window', width: 1280, height: 720 })).toEqual({
      surface: 'window',
      nativeId: 132456,
      width: 1280,
      height: 720,
    });
    expect(describeCaptureTarget('screen:0:0', {}).surface).toBe('monitor');
    expect(describeCaptureTarget('web-contents-media-stream://1', { displaySurface: 'browser' }).nativeId).toBeNull();
    expect(describeCaptureTarget('', {}).surface).toBe('unknown');
  });

  it('clamps coordinates and scroll so a peer cannot send out-of-range input', () => {
    expect(agentInputMessage({ action: 'move', u: -3, v: 9 })).toEqual({ t: 'move', u: 0, v: 1 });
    expect(agentInputMessage({ action: 'down', u: 0.5, v: 0.5 })).toEqual({
      t: 'button',
      u: 0.5,
      v: 0.5,
      button: 'left',
      down: true,
    });
    expect(agentInputMessage({ action: 'scroll', u: 0.5, v: 0.5, dy: 500 })).toMatchObject({ dy: 10 });
  });
});

describe('helper installer pairing', () => {
  it('fills in the page origin and rejects anything that is not a plain origin', async () => {
    const { personaliseInstaller } = await import('./screen/helperInstaller.ts');
    expect(personaliseInstaller("$origin = '__VRL_ORIGIN__'", 'https://example.github.io')).toBe(
      "$origin = 'https://example.github.io'",
    );
    expect(() => personaliseInstaller("'__VRL_ORIGIN__'", "https://x.io'; calc; '")).toThrow();
    expect(() => personaliseInstaller('no slot', 'https://example.github.io')).toThrow();
  });

  it("pins the update address to the page's own folder", async () => {
    const { personaliseInstaller } = await import('./screen/helperInstaller.ts');
    const fill = (page: string): string =>
      personaliseInstaller('__VRL_ORIGIN__ [__VRL_UPDATE_URL__]', 'https://example.github.io', page);
    expect(fill('https://example.github.io/vr-lobby/?x=1#invite=tc1')).toBe(
      'https://example.github.io [https://example.github.io/vr-lobby/desktop-agent.ps1]',
    );
    expect(fill('https://evil.example/vr-lobby/')).toBe('https://example.github.io []');
    expect(fill("https://example.github.io/a';calc;'/")).toBe('https://example.github.io []');
  });

  it('names a downloaded setup after the helper version inside it', async () => {
    const { installerDownloadName, installerVersion } = await import('./screen/helperInstaller.ts');
    const setup = '@echo off\r\nrem vr-lobby helper version 12\r\nsetlocal\r\n';
    expect(installerVersion(setup)).toBe(12);
    expect(installerDownloadName(12)).toBe('vr-lobby-helper-setup-v12.cmd');
    // Setups from before the line existed count as older than any version the page expects.
    expect(installerVersion('@echo off\r\nsetlocal\r\n')).toBe(0);
  });

  it('speaks the helper version that is published with the page', async () => {
    const { FROM_HELPER, HELPER_VERSION } = await import('./screen/helperMessages.ts');
    const { default: script } = await import('../../tools/desktop-agent/desktop-agent.ps1?raw');
    expect(/^\$ProtocolVersion = (\d+)/m.exec(script)?.[1]).toBe(String(HELPER_VERSION));
    // And reads all it says, but for the answers to what this page does not ask yet.
    const said = new Set([...script.matchAll(/@\{ t = '(\w+)'/g)].map((found) => found[1]));
    expect([...said].sort()).toEqual([...FROM_HELPER, 'clipboard', 'monitors'].sort());
  });

  it('only probes/connects/launches the helper when opted in or given a manual token', async () => {
    const { helperSharePlan } = await import('./screen/desktopAgent.ts');
    expect(helperSharePlan({ optedIn: false, hasToken: false })).toEqual({
      connect: false,
      launchIfStopped: false,
    });
    expect(helperSharePlan({ optedIn: false, hasToken: true })).toEqual({
      connect: true,
      launchIfStopped: false,
    });
    expect(helperSharePlan({ optedIn: true, hasToken: false })).toEqual({
      connect: true,
      launchIfStopped: true,
    });
    expect(helperSharePlan({ optedIn: true, hasToken: true })).toEqual({
      connect: true,
      launchIfStopped: true,
    });
  });
});
