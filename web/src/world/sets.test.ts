import { describe, expect, it } from 'vitest';
import { createFakeStore } from './fakeStore.testhelper.ts';
import { gizmoNote, groupTag, poseNow, poseOf } from './sets.ts';

const box = { kind: 'box' as const, size: [0.2, 0.2, 0.2] };

describe('a set', () => {
  it('is what its tag says, and a prototype in none is its thing', () => {
    expect(groupTag({ tags: ['oxo', 'g-oxo'] })).toBe('g-oxo');
    expect(groupTag({ tags: ['proto', 'p-desk'] })).toBe('p-desk');
    expect(groupTag({ tags: ['p-desk'] })).toBeNull();
    expect(groupTag({})).toBeNull();
  });

  it('is told to whoever makes scenery without one', () => {
    const store = createFakeStore(0);
    expect(gizmoNote(store.spawn({ id: 'wall', shape: box })).gizmo).toContain('g-<name>');
    expect(gizmoNote(store.spawn({ id: 'sign', shape: box, tags: ['g-stall'] })).gizmo).toContain('"g-stall"');
    expect(gizmoNote(store.spawn({ id: 'ball', shape: box, grabbable: true }))).toEqual({});
  });

  it('carries a remembered pose with it when it is moved and turned', () => {
    const store = createFakeStore(0);
    store.spawn({ id: 'stand', pos: [0, 0.5, 0], shape: box, tags: ['g-hoop'] });
    const ball = store.spawn({ id: 'ball', pos: [1, 1, 0], shape: box, grabbable: true, tags: ['g-hoop'] });
    const pose = poseOf(ball, store);
    store.update('stand', { pos: [2, 0.5, 3], rot: [0, Math.SQRT1_2, 0, Math.SQRT1_2] });
    const now = poseNow(pose, store);
    expect(now.pos.map((n) => Math.round(n * 100) / 100)).toEqual([2, 1, 2]);
    expect(now.rot[1]).toBeCloseTo(Math.SQRT1_2);
  });
});
