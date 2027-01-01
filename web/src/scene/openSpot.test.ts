import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { UiWindows } from '../ui/windows.ts';
import { openSpot, type Opening } from './openSpot.ts';

const opening: Opening = { head: new THREE.Vector3(0, 1.5, 0), forward: new THREE.Vector3(0, 0, -1), turn: 0, distance: 1.3, y: 1.38, width: 0.84, height: 0.68 };

function room() {
  const root = new THREE.Group();
  const self = new THREE.Group();
  root.add(self);
  const put = (width: number, height: number, x: number, y: number, z: number): THREE.Mesh => {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, height));
    mesh.position.set(x, y, z);
    root.add(mesh);
    return mesh;
  };
  return { self, put };
}

describe('openSpot', () => {
  it('takes the spot asked for when nothing is in the way, far screens and small things included', () => {
    const { self, put } = room();
    put(1.9, 1.08, 0, 1.5, -2.4);
    put(0.48, 0.27, 0, 1.09, -1);
    put(2, 2, 0, 0.9, -0.8).rotation.x = -Math.PI / 2;
    expect(openSpot(self, opening)).toEqual({ turn: 0, distance: 1.3 });
  });

  it('moves a little aside from something small in front', () => {
    const { self, put } = room();
    put(0.3, 0.5, 0.15, 1.4, -0.9);
    const spot = openSpot(self, opening);
    expect(spot.distance).toBe(1.3);
    expect(spot.turn).toBeLessThan(0);
    expect(spot.turn).toBeGreaterThanOrEqual(-0.7);
  });

  it('comes in front of a panel that fills the view', () => {
    const { self, put } = room();
    put(2.4, 1.4, 0, 1.4, -1);
    const spot = openSpot(self, opening);
    expect(spot.turn).toBe(0);
    expect(spot.distance).toBeCloseTo(0.88);
  });

  it('counts a small overlap where the opening asks for that', () => {
    const { self, put } = room();
    put(0.3, 0.3, 0.3, 1.1, -0.97);
    const editor: Opening = { ...opening, distance: 1, y: 1.5, width: 1.13, height: 0.746 };
    expect(openSpot(self, editor)).toEqual({ turn: 0, distance: 1 });
    expect(openSpot(self, { ...editor, covered: 0.01 })).not.toEqual({ turn: 0, distance: 1 });
  });

  it('comes in front of the nearest edge of a panel that is turned to a side', () => {
    const { self, put } = room();
    put(2.4, 1.4, 0, 1.4, -1.2).rotation.y = 0.3;
    const spot = openSpot(self, opening);
    expect(spot.turn).toBe(0);
    // So wide, its edges are to the sides and further off than its middle.
    expect(spot.distance).toBeCloseTo(1.08);
    put(0.8, 1.4, 0, 1.4, -1.2).rotation.y = 1.2;
    expect(openSpot(self, opening).distance).toBeLessThan(0.8);
  });

  it('looks around for what is not in the room yet, given the room itself', () => {
    const { self, put } = room();
    put(2.4, 1.4, 0, 1.4, -1);
    expect(openSpot(self.parent!, opening).distance).toBeCloseTo(0.88);
  });

  it('does not count itself, what is hidden, or what only passes by', () => {
    const { self, put } = room();
    self.add(put(1, 1, 0, 1.4, -1));
    put(1, 1, 0, 1.4, -1).visible = false;
    put(1, 1, 0, 1.4, -1).userData.passing = true;
    expect(openSpot(self, opening)).toEqual({ turn: 0, distance: 1.3 });
  });
});

describe('a window opened behind a wrist menu that was pulled off', () => {
  it('is not hidden by it', () => {
    const root = new THREE.Group();
    const menu = new THREE.Mesh(new THREE.PlaneGeometry(1, 1));
    // As a pulled-off wrist menu stands: 0.56 m wide, an arm's length ahead, and the unit plane scaled.
    menu.scale.set(0.56, 0.6, 1);
    menu.position.set(0, 1.4, -0.8);
    const windows = new UiWindows((text) => text.length * 10);
    root.add(menu, windows.group);
    windows.show('a', { title: 'Chat', children: [] }, { head: opening.head, forward: opening.forward, place: 'front' });
    const at = windows.group.children[0].position;
    const off = Math.abs(Math.atan2(at.x, -at.z));
    const inFront = Math.hypot(at.x, at.z) < 0.8;
    expect(inFront || off > 0.6).toBe(true);
  });
});
