import * as THREE from 'three';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Tag } from './tag.ts';
import { PALETTE } from './theme.ts';

/** A canvas that takes every call and draws nothing. Text is measured as 20 wide a character. */
const ctx = new Proxy(
  { measureText: (text: string) => ({ width: text.length * 20 }) },
  { get: (target, name) => (name in target ? target[name as keyof typeof target] : () => ({ addColorStop: () => {} })), set: () => true },
);

beforeAll(() => vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) }));
afterAll(() => vi.unstubAllGlobals());

const texture = (tag: Tag): THREE.Texture => tag.mesh.material.uniforms.uMap!.value as THREE.Texture;

describe('Tag', () => {
  it('paints again only when what it shows changes', () => {
    const tag = new Tag({ size: 0.04 });
    expect(tag.show({ text: 'Builder' })).toBe(true);
    const painted = texture(tag).version;
    tag.show({ text: 'Builder' });
    expect(texture(tag).version).toBe(painted);
    tag.show({ text: 'Painter', color: '#fff' });
    expect(texture(tag).version).toBeGreaterThan(painted);
  });

  it('keeps a letter its size in the room, however many lines there are', () => {
    const tag = new Tag({ size: 0.04, wrapEm: 4 });
    tag.show({ text: 'one' });
    // 1.25 em a line and 0.4 em round them.
    expect(tag.height).toBeCloseTo(1.65 * 0.04);
    tag.show({ text: 'one two three' });
    expect(tag.height).toBeGreaterThan(2 * 0.04);
  });

  it('is a square key with a sign to pause or to go on, as wide as it is high', () => {
    const tag = new Tag({ size: 0.075, face: 'key' });
    expect(tag.width).toBe(0);
    expect(tag.show({ glyph: 'pause' })).toBe(true);
    expect([tag.width, tag.height]).toEqual([0.075, 0.075]);
    const painted = texture(tag).version;
    tag.show({ glyph: 'play' });
    expect(texture(tag).version).toBeGreaterThan(painted);
  });

  it('is nothing without words', () => {
    const tag = new Tag({ size: 0.04 });
    expect(tag.show({ text: '  \n ' })).toBe(false);
    expect([tag.mesh.visible, tag.height]).toEqual([false, 0]);
    tag.show({ text: 'back' });
    expect(tag.mesh.visible).toBe(true);
  });

  it('frees its picture and leaves the plane all surfaces share', () => {
    const tag = new Tag({ size: 0.1, px: 128, face: 'disc' });
    const other = new Tag({ size: 0.04 });
    expect(other.mesh.geometry).toBe(tag.mesh.geometry);
    tag.show({ glyph: 'talk' });
    const room = new THREE.Group().add(tag.mesh);
    const freed = vi.fn();
    const plane = vi.fn();
    texture(tag).addEventListener('dispose', freed);
    tag.mesh.geometry.addEventListener('dispose', plane);
    tag.dispose();
    expect([freed.mock.calls.length, plane.mock.calls.length, room.children.length]).toEqual([1, 0, 0]);
  });

  it('draws the resize glyph and skips repainting identical content', () => {
    const tag = new Tag({ size: 0.12, px: 76, face: 'plate' });
    expect(tag.show({ glyph: 'resize', color: PALETTE.accent, edge: PALETTE.edge })).toBe(true);
    expect(tag.mesh.visible).toBe(true);
    const painted = texture(tag).version;
    expect(tag.show({ glyph: 'resize', color: PALETTE.accent, edge: PALETTE.edge })).toBe(true);
    expect(texture(tag).version).toBe(painted);
    tag.dispose();
  });
});
