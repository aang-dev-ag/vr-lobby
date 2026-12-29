/** What shows where a hand or the mouse points: the dot where the ray meets something, and the ray. */
import * as THREE from 'three';
import { LAYERS } from '../ui/layers.ts';

export function makePointerDot(color: number): THREE.Mesh {
  const dot = new THREE.Mesh(
    new THREE.SphereGeometry(0.018, 12, 12),
    new THREE.MeshBasicMaterial({ color, depthTest: false }),
  );
  dot.renderOrder = LAYERS.pointerDot;
  dot.visible = false;
  return dot;
}

export function makeLaser(): THREE.Line {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
  const line = new THREE.Line(
    geo,
    new THREE.LineBasicMaterial({ color: 0x7dd3fc, transparent: true, opacity: 0.75 }),
  );
  line.frustumCulled = false;
  // Over the panels that are drawn through everything, the wrist menu among them: the beam lies in front.
  line.renderOrder = LAYERS.ray;
  line.visible = false;
  return line;
}
