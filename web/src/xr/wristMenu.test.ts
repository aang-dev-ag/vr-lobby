import { Euler, Quaternion, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { BACKDROPS, DEFAULT_BACKDROP_ID, findBackdrop } from '../scene/backdrops.ts';
import { isControlMessage, type QuatTuple, type Vec3Tuple } from '../protocol/packets.ts';
import type { HandPose } from './hands.ts';
import { GAME_SLOTS, backTurnedToFace, targetAt, targetCenter, type MenuTarget } from './wristMenu.ts';

describe('backdrops', () => {
  it('have unique ids that are valid on the wire, and all fit on the menu', () => {
    expect(new Set(BACKDROPS.map((b) => b.id)).size).toBe(BACKDROPS.length);
    expect(findBackdrop(DEFAULT_BACKDROP_ID)).not.toBeNull();
    for (const b of BACKDROPS) expect(isControlMessage({ type: 'backdrop_change', backdrop: b.id })).toBe(true);
    const targets: MenuTarget[] = ['game_table', 'load_games', 'update_helper', 'talk_to_agent', 'agent_target', 'agent_chat', ...Array.from({ length: GAME_SLOTS }, (_, i) => `saved_game:${i}` as const), ...BACKDROPS.map((b) => `background:${b.id}` as const)];
    for (const target of targets) {
      const c = targetCenter(target)!;
      expect(c.v).toBeLessThan(1);
      expect(targetAt(c.u, c.v)).toBe(target);
    }
  });

  it('presses nothing between the controls or outside the panel', () => {
    // The titles of the saved games and of the backgrounds.
    expect(targetAt(0.5, 0.395)).toBeNull();
    expect(targetAt(0.5, 0.576)).toBeNull();
    expect(targetAt(1.2, 0.5)).toBeNull();
  });
});

describe('wrist menu gesture', () => {
  const head = new Vector3(0, 1.6, 0);
  const pose = (euler: Euler, joints: boolean, wristPos: Vec3Tuple = [0, 1.25, -0.35]): HandPose => ({
    wristPos,
    wristQuat: new Quaternion().setFromEuler(euler).toArray() as QuatTuple,
    joints: joints ? new Float32Array(72) : null,
  });

  const tilt = Math.PI / 4;

  it('opens for the back of a tracked hand, but not the palm', () => {
    expect(backTurnedToFace('left', pose(new Euler(tilt, 0, 0), true), head)).toBe(true);
    expect(backTurnedToFace('left', pose(new Euler(0, 0, Math.PI), true), head)).toBe(false);
  });

  it('works with the hand off to the side', () => {
    // Back of the hand up and inwards, towards the face.
    const hand = pose(new Euler(0, 0, -tilt), true, [-0.4, 1.2, 0]);
    expect(backTurnedToFace('left', hand, head)).toBe(true);
  });

  it('stays closed for a flat hand pointing ahead or resting on the lap', () => {
    const flat = new Euler(0, 0, 0);
    const lap: Vec3Tuple = [-0.1, 0.95, -0.2];
    expect(backTurnedToFace('left', pose(flat, true), head)).toBe(false);
    expect(backTurnedToFace('left', pose(flat, true, lap), head)).toBe(false);
    // Laying the hand down also closes an open menu.
    expect(backTurnedToFace('left', pose(flat, true, lap), head, true)).toBe(false);
  });

  it('tolerates more drift once open, but closes when the hand turns away', () => {
    const drifted = pose(new Euler(tilt + 0.75, 0, 0), true);
    expect(backTurnedToFace('left', drifted, head)).toBe(false);
    expect(backTurnedToFace('left', drifted, head, true)).toBe(true);
    expect(backTurnedToFace('left', pose(new Euler(tilt + 1.2, 0, 0), true), head, true)).toBe(false);
  });

  it('mirrors the controller grip for left and right', () => {
    expect(backTurnedToFace('left', pose(new Euler(tilt, 0, -Math.PI / 2), false), head)).toBe(true);
    expect(backTurnedToFace('right', pose(new Euler(tilt, 0, Math.PI / 2), false), head)).toBe(true);
    // Palm towards the face, or held normally: closed.
    expect(backTurnedToFace('left', pose(new Euler(tilt, 0, Math.PI / 2), false), head)).toBe(false);
    expect(backTurnedToFace('left', pose(new Euler(0, 0, 0), false), head)).toBe(false);
  });
});
