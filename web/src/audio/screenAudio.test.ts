import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { speakerPlaces } from './screenAudio.ts';

const near = (v: THREE.Vector3, x: number, y: number, z: number): void => {
  expect(v.x).toBeCloseTo(x, 5);
  expect(v.y).toBeCloseTo(y, 5);
  expect(v.z).toBeCloseTo(z, 5);
};

describe('the speakers of a screen', () => {
  it('stand near its edges, a little in front, and face the way it faces', () => {
    const places = speakerPlaces(new THREE.Vector3(-1.05, 1.5, -0.35), new THREE.Quaternion(), 1.92);
    near(places.left, -1.05 - 0.768, 1.45, -0.33);
    near(places.right, -1.05 + 0.768, 1.45, -0.33);
    near(places.forward, 0, 0, 1);
  });

  it('turn with the screen', () => {
    const quarter = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
    const places = speakerPlaces(new THREE.Vector3(0, 1, 0), quarter, 2);
    // Facing +X: its left is towards +Z, as seen from in front of it.
    near(places.forward, 1, 0, 0);
    near(places.left, 0.02, 0.95, 0.8);
    near(places.right, 0.02, 0.95, -0.8);
  });
});
