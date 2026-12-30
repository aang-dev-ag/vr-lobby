import * as THREE from 'three';
import { createCanvasMaterial, createCanvasTexture, setCanvasMaterialHover, setCanvasMaterialMap, setCanvasMaterialOpacity, type CanvasHoverRect } from './canvasMaterial.ts';

/**
 * A canvas as a flat thing in the room: the plane it is drawn on, and where a ray meets it. It is painted
 * and uploaded again only when its caller says that what it shows has changed.
 */

export interface SurfaceHit {
  /** Along the ray, in metres. */
  dist: number;
  /** Where on the plane, 0..1 from its top left; outside that range beyond its edges. */
  u: number;
  v: number;
}

export interface SurfaceOptions {
  /** Seen through whatever stands in between, drawn in this order: for what has to be read, such as a notice. */
  overlay?: number;
  /**
   * How it meets what is behind it. `cut` (the default): clear corners hide nothing. `blend`: it may be see-through,
   * and hides nothing. `solid`: it covers the whole plane, as a screen does.
   */
  face?: 'cut' | 'blend' | 'solid';
  /** Its place in the draw order (layers.ts), for what is hidden by what stands in front of it all the same. */
  layer?: number;
  /** The clear part that is left out, in place of what `face` says. */
  alphaTest?: number;
  /**
   * The GPU lights what is pointed at (`light`), so that pointing never paints the canvas again. The canvas's
   * size in pixels, which then stays.
   */
  hoverCanvasSize?: readonly [number, number];
  /** The canvas to paint on, for an owner that has to have it before there is a surface. */
  canvas?: HTMLCanvasElement | null;
}

/** A canvas for an owner that has to have it before there is a surface; null where there is no DOM. */
export const spareCanvas = (): HTMLCanvasElement | null => (typeof document === 'undefined' ? null : document.createElement('canvas'));

/** Every surface is this square, scaled: one geometry for the whole room, which is never disposed of. */
const PLANE = new THREE.PlaneGeometry(1, 1);

export class Surface {
  readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly canvas: HTMLCanvasElement | null;
  private texture: THREE.CanvasTexture | null = null;
  private drawn: string | null = null;
  private painted = 0;
  private readonly tmpA = new THREE.Vector3();
  private readonly tmpB = new THREE.Vector3();
  private readonly tmpC = new THREE.Vector3();
  private readonly tmpD = new THREE.Vector3();

  constructor(options: SurfaceOptions = {}) {
    this.canvas = options.canvas ?? spareCanvas();
    const over = options.overlay !== undefined;
    const face = options.face ?? 'cut';
    this.mesh = new THREE.Mesh(
      PLANE,
      // Its clear corners write no depth, so what is behind them still shows.
      createCanvasMaterial({
        alphaTest: options.alphaTest ?? (over || face !== 'cut' ? 0 : 0.5),
        depthTest: !over,
        depthWrite: !over && face !== 'blend',
        ...(options.hoverCanvasSize ? { hoverCanvasSize: options.hoverCanvasSize } : {}),
      }),
    );
    if (face === 'solid') this.mesh.material.transparent = false;
    const layer = options.overlay ?? options.layer;
    if (layer !== undefined) this.mesh.renderOrder = layer;
  }

  /** Lights `rect` of the canvas, or nothing; only with `hoverCanvasSize`. */
  light(rect: CanvasHoverRect | null, radius?: number, border?: number): void {
    setCanvasMaterialHover(this.mesh.material, rect, radius, border);
  }

  setOpacity(opacity: number): void {
    setCanvasMaterialOpacity(this.mesh.material, opacity);
  }

  /** Width and height in the room. */
  get size(): { w: number; h: number } {
    return { w: this.mesh.scale.x, h: this.mesh.scale.y };
  }

  /** The canvas it shows; null until it was painted. For copies of it (mirror.ts). */
  get picture(): HTMLCanvasElement | null {
    return this.painted > 0 ? this.canvas : null;
  }

  /** The canvas itself, painted or not, for a page that shows it flat; null where there is no DOM. */
  get element(): HTMLCanvasElement | null {
    return this.canvas;
  }

  /** Changes with every painting. */
  get paints(): number {
    return this.painted;
  }

  /** Makes the plane `w` by `h` metres. */
  resize(w: number, h: number): void {
    this.mesh.scale.set(w, h, 1);
  }

  /**
   * Draws unless `key` says that it shows this already. `w`,`h`: the canvas in pixels. True when it painted.
   */
  paint(key: string, w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void): boolean {
    const canvas = this.canvas;
    if (!canvas || key === this.drawn) return false;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    this.drawn = key;
    const cw = Math.max(1, Math.round(w));
    const ch = Math.max(1, Math.round(h));
    if (canvas.width !== cw || canvas.height !== ch || !this.texture) {
      // A canvas that changed size needs a texture of its own.
      canvas.width = cw;
      canvas.height = ch;
      this.texture?.dispose();
      this.texture = createCanvasTexture(canvas, 4);
      setCanvasMaterialMap(this.mesh.material, this.texture);
    }
    ctx.clearRect(0, 0, cw, ch);
    draw(ctx);
    this.texture.needsUpdate = true;
    this.painted++;
    return true;
  }

  /**
   * Draws `rect` of the canvas again and leaves the rest, for one small thing that changed on a picture that was
   * painted whole. `draw` is clipped to it. True when it painted.
   */
  patch(key: string, rect: CanvasHoverRect, draw: (ctx: CanvasRenderingContext2D) => void): boolean {
    const ctx = this.texture && key !== this.drawn ? this.canvas?.getContext('2d') : null;
    if (!ctx) return false;
    this.drawn = key;
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();
    ctx.clearRect(rect.x, rect.y, rect.w, rect.h);
    draw(ctx);
    ctx.restore();
    this.texture!.needsUpdate = true;
    this.painted++;
    return true;
  }

  /** Where a ray with `direction` of length 1 meets the plane from its front, also beyond its edges; else null. */
  hit(origin: THREE.Vector3, direction: THREE.Vector3): SurfaceHit | null {
    this.mesh.updateWorldMatrix(true, false);
    const m = this.mesh.matrixWorld;
    const right = this.tmpA.setFromMatrixColumn(m, 0);
    const up = this.tmpB.setFromMatrixColumn(m, 1);
    const normal = this.tmpC.setFromMatrixColumn(m, 2).normalize();
    const offset = this.tmpD.setFromMatrixPosition(m).sub(origin);
    const facing = direction.dot(normal);
    const dist = facing < -1e-4 ? offset.dot(normal) / facing : -1;
    if (dist <= 0) return null;
    offset.multiplyScalar(-1).addScaledVector(direction, dist);
    return { dist, u: offset.dot(right) / right.lengthSq() + 0.5, v: 0.5 - offset.dot(up) / up.lengthSq() };
  }

  dispose(): void {
    this.mesh.material.dispose();
    this.texture?.dispose();
    this.mesh.removeFromParent();
  }
}
