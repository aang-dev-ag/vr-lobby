import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeStore } from './fakeStore.testhelper.ts';
import { rayToShape } from './shapeMath.ts';
import type { EntitySpec } from './types.ts';
import { WorldView, type WorldViewOptions } from './worldView.ts';

// Labels are drawn on a canvas, which there is none of here: a bare plane stands in for one.
vi.mock('../ui/tag.ts', async () => {
  const { Mesh } = await import('three');
  return {
    Tag: class {
      mesh = new Mesh();
      height = 0.1;
      show(): void {}
      dispose(): void {
        this.mesh.removeFromParent();
      }
    },
  };
});

afterEach(() => vi.unstubAllGlobals());

const VIEWER = new THREE.Vector3(0, 1.6, 2);
const box = (i: number, more: Partial<EntitySpec> = {}): EntitySpec => ({
  id: `b${i}`,
  pos: [i, 0.5, 0],
  shape: { kind: 'box', size: [0.1, 0.2, 0.3] },
  material: { color: `#${(i * 997 + 16).toString(16).padStart(6, '0')}` },
  ...more,
});

function make(count: number, assets?: WorldViewOptions['assets']) {
  const store = createFakeStore(0);
  const view = new WorldView({ store, ...(assets ? { assets } : {}) });
  for (let i = 0; i < count; i++) store.spawn(box(i));
  return { store, view };
}

const batches = (view: WorldView): THREE.InstancedMesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>[] =>
  view.group.children.filter((c) => c instanceof THREE.InstancedMesh) as ReturnType<typeof batches>;
const instanced = (view: WorldView): number => batches(view).reduce((n, mesh) => n + mesh.count, 0);
const ownMesh = (view: WorldView, id: string) =>
  view.objectFor(id)!.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial> | undefined;

/** Every entity's matrix and colour are in the batch exactly once, whatever its place there. */
function expectInstances(view: WorldView, store: ReturnType<typeof createFakeStore>): void {
  const [mesh] = batches(view);
  const found: string[] = [];
  const matrix = new THREE.Matrix4();
  const color = new THREE.Color();
  for (let i = 0; i < mesh!.count; i++) {
    mesh!.getMatrixAt(i, matrix);
    mesh!.getColorAt(i, color);
    found.push([...matrix.elements.map((e) => e.toFixed(4)), color.getHexString()].join());
  }
  const want = [...store.entities()].map((e) => {
    matrix.compose(new THREE.Vector3(...e.pos), new THREE.Quaternion(...e.rot), new THREE.Vector3(0.1, 0.2, 0.3));
    color.set(e.material!.color!);
    return [...matrix.elements.map((v) => Math.fround(v).toFixed(4)), color.getHexString()].join();
  });
  expect(found.sort()).toEqual(want.sort());
}

describe('WorldView batching', () => {
  it('draws many boxes of different colours with one mesh', () => {
    const { store, view } = make(80);
    expect(view.group.children).toHaveLength(1);
    const [mesh] = batches(view);
    expect(mesh!.count).toBe(80);
    expect(mesh!.frustumCulled).toBe(false);
    expect(mesh!.material.color.getHex()).toBe(0xffffff);
    expectInstances(view, store);
  });

  it('keeps every instance right through growth, moves and removals', () => {
    const { store, view } = make(0);
    const freed: number[] = [];
    for (let i = 0; i < 70; i++) {
      store.spawn(box(i));
      const [mesh] = batches(view);
      const capacity = mesh!.instanceMatrix.count;
      expect(capacity).toBe(i < 16 ? 16 : i < 32 ? 32 : i < 64 ? 64 : 128);
      if (i === 0 || i === 16 || i === 32 || i === 64) mesh!.addEventListener('dispose', () => freed.push(capacity));
    }
    expect(freed).toEqual([16, 32, 64]);
    expectInstances(view, store);
    view.setPose('b3', [1, 2, 3], [0, Math.SQRT1_2, 0, Math.SQRT1_2]);
    Object.assign(store.get('b3')!, { pos: [1, 2, 3], rot: [0, Math.SQRT1_2, 0, Math.SQRT1_2] });
    expect(view.objectFor('b3')!.position.toArray()).toEqual([1, 2, 3]);
    expect(view.objectFor('b3')!.quaternion.y).toBeCloseTo(Math.SQRT1_2);
    expectInstances(view, store);
    for (const i of [0, 3, 69, 40, 1]) store.remove(`b${i}`);
    expect(instanced(view)).toBe(65);
    expectInstances(view, store);
  });

  it('batches by kind and finish, and leaves capsules and tori alone', () => {
    const { store, view } = make(2);
    store.spawn(box(2, { material: { metalness: 1 } }));
    store.spawn({ id: 'ball', shape: { kind: 'sphere', size: [0.1] } });
    store.spawn({ id: 'ring', shape: { kind: 'torus', size: [0.2, 0.05] } });
    expect(batches(view)).toHaveLength(3);
    expect(ownMesh(view, 'ring')).toBeDefined();
    store.update('b2', { material: { metalness: 0 } });
    expect(batches(view)).toHaveLength(2);
    expect(instanced(view)).toBe(4);
  });

  it('draws one by itself while it is see-through, glowing, textured or has a model', () => {
    const texture = new THREE.Texture();
    const release = vi.fn();
    const { store, view } = make(4, {
      texture: (_asset, ready) => (ready(texture), release),
      model: (_asset, ready) => (ready({ object: new THREE.Group(), highlight: () => {} } as never), release),
    });
    for (const patch of [{ opacity: 0.5 }, { emissive: '#ff0000' }, { texture: 'abc' }]) {
      store.update('b1', { material: { color: '#123456', ...patch } });
      expect(instanced(view)).toBe(3);
      expect(ownMesh(view, 'b1')!.visible).toBe(true);
      expect(view.objectFor('b1')!.parent).toBe(view.group);
      store.update('b1', { material: { color: '#123456' } });
      expect(instanced(view)).toBe(4);
      expect(view.objectFor('b1')!.parent).toBeNull();
      expect(view.objectFor('b1')!.children).toHaveLength(0);
      expectInstances(view, store);
    }
    store.update('b1', { model: { asset: 'm' } });
    expect(instanced(view)).toBe(3);
    expect(view.objectFor('b1')!.parent).toBe(view.group);
    store.update('b1', { model: null as never });
    expect(instanced(view)).toBe(4);
  });

  it('takes a lit one out of its batch, shows it plain for a picture, and puts it back', () => {
    const { store, view } = make(3);
    const lit = new Set(['b1']);
    view.setHighlighted(lit);
    view.update(0, VIEWER);
    expect(instanced(view)).toBe(3);
    view.update(0.1, VIEWER);
    expect(instanced(view)).toBe(2);
    const mesh = ownMesh(view, 'b1')!;
    expect(mesh.material.emissive.getHex()).not.toBe(0);
    const glow = mesh.material.emissive.getHex();
    const restore = view.withoutHighlights();
    expect(mesh.material.emissive.getHex()).toBe(0);
    restore();
    expect(mesh.material.emissive.getHex()).toBe(glow);
    // A new set, not the same one emptied.
    view.setHighlighted(new Set());
    for (let i = 0; i < 40; i++) view.update(0.1, VIEWER);
    expect(instanced(view)).toBe(3);
    expect(view.objectFor('b1')!.parent).toBeNull();
    expectInstances(view, store);
  });

  it('picks what testing every shape in full would pick', () => {
    const { store, view } = make(0);
    let seed = 7;
    const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const kinds = ['box', 'sphere', 'cylinder', 'cone', 'capsule', 'torus'] as const;
    for (let i = 0; i < 60; i++) {
      const turn = new THREE.Quaternion(random() - 0.5, random() - 0.5, random() - 0.5, random() - 0.5).normalize();
      store.spawn({
        id: `e${i}`,
        pos: [random() * 2 - 1, random() * 2, random() * 2 - 1],
        rot: turn.toArray() as [number, number, number, number],
        shape: { kind: kinds[i % 6]!, size: [0.01 + random() * 0.2, 0.01 + random() * 0.2, 0.01 + random() * 0.2] },
        grabbable: i % 2 === 0,
      });
    }
    store.update('e1', { grabbable: true });
    const entities = [...store.entities()];
    let hits = 0;
    for (let n = 0; n < 400; n++) {
      const origin = new THREE.Vector3(random() * 4 - 2, random() * 2, 2);
      const aim = entities[n % 60]!.pos;
      const way = new THREE.Vector3(...aim).add(new THREE.Vector3(random(), random(), random()).subScalar(0.5).multiplyScalar(0.3));
      way.sub(origin).normalize();
      let best: { id: string; distance: number } | null = null;
      for (const e of entities) {
        const d = rayToShape(origin.toArray(), way.toArray(), e.shape!, 1, e.pos, e.rot, e.grabbable ? 0.025 : 0);
        if (d >= 0 && d < (best?.distance ?? Infinity)) best = { id: e.id, distance: d };
      }
      expect(view.pick(origin, way)).toEqual(best);
      if (best) hits++;
    }
    expect(hits).toBeGreaterThan(100);
  });

  it('turns a label as lookAt would, and only when something moved', () => {
    vi.stubGlobal('document', {});
    const { store, view } = make(0);
    view.group.position.set(0.3, 0, -0.2);
    view.group.rotation.y = 0.4;
    view.group.updateMatrixWorld(true);
    store.spawn(box(1, { label: { text: 'hi' } }));
    view.update(0.1, VIEWER);
    const label = view.group.children.find((c) => c instanceof THREE.Mesh && !(c instanceof THREE.InstancedMesh))!;
    const reference = new THREE.Object3D();
    reference.position.copy(label.position);
    view.group.add(reference);
    reference.lookAt(VIEWER);
    expect(label.quaternion.angleTo(reference.quaternion)).toBeLessThan(1e-6);
    expect(label.position.y).toBeCloseTo(0.5 + 0.03 + 0.05 + 0.1);

    label.position.y = 9;
    view.update(0.1, VIEWER);
    expect(label.position.y).toBe(9);
    view.setPose('b1', [1, 1, 0], [0, 0, 0, 1]);
    view.update(0.1, VIEWER);
    expect(label.position.y).toBeCloseTo(1.18);
    label.position.y = 9;
    view.update(0.1, new THREE.Vector3(1, 1.6, 2));
    expect(label.position.y).toBeCloseTo(1.18);
  });

  it('frees every batch, material and geometry', () => {
    const { store, view } = make(20);
    const [mesh] = batches(view);
    const freed = { mesh: vi.fn(), material: vi.fn(), geometry: vi.fn(), own: vi.fn() };
    mesh!.addEventListener('dispose', freed.mesh);
    mesh!.material.addEventListener('dispose', freed.material);
    mesh!.geometry.addEventListener('dispose', freed.geometry);
    store.update('b1', { material: { opacity: 0.5 } });
    ownMesh(view, 'b1')!.material.addEventListener('dispose', freed.own);
    store.update('b1', { material: {} });
    view.dispose();
    for (const listener of Object.values(freed)) expect(listener).toHaveBeenCalledOnce();
    expect(view.group.children).toHaveLength(0);
  });
});

describe('WorldView revision', () => {
  it('goes up when an entity comes, goes, moves or changes shape or kind', () => {
    const { store, view } = make(0);
    let last = view.revision;
    const rose = (change: () => unknown): boolean => {
      change();
      const up = view.revision > last;
      expect(view.revision).toBeGreaterThanOrEqual(last);
      last = view.revision;
      return up;
    };
    expect(rose(() => store.spawn(box(0)))).toBe(true);
    expect(rose(() => store.update('b0', { shape: { kind: 'sphere', size: [0.1] } }))).toBe(true);
    expect(rose(() => store.update('b0', { scale: 2 }))).toBe(true);
    expect(rose(() => store.update('b0', { grabbable: true }))).toBe(true);
    expect(rose(() => store.update('b0', { body: { type: 'fixed' } }))).toBe(true);
    expect(rose(() => store.update('b0', { tags: ['g-set'] }))).toBe(true);
    expect(rose(() => store.update('b0', { pos: [1, 1, 1] }))).toBe(true);
    expect(rose(() => view.setPose('b0', [2, 1, 1], [0, 0, 0, 1]))).toBe(true);
    expect(rose(() => view.setPose('b0', [2, 1, 1], [0, 0, 0, 1]))).toBe(false);
    expect(rose(() => view.setPose('b0', [2, 1, 1], [0, 1, 0, 0]))).toBe(true);
    expect(rose(() => view.setPose('nobody', [2, 1, 1], [0, 1, 0, 0]))).toBe(false);
    expect(rose(() => view.update(1 / 72, VIEWER))).toBe(false);
    expect(rose(() => store.remove('b0'))).toBe(true);
    store.spawn(box(1));
    last = view.revision;
    expect(rose(() => store.clear())).toBe(true);
  });
});
