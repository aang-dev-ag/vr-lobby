import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { AgentPanel, DISTANCE_M, METRES_PER_PX, panelMiddleY } from './agentPanel.ts';
import { COUNTER_PANEL, COUNTER_STATE, PERMISSION_AGENT, TIMER_PANEL, TIMER_STATE } from './samples.ts';
import { readAgent } from './types.ts';

// Node has no canvas: the picture is checked in a browser (preview.html). Where the panel stands and
// what a ray does on it needs none.
describe('AgentPanel', () => {
  const head = new THREE.Vector3(1, 1.6, 2);

  function opened(onInput = vi.fn()) {
    const panel = new AgentPanel({ onInput });
    const scene = new THREE.Scene();
    scene.add(panel.group);
    panel.model.applyUi({ panel: COUNTER_PANEL, state: COUNTER_STATE });
    // Looking down at a wrist: the panel still stands upright, straight ahead.
    panel.open(head, new THREE.Vector3(0, -0.9, -0.1));
    return { panel, onInput };
  }

  /** A point on the panel in the room, from `u`,`v`. */
  function pointAt(panel: AgentPanel, u: number, v: number): THREE.Vector3 {
    panel.mesh.updateWorldMatrix(true, false);
    return new THREE.Vector3(u - 0.5, 0.5 - v, 0).applyMatrix4(panel.mesh.matrixWorld);
  }

  function uvOf(panel: AgentPanel, key: string): [number, number] {
    const l = panel.model.layout();
    const r = l.hits.find((h) => h.key === key)!.rect;
    return [(r.x + r.w / 2) / l.width, (r.y + r.h / 2) / l.height];
  }

  it('draws no text under 1° and no target under 5 cm where it opens (docs/ACP-AGENT-UI.md §8.4)', () => {
    const { panel } = opened();
    const check = (): void => {
      const { commands, hits } = panel.model.layout();
      const texts = commands.filter((c) => c.op === 'text').map((c) => c.size * METRES_PER_PX);
      expect((Math.atan(Math.min(...texts) / DISTANCE_M) * 180) / Math.PI).toBeGreaterThanOrEqual(1);
      expect(Math.min(...hits.flatMap((h) => [h.rect.w, h.rect.h])) * METRES_PER_PX).toBeGreaterThanOrEqual(0.05);
    };
    check();
    panel.model.applyUi({ revision: 3, panel: TIMER_PANEL, state: TIMER_STATE });
    check();
    panel.model.setAgent(readAgent(PERMISSION_AGENT));
    check();
  });

  it('grows downwards from where it hangs, but keeps its lower edge in reach', () => {
    expect(panelMiddleY(1.7, 1.6, 0.4)).toBeCloseTo(1.5);
    expect(panelMiddleY(1.7, 1.6, 0.8)).toBeCloseTo(1.3);
    expect(panelMiddleY(1.7, 1.6, 1.6) - 0.8).toBeCloseTo(0.85);
  });

  it('stands in front of the player, facing them, 0.8 m wide', () => {
    const { panel } = opened();
    expect(panel.visible).toBe(true);
    const height = (panel.model.layout().height * 0.8) / 1024;
    expect(panel.mesh.scale.toArray()).toEqual([0.8, height, 1]);
    expect(panel.mesh.position.x).toBeCloseTo(1);
    expect(panel.mesh.position.y).toBeCloseTo(1.54);
    expect(panel.mesh.position.z).toBeCloseTo(2 - 1.15);
    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(panel.mesh.quaternion);
    expect(normal.x).toBeCloseTo(0);
    expect(normal.y).toBeCloseTo(0);
    expect(normal.z).toBeCloseTo(1);
    panel.close();
    expect(panel.visible).toBe(false);
    expect(panel.aim(head, new THREE.Vector3(0, 0, -1))).toBeNull();
  });

  it('stands in the same place again when it is opened from where it was opened before', () => {
    const { panel } = opened();
    const { head: at, forward } = panel.place!;
    const again = new AgentPanel();
    again.model.applyUi({ panel: COUNTER_PANEL, state: COUNTER_STATE });
    again.open(new THREE.Vector3(...at), new THREE.Vector3(...forward));
    expect(again.mesh.position.toArray()).toEqual(panel.mesh.position.toArray());
    expect(again.mesh.quaternion.toArray()).toEqual(panel.mesh.quaternion.toArray());
    panel.close();
    expect(panel.place).toBeNull();
  });

  it('turns a ray into a pointer, and a trigger into a press', () => {
    const { panel, onInput } = opened();
    const origin = new THREE.Vector3(1.2, 1.3, 1.9);
    const aimAt = (key: string): number | null => {
      const target = pointAt(panel, ...uvOf(panel, key));
      return panel.aim(origin, target.clone().sub(origin).normalize());
    };
    const dist = aimAt('node:score/plus');
    expect(dist).toBeCloseTo(pointAt(panel, ...uvOf(panel, 'node:score/plus')).distanceTo(origin));
    expect(panel.model.layout().hits[panel.model.hover].key).toBe('node:score/plus');
    expect(panel.press()).toBe(true);
    panel.release();
    expect(onInput).toHaveBeenCalledExactlyOnceWith({ revision: 7, widget: 'score', node: 'plus' });

    // Past the edge, away from it, and from behind: nothing.
    expect(panel.aim(origin, new THREE.Vector3(1, 0, 0))).toBeNull();
    expect(panel.model.hover).toBe(-1);
    expect(panel.press()).toBe(false);
    expect(panel.aim(origin, new THREE.Vector3(0, 0, 1))).toBeNull();
    const behind = new THREE.Vector3(1, 1.5, 0);
    expect(panel.aim(behind, pointAt(panel, 0.5, 0.5).sub(behind).normalize())).toBeNull();

    // Pressed on a button and let go beside the panel: not a press.
    aimAt('node:score/minus');
    panel.press();
    panel.aim(origin, new THREE.Vector3(1, 0, 0));
    panel.release();
    expect(onInput).toHaveBeenCalledTimes(1);

    // A hit of a Raycaster carries `uv` with v upwards.
    const [u, v] = uvOf(panel, 'node:score/minus');
    panel.aimUv({ x: u, y: 1 - v });
    panel.press();
    panel.release();
    expect(onInput).toHaveBeenLastCalledWith({ revision: 7, widget: 'score', node: 'minus' });
  });

  it('lets a held slider go on beyond the edges, and nothing else', () => {
    const { panel, onInput } = opened();
    const origin = new THREE.Vector3(1, 1.5, 2);
    const at = (u: number, v: number) => pointAt(panel, u, v).sub(origin).normalize();
    const [u, v] = uvOf(panel, 'node:sound/volume');
    panel.aim(origin, at(u, v));
    panel.press();
    expect(panel.intersect(origin, at(1.3, v))).toBeNull();
    expect(panel.intersect(origin, at(1.3, v), true)).not.toBeNull();
    expect(panel.aim(origin, at(1.3, v + 0.6))).not.toBeNull();
    // Away from the panel there is nowhere to go: it stays where it was.
    expect(panel.aim(origin, new THREE.Vector3(0, 0, 1))).toBeNull();
    panel.release();
    expect(onInput).toHaveBeenCalledExactlyOnceWith({ revision: 7, widget: 'sound', node: 'volume', value: 1 });
    expect(panel.aim(origin, at(1.3, v))).toBeNull();

    panel.aim(origin, at(...uvOf(panel, 'node:score/plus')));
    panel.press();
    expect(panel.intersect(origin, at(1.3, v), true)).toBeNull();
  });

  it('shows an answer only to a player who stands before it and looks its way', () => {
    const { panel } = opened();
    const ahead = new THREE.Vector3(0, 0, -1);
    panel.model.agentReply({ turn: 1, text: 'Done.', done: true });
    expect(panel.showsReply('Done.', head, ahead)).toBe(true);
    expect(panel.showsReply('Another.', head, ahead)).toBe(false);
    expect(panel.showsReply('Done.', head, new THREE.Vector3(1, 0, 0))).toBe(false);
    expect(panel.showsReply('Done.', head.clone().setZ(3), ahead)).toBe(false);
    expect(panel.showsReply('Done.', new THREE.Vector3(1, 1.6, 0), new THREE.Vector3(0, 0, 1))).toBe(false);
    expect(panel.obstacle!.top).toBeCloseTo(panel.mesh.position.y + panel.mesh.scale.y / 2);
    panel.close();
    expect(panel.showsReply('Done.', head, ahead)).toBe(false);
    expect(panel.obstacle).toBeNull();
  });

  it('can be measured with a second ray without losing the first one', () => {
    const { panel } = opened();
    const origin = new THREE.Vector3(1.2, 1.3, 1.9);
    const toward = (key: string) => pointAt(panel, ...uvOf(panel, key)).sub(origin).normalize();
    panel.aim(origin, toward('node:score/plus'));
    expect(panel.intersect(origin, toward('node:score/minus'))).not.toBeNull();
    expect(panel.intersect(origin, new THREE.Vector3(1, 0, 0))).toBeNull();
    expect(panel.model.layout().hits[panel.model.hover].key).toBe('node:score/plus');
  });

  it('agrees with a Raycaster on the mesh', () => {
    const { panel } = opened();
    const origin = new THREE.Vector3(0.7, 1.7, 2.1);
    const direction = pointAt(panel, 0.3, 0.8).sub(origin).normalize();
    const hit = new THREE.Raycaster(origin, direction).intersectObject(panel.mesh)[0];
    expect(panel.aim(origin, direction)).toBeCloseTo(hit.distance);
    expect(hit.uv!.x).toBeCloseTo(0.3);
    expect(1 - hit.uv!.y).toBeCloseTo(0.8);
  });

  it('does without a canvas where there is none', () => {
    const { panel } = opened();
    expect(panel.flatCanvas).toBeNull();
    expect(panel.update(0)).toBe(false);
    expect(panel.screenshot(512)).toBeNull();
    panel.flatShown = true;
    expect(panel.bindFlatPointer()()).toBeUndefined();
    panel.dispose();
    expect(panel.group.parent).toBeNull();
  });
});
