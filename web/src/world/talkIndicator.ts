import * as THREE from 'three';

const DISTANCE_M = 0.9;
/** How far under eye level it sits, seen from the head. Tune this to move it up or down. */
const BELOW_EYE_LEVEL_DEG = 33.4;
const BELOW_EYES_M = DISTANCE_M * Math.tan(THREE.MathUtils.degToRad(BELOW_EYE_LEVEL_DEG));
const HEIGHT_M = 0.045;
const CANVAS_W = 512;
const CANVAS_H = 72;
const FOLLOW_RATE = 6;

/**
 * Says in VR, where the page cannot be seen, that the agent is being spoken to: a small strip low in
 * view that comes along with the head. Made on the first use; one draw call while it shows.
 */
export class TalkIndicator {
  readonly group = new THREE.Group();
  private mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial> | null = null;
  private readonly canvas = document.createElement('canvas');
  private text: string | null = null;
  private readonly target = new THREE.Vector3();

  constructor() {
    this.group.name = 'agent-talk';
    this.group.visible = false;
  }

  /** `text` null hides it. `live`: the microphone is open. Poses are in the room frame. */
  update(text: string | null, live: boolean, dtSec: number, head: THREE.Vector3, forward: THREE.Vector3): void {
    if (text === null) {
      this.group.visible = false;
      return;
    }
    const appearing = !this.group.visible;
    this.mesh ??= this.build();
    if (text !== this.text) this.draw(text, live);
    const flat = Math.hypot(forward.x, forward.z) || 1;
    this.target.set(
      head.x + (forward.x / flat) * DISTANCE_M,
      head.y - BELOW_EYES_M,
      head.z + (forward.z / flat) * DISTANCE_M,
    );
    this.group.position.lerp(this.target, appearing ? 1 : 1 - Math.exp(-FOLLOW_RATE * dtSec));
    this.group.lookAt(head);
    this.group.visible = true;
  }

  dispose(): void {
    this.mesh?.geometry.dispose();
    this.mesh?.material.map?.dispose();
    this.mesh?.material.dispose();
    this.mesh = null;
    this.group.removeFromParent();
  }

  private build(): THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial> {
    this.canvas.width = CANVAS_W;
    this.canvas.height = CANVAS_H;
    const map = new THREE.CanvasTexture(this.canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry((HEIGHT_M * CANVAS_W) / CANVAS_H, HEIGHT_M),
      new THREE.MeshBasicMaterial({ map, transparent: true, depthTest: false, depthWrite: false }),
    );
    mesh.renderOrder = 21;
    this.group.add(mesh);
    return mesh;
  }

  private draw(text: string, live: boolean): void {
    this.text = text;
    const ctx = this.canvas.getContext('2d');
    if (!ctx || !this.mesh) return;
    ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
    ctx.fillStyle = 'rgba(11, 22, 38, 0.86)';
    ctx.beginPath();
    ctx.roundRect(0, 0, CANVAS_W, CANVAS_H, CANVAS_H / 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(CANVAS_H / 2, CANVAS_H / 2, 13, 0, Math.PI * 2);
    ctx.fillStyle = live ? '#f87171' : '#64748b';
    ctx.fill();
    ctx.font = '500 32px -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#eaf3fc';
    ctx.fillText(text, CANVAS_H * 0.9, CANVAS_H / 2 + 1, CANVAS_W - CANVAS_H * 1.3);
    this.mesh.material.map!.needsUpdate = true;
  }
}
