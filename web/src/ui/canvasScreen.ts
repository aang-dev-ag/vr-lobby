/** A canvas that somebody else paints, standing in the room as a screen: a film, a board, a game's picture. Only to be looked at. */
import * as THREE from 'three';
import type { Placement } from '../protocol/controlMessages.ts';
import { createCanvasMaterial, createCanvasTexture, setCanvasMaterialMap } from './canvasMaterial.ts';

export class CanvasScreen {
  readonly object: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private texture: THREE.CanvasTexture;
  private width: number;
  private height: number;

  /** `size` of the placement is the width in metres; the height follows the canvas. */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly placement: Placement,
  ) {
    ({ width: this.width, height: this.height } = canvas);
    this.texture = createCanvasTexture(canvas);
    this.object = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), createCanvasMaterial({ map: this.texture }));
    this.object.position.fromArray(placement.pos);
    this.object.rotation.set(placement.pitch, placement.yaw, 0, 'YXZ');
    this.fit();
  }

  private fit(): void {
    const { size } = this.placement;
    this.object.scale.set(size, (size * this.height) / this.width, 1);
  }

  /** It was painted. True when it has another size now. */
  painted(): boolean {
    const { width, height } = this.canvas;
    if (!(width > 0 && height > 0)) return false;
    const resized = width !== this.width || height !== this.height;
    if (resized) {
      this.width = width;
      this.height = height;
      // A texture keeps the size it was made with.
      this.texture.dispose();
      this.texture = createCanvasTexture(this.canvas);
      setCanvasMaterialMap(this.object.material, this.texture);
      this.fit();
    }
    this.texture.needsUpdate = true;
    return resized;
  }

  dispose(): void {
    this.object.removeFromParent();
    this.object.geometry.dispose();
    this.object.material.dispose();
    this.texture.dispose();
  }
}
