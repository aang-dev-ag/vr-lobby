import { describe, expect, it } from 'vitest';
import {
  AVATAR_FLAG_HAS_EYE_GAZE,
  AVATAR_FLAG_HAS_FACE,
  AVATAR_FLAG_SPEAKING,
  type AvatarPacket,
} from '../protocol/packets.ts';
import { PoseJitterBuffer } from './jitterBuffer.ts';

function makePacket(seq: number, xMm: number, yawRad = 0, withFace = false): AvatarPacket {
  const arkit52 = withFace ? new Uint8Array(52).fill(Math.min(255, seq * 10)) : undefined;
  return {
    peerId: 1,
    flags: AVATAR_FLAG_HAS_EYE_GAZE | AVATAR_FLAG_SPEAKING | (withFace ? AVATAR_FLAG_HAS_FACE : 0),
    seq: seq & 0xffff,
    mediaTsMs: seq * 33,
    deltaPosMm: [xMm, 0, 0],
    deltaRotQuat: [0, Math.sin(yawRad / 2), 0, Math.cos(yawRad / 2)],
    eyeGaze: [0, 0],
    blinkFlags: 63 << 2,
    ...(arkit52 ? { arkit52 } : {}),
  };
}

describe('PoseJitterBuffer', () => {
  it('interpolates smoothly between snapshots behind playout delay', () => {
    const jb = new PoseJitterBuffer({ playoutDelayMs: 60 });
    jb.pushPacket(makePacket(1, 0, 0, true), 100);
    jb.pushPacket(makePacket(2, 100, 0.2, true), 140);
    jb.pushPacket(makePacket(3, 200, 0.4, true), 180);

    // At now=180, targetTime = 120 -> halfway between seq 1 (100ms) and seq 2 (140ms)
    const sample = jb.sample(180);
    expect(sample).not.toBeNull();
    expect(sample!.extrapolating).toBe(false);
    expect(sample!.stale).toBe(false);
    expect(sample!.posMeters[0]).toBeCloseTo(0.05, 4);
    expect(sample!.face.arkit52[0]).toBe(15);
  });

  it('drops out-of-order packets with wrap-aware u16 sequence numbers', () => {
    const jb = new PoseJitterBuffer();
    expect(jb.pushPacket(makePacket(65534, 0), 0)).toBe(true);
    expect(jb.pushPacket(makePacket(65533, 100), 10)).toBe(false);
    expect(jb.pushPacket(makePacket(0, 200), 33)).toBe(true);
    expect(jb.pushPacket(makePacket(65535, 300), 40)).toBe(false);
    expect(jb.outOfOrderDrops).toBe(2);
  });

  it('dead-reckons with velocity damping and caps extrapolation at <= 120 ms', () => {
    const jb = new PoseJitterBuffer({ playoutDelayMs: 60, maxExtrapolateMs: 120, dampingTauMs: 55 });
    jb.pushPacket(makePacket(1, 0), 0);
    jb.pushPacket(makePacket(2, 100), 50); // 2 m/s along +X

    // targetTime = 160 - 60 = 100 -> 50 ms past latest snapshot
    const ex = jb.sample(160)!;
    expect(ex.extrapolating).toBe(true);
    expect(ex.stale).toBe(false);
    expect(ex.posMeters[0]).toBeGreaterThan(0.1);
    expect(ex.posMeters[0]).toBeLessThan(0.2);

    // targetTime = 500 - 60 = 440 -> well past 120 ms cap -> clamped & stale
    const capped = jb.sample(500)!;
    expect(capped.extrapolating).toBe(false);
    expect(capped.stale).toBe(true);

    // Verify displacement stops increasing beyond maxExtrapolateMs
    const later = jb.sample(900)!;
    expect(later.posMeters[0]).toBeCloseTo(capped.posMeters[0], 6);
  });
});
