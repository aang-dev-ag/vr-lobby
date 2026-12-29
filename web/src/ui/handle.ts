/** A strip above a panel that does one thing when it is taken hold of, such as pulling the panel into the room. */
import type * as THREE from 'three';
import { FlatPanel, type Grip } from './flatPanel.ts';
import { paintButton } from './paint.ts';
import { TYPE } from './theme.ts';

const HEIGHT_M = 0.05;
const GAP_M = 0.012;
const PX = { w: 1024, h: 64 } as const;

export class PullHandle extends FlatPanel<'pull'> {
  constructor(
    private readonly panel: THREE.Mesh,
    private readonly label: string,
    private readonly shown: () => boolean,
    private readonly pull: () => void,
  ) {
    super();
    this.group.visible = false;
  }

  /** Call once a frame: the strip goes where the panel is. */
  update(): void {
    this.group.visible = this.shown();
    if (!this.group.visible) return;
    const hover = this.over !== null;
    this.surface.paint(`${hover}`, PX.w, PX.h, (ctx) => paintButton(ctx, { x: 0, y: 0, ...PX }, this.label, { hover, font: TYPE.label }));
    const { position, quaternion, scale } = this.panel;
    this.group.quaternion.copy(quaternion);
    this.group.position.set(0, scale.y / 2 + GAP_M + HEIGHT_M / 2, 0).applyQuaternion(quaternion).add(position);
    this.surface.resize(scale.x, HEIGHT_M);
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
