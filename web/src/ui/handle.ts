/** A strip above a panel that does one thing when it is taken hold of, such as pulling the panel into the room. */
import * as THREE from 'three';
import { FlatPanel, type Grip } from './flatPanel.ts';
import { paintButton } from './paint.ts';
import { TYPE } from './theme.ts';

const HEIGHT_M = 0.05;
const GAP_M = 0.012;
const PX = { w: 1024, h: 64 } as const;

export class PullHandle extends FlatPanel<'pull'> {
  private readonly where = new THREE.Vector3();
  private readonly extent = new THREE.Vector3();

  constructor(
    /** The panel's plane, or null while there is none. */
    private readonly panel: () => THREE.Object3D | null,
    private readonly label: string,
    private readonly shown: () => boolean,
    private readonly pull: () => void,
  ) {
    super();
    this.group.visible = false;
  }

  /** Call once a frame: the strip goes where the panel is. */
  update(): void {
    const panel = this.shown() ? this.panel() : null;
    this.group.visible = panel !== null;
    if (!panel) return;
    const hover = this.over !== null;
    this.surface.paint(`${hover}`, PX.w, PX.h, (ctx) => paintButton(ctx, { x: 0, y: 0, ...PX }, this.label, { hover, font: TYPE.label }));
    // Its pose in the room: it may stand inside a group that was moved.
    panel.updateWorldMatrix(true, false);
    panel.matrixWorld.decompose(this.where, this.group.quaternion, this.extent);
    this.group.position.set(0, this.extent.y / 2 + GAP_M + HEIGHT_M / 2, 0).applyQuaternion(this.group.quaternion).add(this.where);
    this.surface.resize(this.extent.x, HEIGHT_M);
  }

  protected canvasSize(): { w: number; h: number } {
    return PX;
  }

  protected partAt(): 'pull' {
    return 'pull';
  }

  protected activate(): void {
    this.pull();
  }

  /** It pulls as the trigger goes down, so that the same hold carries away what comes off. */
  protected override grab(): Grip<'pull'> | null {
    this.dropPress();
    this.activate();
    return null;
  }
}
