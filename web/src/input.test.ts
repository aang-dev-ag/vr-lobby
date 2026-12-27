import { describe, expect, it } from 'vitest';
import { PoseJitterBuffer } from './avatar/jitterBuffer.ts';
import { AVATAR_FLAG_HAS_HANDS, HAND_JOINT_COUNT, decodeAvatarPacket, encodeAvatarPacket } from './protocol/packets.ts';
import { nextTriggerState, readThumbstick, readTrigger } from './scene/lobbyScene.ts';
import { describeCaptureTarget, encodeAgentInput } from './screen/desktopAgent.ts';
import { handPoseToWire, jointsRelativeToWrist, wireToHandPose } from './xr/hands.ts';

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

  it('carries hands through the jitter buffer and interpolates the wrist', () => {
    const jb = new PoseJitterBuffer({ playoutDelayMs: 0 });
    const packet = (seq: number, x: number) => ({
      peerId: 0,
      flags: AVATAR_FLAG_HAS_HANDS,
      seq,
      mediaTsMs: seq * 33,
      deltaPosMm: [0, 0, 0] as [number, number, number],
      deltaRotQuat: [0, 0, 0, 1] as [number, number, number, number],
      eyeGaze: [0, 0] as [number, number],
      blinkFlags: 0,
      hands: { right: { wristPosMm: [x, 0, 0] as [number, number, number], wristRotQuat: [0, 0, 0, 1] as [number, number, number, number] } },
    });
    jb.pushPacket(packet(1, 0), 1000);
    jb.pushPacket(packet(2, 100), 1100);
    const mid = jb.sample(1050)!;
    expect(mid.hands.left).toBeNull();
    expect(mid.hands.right!.wristPos[0]).toBeCloseTo(0.05, 4);
    expect(mid.hands.right!.joints).toBeNull();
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
    expect(JSON.parse(encodeAgentInput({ action: 'move', u: -3, v: 9 }))).toEqual({ t: 'move', u: 0, v: 1 });
    expect(JSON.parse(encodeAgentInput({ action: 'down', u: 0.5, v: 0.5 }))).toEqual({
      t: 'button',
      u: 0.5,
      v: 0.5,
      button: 'left',
      down: true,
    });
    expect(JSON.parse(encodeAgentInput({ action: 'scroll', u: 0.5, v: 0.5, dy: 500 })).dy).toBe(10);
  });
});

describe('helper installer pairing', () => {
  it('fills in the page origin and rejects anything that is not a plain origin', async () => {
    const { personaliseInstaller } = await import('./screen/desktopAgent.ts');
    expect(personaliseInstaller("$origin = '__VRL_ORIGIN__'", 'https://example.github.io')).toBe(
      "$origin = 'https://example.github.io'",
    );
    expect(() => personaliseInstaller("'__VRL_ORIGIN__'", "https://x.io'; calc; '")).toThrow();
    expect(() => personaliseInstaller('no slot', 'https://example.github.io')).toThrow();
  });

  it("pins the update address to the page's own folder", async () => {
    const { personaliseInstaller } = await import('./screen/desktopAgent.ts');
    const fill = (page: string): string =>
      personaliseInstaller('__VRL_ORIGIN__ [__VRL_UPDATE_URL__]', 'https://example.github.io', page);
    expect(fill('https://example.github.io/vr-lobby/?x=1#invite=tc1')).toBe(
      'https://example.github.io [https://example.github.io/vr-lobby/desktop-agent.ps1]',
    );
    expect(fill('https://evil.example/vr-lobby/')).toBe('https://example.github.io []');
    expect(fill("https://example.github.io/a';calc;'/")).toBe('https://example.github.io []');
  });

  it('expects the helper version that is published with the page', async () => {
    const { AGENT_LATEST_VERSION } = await import('./screen/desktopAgent.ts');
    const { default: script } = await import('../../tools/desktop-agent/desktop-agent.ps1?raw');
    expect(/^\$ProtocolVersion = (\d+)/m.exec(script)?.[1]).toBe(String(AGENT_LATEST_VERSION));
  });
});
