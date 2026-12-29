import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { drawThrough, LAYERS } from './layers.ts';
import { Tag } from './tag.ts';

describe('what is drawn over what', () => {
  it('draws the names after the handles, and both under what is read through everything', () => {
    expect(LAYERS.nameplate).toBeGreaterThan(LAYERS.arrange);
    expect(LAYERS.nameplate).toBeLessThan(LAYERS.pointerDot);
    expect(LAYERS.arrange).toBeGreaterThan(LAYERS.sky);
  });

  it('keeps the depth of what is seen through things, so that a nearer name covers it', () => {
    const material = new THREE.MeshBasicMaterial();
    drawThrough(material);
    expect(material).toMatchObject({ depthTest: true, depthWrite: true, depthFunc: THREE.AlwaysDepth });
  });

  it('cuts the clear corners of a sign seen through things, which would else hide what is behind them', () => {
    const material = new Tag({ size: 0.1, face: 'disc', through: true }).mesh.material;
    expect(material.depthFunc).toBe(THREE.AlwaysDepth);
    expect(material.uniforms.uAlphaTest!.value).toBeGreaterThan(0);
  });

  it('leaves a name hidden by what stands in front of it', () => {
    const material = new Tag({ size: 0.04, layer: LAYERS.nameplate }).mesh.material;
    expect(material).toMatchObject({ depthTest: true, depthWrite: false, depthFunc: THREE.LessEqualDepth });
  });
});
