/** A strip above a panel that does one thing when pressed, such as pulling the panel into the room. */
import type * as THREE from 'three';
import type { ScenePanel } from '../scene/lobbyScene.ts';
import { fontString } from './fonts.ts';
import { roundRect } from './paint.ts';
import { Surface } from './surface.ts';
import { PALETTE, SPACE, TYPE } from './theme.ts';

const HEIGHT_M = 0.05;
const GAP_M = 0.012;
const PX = { w: 1024, h: 64 } as const;

export class PullHandle implements ScenePanel {
  private readonly surface = new Surface();
  private aimed = false;

  constructor(
    private readonly panel: THREE.Mesh,
    private readonly label: string,
    private readonly shown: () => boolean,
    private readonly pull: () => void,
  ) {
    this.mesh.visible = false;
  }

  get mesh(): THREE.Mesh {
    return this.surface.mesh;
  }

  /** Call once a frame: the strip goes where the panel is. */
  update(): void {
    this.mesh.visible = this.shown();
    if (!this.mesh.visible) return;
    this.surface.paint(`${this.aimed}`, PX.w, PX.h, (ctx) => {
      roundRect(ctx, 0, 0, PX.w, PX.h, SPACE.radius);
      ctx.fillStyle = this.aimed ? PALETTE.hover : PALETTE.button;
      ctx.fill();
      ctx.fillStyle = PALETTE.ink;
      ctx.font = fontString(TYPE.label);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(this.label, PX.w / 2, PX.h / 2 + 2);
    });
    const { position, quaternion, scale } = this.panel;
    this.mesh.quaternion.copy(quaternion);
    this.mesh.position.set(0, scale.y / 2 + GAP_M + HEIGHT_M / 2, 0).applyQuaternion(quaternion).add(position);
    this.surface.resize(scale.x, HEIGHT_M);
  }

  intersect(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    if (!this.mesh.visible) return null;
    const hit = this.surface.hit(origin, direction);
    return hit && hit.u >= 0 && hit.u <= 1 && hit.v >= 0 && hit.v <= 1 ? hit.dist : null;
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    const dist = this.intersect(origin, direction);
    this.aimed = dist !== null;
    return dist;
  }

  clearAim(): void {
    this.aimed = false;
  }

  press(): boolean {
    if (!this.aimed) return false;
    this.pull();
    return true;
  }

  release(): void {}
  scroll(): void {}

  dispose(): void {
    this.surface.dispose();
  }
}
