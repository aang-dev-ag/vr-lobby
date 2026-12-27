import { Euler, Quaternion, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { BACKDROPS, DEFAULT_BACKDROP_ID, findBackdrop } from '../scene/backdrops.ts';
import { isControlMessage, type QuatTuple, type Vec3Tuple } from '../protocol/packets.ts';
import type { HandPose } from './hands.ts';
import { GAME_SLOTS, MENU_EDGE_U, backTurnedToFace, targetAt, targetCenter, type MenuTarget } from './wristMenu.ts';

describe('backdrops', () => {
  it('have unique ids that are valid on the wire', () => {
    expect(new Set(BACKDROPS.map((b) => b.id)).size).toBe(BACKDROPS.length);
    expect(findBackdrop(DEFAULT_BACKDROP_ID)).not.toBeNull();
    for (const b of BACKDROPS) expect(isControlMessage({ type: 'backdrop_change', backdrop: b.id })).toBe(true);
  });
});

describe('wrist menu layout', () => {
  const main: MenuTarget[] = ['game_table', 'load_games', 'update_helper', 'talk_to_agent', 'agent_target', 'agent_chat', 'drawer:games', 'drawer:backgrounds'];
  const games: MenuTarget[] = Array.from({ length: GAME_SLOTS }, (_, i) => `saved_game:${i}` as const);
  const backgrounds: MenuTarget[] = BACKDROPS.map((b) => `background:${b.id}` as const);

  it('has every control of the menu itself where it can be pressed, whatever drawer is out', () => {
    for (const drawer of [null, 'games', 'backgrounds'] as const) {
      for (const target of main) {
        const c = targetCenter(target, drawer)!;
        expect(c.u).toBeLessThan(MENU_EDGE_U);
        expect(c.v).toBeLessThan(1);
        expect(targetAt(c.u, c.v, drawer)).toBe(target);
      }
    }
  });

  it('has the saved games and the backgrounds each in a drawer, right of the menu', () => {
    for (const [drawer, inside, other] of [['games', games, backgrounds], ['backgrounds', backgrounds, games]] as const) {
      for (const target of inside) {
        const c = targetCenter(target, drawer)!;
        expect(c.u).toBeGreaterThan(MENU_EDGE_U);
        expect(c.u).toBeLessThan(1);
        expect(c.v).toBeLessThan(1);
        expect(targetAt(c.u, c.v, drawer)).toBe(target);
        // Nothing of a drawer can be pressed while it is in.
        expect(targetAt(c.u, c.v)).toBeNull();
        expect(targetCenter(target)).toBeNull();
      }
      for (const target of other) expect(targetCenter(target, drawer)).toBeNull();
    }
  });

  it('has a button for the panel of a hosted agent only while there is one, beside those of its row', () => {
    expect(targetCenter('agent_panel')).toBeNull();
    const row = (['agent_target', 'agent_chat', 'agent_panel'] as const).map((t) => targetCenter(t, null, true)!);
    expect(row[0].u).toBeLessThan(row[1].u);
    expect(row[1].u).toBeLessThan(row[2].u);
    expect(new Set(row.map((c) => c.v)).size).toBe(1);
    // Without it that spot belongs to the conversation, as before.
    expect(targetAt(row[2].u, row[2].v)).toBe('agent_chat');
    for (const drawer of [null, 'games', 'backgrounds'] as const) {
      for (const target of [...main, 'agent_panel' as const]) {
        const c = targetCenter(target, drawer, true)!;
        expect(c.u).toBeLessThan(MENU_EDGE_U);
        expect(targetAt(c.u, c.v, drawer, true)).toBe(target);
      }
    }
  });

  it('presses nothing between the controls or outside the panel', () => {
    const table = targetCenter('game_table')!;
    const helper = targetCenter('update_helper')!;
    expect(targetAt(table.u, (table.v + helper.v) / 2 + 0.02)).toBeNull();
    expect(targetAt(MENU_EDGE_U + 0.005, 0.5, 'games')).toBeNull();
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
