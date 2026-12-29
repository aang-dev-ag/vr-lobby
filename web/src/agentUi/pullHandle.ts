/**
 * The strip above the agent's panel that pulls it into the room as one of the player's screens, which stays
 * where it is put and can be shown to the friend (screen/pinnedPanels.ts).
 */
import * as THREE from 'three';
import type { ScenePanel } from '../scene/lobbyScene.ts';

const HEIGHT_M = 0.05;
const GAP_M = 0.012;

export class PullHandle implements ScenePanel {
  readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  private aimed = false;
  private readonly ray = new THREE.Raycaster();

  constructor(
    private readonly panel: THREE.Mesh,
    private readonly shown: () => boolean,
    private readonly pull: () => void,
  ) {
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#15233a';
      ctx.beginPath();
      ctx.roundRect(0, 0, 1024, 64, 24);
      ctx.fill();
      ctx.fillStyle = '#e6f1fc';
      ctx.font = '600 34px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('⠿  Pull to keep it here and show your friend', 512, 34);
    }
    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, HEIGHT_M), new THREE.MeshBasicMaterial({ map, transparent: true, toneMapped: false }));
    this.mesh.visible = false;
  }

  /** Call once a frame: the strip goes where the panel is. */
  update(): void {
    this.mesh.visible = this.shown();
    if (!this.mesh.visible) return;
    const { position, quaternion, scale } = this.panel;
    this.mesh.quaternion.copy(quaternion);
    this.mesh.position.set(0, scale.y / 2 + GAP_M + HEIGHT_M / 2, 0).applyQuaternion(quaternion).add(position);
    this.mesh.scale.set(scale.x, 1, 1);
  }

  intersect(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    if (!this.mesh.visible) return null;
    this.mesh.updateWorldMatrix(true, false);
    this.ray.set(origin, direction);
    return this.ray.intersectObject(this.mesh, false)[0]?.distance ?? null;
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    const dist = this.intersect(origin, direction);
    this.aimed = dist !== null;
    this.mesh.material.color.set(this.aimed ? 0xbfe3ff : 0xffffff);
    return dist;
  }

  clearAim(): void {
    this.aimed = false;
    this.mesh.material.color.set(0xffffff);
  }

  press(): boolean {
    if (!this.aimed) return false;
    this.pull();
    return true;
  }

  release(): void {}
  scroll(): void {}

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.map?.dispose();
    this.mesh.material.dispose();
    this.mesh.removeFromParent();
  }
}
