import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { AgentPanel, DISTANCE_M, METRES_PER_PX } from './agentPanel.ts';
import { CHANGE, COUNTER_PANEL, COUNTER_STATE, LONG_PANEL, LONG_STATE, PERMISSION_AGENT, TIMER_PANEL, TIMER_STATE } from './samples.ts';
import { harness } from './testHelpers.testhelper.ts';
import { readAgent, readChange } from './types.ts';

// Node has no canvas: the picture is checked in a browser (preview.html). Where the panel stands and
// what a ray does on it needs none.
describe('AgentPanel', () => {
  const head = new THREE.Vector3(1, 1.6, 2);

  async function opened() {
    const h = await harness(COUNTER_PANEL, COUNTER_STATE);
    const scene = new THREE.Scene();
    scene.add(h.ui.group);
    // Looking down at a wrist: the panel still stands upright, straight ahead.
    h.ui.open(head, new THREE.Vector3(0, -0.9, -0.1));
    return h;
  }
  type Opened = Awaited<ReturnType<typeof opened>>;

  /** A point on the panel in the room, from `u`,`v`. */
  function pointAt({ ui }: Opened, u: number, v: number): THREE.Vector3 {
    ui.mesh!.updateWorldMatrix(true, false);
    return new THREE.Vector3(u - 0.5, 0.5 - v, 0).applyMatrix4(ui.mesh!.matrixWorld);
  }

  /** What the pointer is on, as the window names it. */
  const over = (h: Opened): unknown => (h.window() as unknown as { over: unknown }).over;
  const lowerEdge = ({ ui }: Opened): number => ui.obstacle!.top - ui.mesh!.scale.y;

  it('draws no text under 1° and no target under 5 cm where it opens (docs/ACP-AGENT-UI.md §8.4)', async () => {
    const h = await opened();
    const check = (): void => {
      const { ops } = h.inside().layout;
      const sizes = ops.filter((o) => o.op === 'text').map((o) => o.size * METRES_PER_PX);
      expect((Math.atan(Math.min(...sizes) / DISTANCE_M) * 180) / Math.PI).toBeGreaterThanOrEqual(1);
      for (const name of h.keys()) {
        const r = h.window().rectOf(h.part(name))!;
        expect(Math.min(r.w, r.h) * METRES_PER_PX, name).toBeGreaterThanOrEqual(0.05 - 1e-9);
      }
    };
    check();
    h.model.applyUi({ revision: 3, panel: TIMER_PANEL, state: TIMER_STATE });
    h.model.setChange(readChange(CHANGE));
    h.model.setAgent(readAgent({ name: 'A', status: 'working' }));
    h.model.setSessions({ items: [{ id: 'a', title: 'One' }, { id: 'b', title: 'Two' }], current: 'a' });
    check();
    h.model.showSessions(true);
    check();
    h.model.setAgent(readAgent(PERMISSION_AGENT));
    check();
  });

  it('stands in front of the player, facing them, 0.8 m wide', async () => {
    const h = await opened();
    const { ui } = h;
    expect(ui.visible).toBe(true);
    expect(ui.mesh!.scale.x).toBeCloseTo(0.8);
    expect(ui.mesh!.scale.y).toBeCloseTo(h.window().heightPx * METRES_PER_PX);
    const at = ui.group.children[0]!.position;
    expect([at.x, at.y, at.z].map((n) => Math.round(n * 100) / 100)).toEqual([1, 1.54, 0.85]);
    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(ui.group.children[0]!.quaternion);
    expect(normal.z).toBeCloseTo(1);
    expect(normal.y).toBeCloseTo(0);
    ui.close();
    expect(ui.visible).toBe(false);
    expect(ui.aim(head, new THREE.Vector3(0, 0, -1))).toBeNull();
  });

  it('grows downwards from where it hangs, but keeps its lower edge in reach', async () => {
    const h = await opened();
    const top = h.ui.obstacle!.top;
    h.model.setChange(readChange(CHANGE));
    h.ui.update();
    expect(h.ui.obstacle!.top).toBeCloseTo(top);
    h.model.applyUi({ revision: 21, panel: LONG_PANEL, state: LONG_STATE });
    h.ui.update();
    expect(lowerEdge(h)).toBeGreaterThanOrEqual(1.6 - 0.75 - 1e-9);
  });

  it('stands in the same place again when it is opened from where it was opened before', async () => {
    const h = await opened();
    const { head: at, forward } = h.ui.place!;
    const again = await harness(COUNTER_PANEL, COUNTER_STATE);
    again.ui.open(new THREE.Vector3(...at), new THREE.Vector3(...forward));
    const pose = ({ ui }: Opened) => [ui.group.children[0]!.position.toArray(), ui.group.children[0]!.quaternion.toArray()];
    expect(pose(again)).toEqual(pose(h));
    h.ui.close();
    expect(h.ui.place).toBeNull();
  });

  it('opens before its window is there, and stands where it was asked to once it is', async () => {
    const panel = new AgentPanel();
    panel.model.applyUi({ panel: COUNTER_PANEL, state: COUNTER_STATE });
    panel.open(head, new THREE.Vector3(0, 0, -1));
    expect(panel.visible).toBe(true);
    expect(panel.mesh).toBeNull();
    expect(panel.obstacle).toBeNull();
    expect(panel.aim(head, new THREE.Vector3(0, 0, -1))).toBeNull();
    expect(panel.press()).toBe(false);
    panel.release();
    await panel.load();
    expect(panel.obstacle!.position.z).toBeCloseTo(2 - 1.15);
  });

  it('turns a ray into a pointer, and a trigger into a press', async () => {
    const h = await opened();
    const { ui } = h;
    const origin = new THREE.Vector3(1.2, 1.3, 1.9);
    const aimAt = (key: string): number | null => ui.aim(origin, pointAt(h, ...h.uv(key)).sub(origin).normalize());
    const dist = aimAt('node:score/plus');
    expect(dist).toBeCloseTo(pointAt(h, ...h.uv('node:score/plus')).distanceTo(origin));
    expect(over(h)).toBe(h.part('node:score/plus'));
    expect(ui.press()).toBe(true);
    ui.release();
    expect(h.calls.onInput).toHaveBeenCalledExactlyOnceWith({ revision: 7, widget: 'score', node: 'plus' });

    // Past the edge, away from it, and from behind: nothing.
    expect(ui.aim(origin, new THREE.Vector3(1, 0, 0))).toBeNull();
    expect(over(h)).toBeNull();
    expect(ui.press()).toBe(false);
    expect(ui.aim(origin, new THREE.Vector3(0, 0, 1))).toBeNull();
    const behind = new THREE.Vector3(1, 1.5, 0);
    expect(ui.aim(behind, pointAt(h, 0.5, 0.5).sub(behind).normalize())).toBeNull();

    // Pressed on a button and let go beside the panel: not a press.
    aimAt('node:score/minus');
    ui.press();
    ui.aim(origin, new THREE.Vector3(1, 0, 0));
    ui.release();
    expect(h.calls.onInput).toHaveBeenCalledTimes(1);

    // A hit of a Raycaster carries `uv` with v upwards.
    const [u, v] = h.uv('node:score/minus');
    ui.aimUv({ x: u, y: 1 - v });
    ui.press();
    ui.release();
    expect(h.calls.onInput).toHaveBeenLastCalledWith({ revision: 7, widget: 'score', node: 'minus' });
  });

  it('lets a held slider go on beyond the edges, and nothing else', async () => {
    const h = await opened();
    const { ui } = h;
    const origin = new THREE.Vector3(1, 1.5, 2);
    const at = (u: number, v: number) => pointAt(h, u, v).sub(origin).normalize();
    const [u, v] = h.uv('node:sound/volume');
    ui.aim(origin, at(u, v));
    ui.press();
    expect(ui.intersect(origin, at(1.3, v))).toBeNull();
    expect(ui.intersect(origin, at(1.3, v), true)).not.toBeNull();
    expect(ui.aim(origin, at(1.3, v + 0.6))).not.toBeNull();
    ui.release();
    expect(h.calls.onInput).toHaveBeenCalledExactlyOnceWith({ revision: 7, widget: 'sound', node: 'volume', value: 1 });
    expect(ui.aim(origin, at(1.3, v))).toBeNull();

    ui.aim(origin, at(...h.uv('node:score/plus')));
    ui.press();
    expect(ui.intersect(origin, at(1.3, v), true)).toBeNull();
  });

  it('is moved by its gizmo, not by its bar, and shown to the friend until its player says otherwise', async () => {
    const h = await opened();
    const { ui } = h;
    const before = ui.obstacle!.position.clone();
    const origin = new THREE.Vector3(1, 1.6, 2);
    const bar = pointAt(h, 0.3, 30 / h.window().heightPx);
    ui.aim(origin, bar.clone().sub(origin).normalize());
    ui.press();
    ui.aim(origin, bar.clone().add(new THREE.Vector3(0.3, 0, 0)).sub(origin).normalize());
    ui.release();
    expect(ui.obstacle!.position).toEqual(before);
    expect(h.calls.onInput).not.toHaveBeenCalled();

    const [moving] = ui.movables();
    moving!.moveTo(new THREE.Vector3(0.2, 1.5, 0.5), 0.3);
    expect(ui.obstacle!.position.toArray()).toEqual([0.2, 1.5, 0.5]);

    const sharing = moving!.sharing;
    if (typeof sharing === 'string') throw new Error('the panel is its player’s own');
    expect(ui.elements()).toHaveLength(1);
    ui.close();
    expect(ui.elements()).toEqual([]);
    ui.open(head, new THREE.Vector3(0, 0, -1));
    expect(ui.elements()).toHaveLength(1);
    // What its player chose stays, also when it is opened again.
    sharing.set(false);
    ui.close();
    expect([ui.movables(), ui.elements()]).toEqual([[], []]);
    ui.open(head, new THREE.Vector3(0, 0, -1));
    expect([sharing.shared(), ui.elements()]).toEqual([false, []]);
  });

  it('shows an answer only to a player who stands before it and looks its way', async () => {
    const h = await opened();
    const { ui } = h;
    const ahead = new THREE.Vector3(0, 0, -1);
    h.model.agentReply({ turn: 1, text: 'Done.', done: true });
    expect(ui.showsReply('Done.', head, ahead)).toBe(true);
    expect(ui.showsReply('Another.', head, ahead)).toBe(false);
    expect(ui.showsReply('Done.', head, new THREE.Vector3(1, 0, 0))).toBe(false);
    expect(ui.showsReply('Done.', head.clone().setZ(3), ahead)).toBe(false);
    expect(ui.showsReply('Done.', new THREE.Vector3(1, 1.6, 0), new THREE.Vector3(0, 0, 1))).toBe(false);
    ui.close();
    expect(ui.showsReply('Done.', head, ahead)).toBe(false);
    expect(ui.obstacle).toBeNull();
  });

  it('can be measured with a second ray without losing the first one', async () => {
    const h = await opened();
    const { ui } = h;
    const origin = new THREE.Vector3(1.2, 1.3, 1.9);
    const toward = (key: string) => pointAt(h, ...h.uv(key)).sub(origin).normalize();
    ui.aim(origin, toward('node:score/plus'));
    expect(ui.intersect(origin, toward('node:score/minus'))).not.toBeNull();
    expect(ui.intersect(origin, new THREE.Vector3(1, 0, 0))).toBeNull();
    expect(over(h)).toBe(h.part('node:score/plus'));
  });

  it('agrees with a Raycaster on the mesh', async () => {
    const h = await opened();
    const origin = new THREE.Vector3(0.7, 1.7, 2.1);
    const direction = pointAt(h, 0.3, 0.8).sub(origin).normalize();
    const hit = new THREE.Raycaster(origin, direction).intersectObject(h.ui.mesh!)[0]!;
    expect(h.ui.aim(origin, direction)).toBeCloseTo(hit.distance);
    expect(hit.uv!.x).toBeCloseTo(0.3);
    expect(1 - hit.uv!.y).toBeCloseTo(0.8);
  });

  it('gives the window new content only when something shows otherwise', async () => {
    const h = await opened();
    const set = vi.spyOn(h.window(), 'setContent');
    h.ui.update();
    h.model.setAgent(readAgent({ name: 'A', status: 'idle' }));
    h.ui.update();
    h.ui.update();
    expect(set).toHaveBeenCalledTimes(1);
    h.model.setAgent(readAgent({ name: 'A', status: 'idle' }));
    h.ui.update();
    expect(set).toHaveBeenCalledTimes(1);
  });

  it('does without a canvas where there is none', async () => {
    const { ui } = await opened();
    expect(ui.flatCanvas).toBeNull();
    expect(ui.update(0)).toBe(false);
    expect(ui.screenshot(512)).toBeNull();
    ui.flatShown = true;
    expect(ui.bindFlatPointer()()).toBeUndefined();
    ui.dispose();
    expect(ui.group.parent).toBeNull();
  });
});
