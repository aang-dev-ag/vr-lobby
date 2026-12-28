import * as THREE from 'three';
import type { ScenePanel } from '../scene/lobbyScene.ts';
import type { ActorKey } from './actors.ts';
import type { WorldActor, WorldActorState } from './types.ts';
import { wrapLabel } from './worldView.ts';

/**
 * Draws the agents that have a body (actors.ts): a head with a visor and two lit eyes, a body that tapers off
 * below it, the name above. Made to look like a machine, so that nobody takes one for a player. The eyes say
 * what it does: still when idle, pulsing while it works, another colour while it asks, bright when it takes
 * a picture.
 */

const HEAD_M = 0.1;
/** Around the eyes, what a ray has to meet to point at one. */
const HIT_M = 0.19;
const NAME_GAP_M = 0.2;
const SAID_MS = 8000;
const FAMILY = '-apple-system, "Segoe UI", Roboto, sans-serif';

const EYES: Record<WorldActorState, number> = { idle: 0x7fe3ff, working: 0xffc45c, asking: 0xff7ad9, looking: 0xffffff };

interface Plate {
  mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  height: number;
}

interface Figure {
  group: THREE.Group;
  eyes: THREE.MeshBasicMaterial;
  shell: THREE.MeshStandardMaterial;
  name: string;
  namePlate: Plate | null;
  said: (Plate & { untilMs: number }) | null;
  key: ActorKey | undefined;
}

export class ActorView implements ScenePanel {
  readonly group = new THREE.Group();
  private readonly figures = new Map<string, Figure>();
  private readonly head = new THREE.SphereGeometry(HEAD_M, 20, 14);
  private readonly visor = new THREE.SphereGeometry(HEAD_M * 1.02, 20, 8, 0, Math.PI * 2, Math.PI * 0.36, Math.PI * 0.2);
  private readonly eye = new THREE.SphereGeometry(HEAD_M * 0.16, 10, 8);
  private readonly body = new THREE.ConeGeometry(HEAD_M * 1.25, 0.42, 16, 1, true);
  private readonly plate = new THREE.PlaneGeometry(1, 1);
  private readonly dark = new THREE.MeshStandardMaterial({ color: 0x10161f, roughness: 0.35, metalness: 0.2 });
  private readonly sphere = new THREE.Sphere(new THREE.Vector3(), HIT_M);
  private readonly ray = new THREE.Ray();
  private readonly hit = new THREE.Vector3();
  private aimed: ActorKey | null = null;

  /** `onPress`: the player pressed one of their own. */
  constructor(private readonly onPress: (key: ActorKey) => void) {
    this.group.name = 'agent-actors';
  }

  /** `shown`: every actor now, this player's with the key of their conversation. `viewer`: the eyes the names turn to, in the room frame. */
  update(shown: ReadonlyArray<{ actor: WorldActor; key?: ActorKey }>, viewer: THREE.Vector3, nowMs: number): void {
    const seen = new Set<string>();
    for (const { actor, key } of shown) {
      const id = `${key === undefined ? 'their' : 'own'}:${actor.id}`;
      seen.add(id);
      const figure = this.figures.get(id) ?? this.make(id, key);
      figure.group.position.fromArray(actor.pos);
      figure.group.quaternion.fromArray(actor.rot);
      const pulse = actor.state === 'working' ? 0.6 + 0.4 * Math.sin(nowMs / 160) : 1;
      figure.eyes.color.setHex(EYES[actor.state]).multiplyScalar(pulse);
      figure.shell.emissive.setHex(key !== undefined && key === this.aimed ? 0x1c3a52 : 0x000000);
      if (figure.name !== actor.name) this.rename(figure, actor.name);
      let y = actor.pos[1] + NAME_GAP_M;
      for (const plate of [figure.namePlate, figure.said]) {
        if (!plate) continue;
        plate.mesh.position.set(actor.pos[0], y + plate.height / 2, actor.pos[2]);
        plate.mesh.lookAt(viewer);
        y += plate.height + 0.02;
      }
      if (figure.said && nowMs >= figure.said.untilMs) this.unsay(figure);
    }
    for (const [id, figure] of this.figures) {
      if (seen.has(id)) continue;
      this.figures.delete(id);
      this.drop(figure);
    }
  }

  /** What one of this player's actors says, over its head for a while. False when that conversation has no body. */
  say(key: ActorKey, text: string, nowMs: number): boolean {
    const figure = this.figures.get(`own:${key || 'main'}`);
    if (!figure) return false;
    this.unsay(figure);
    const plate = makePlate(this.plate, text, 0.034, '#ffffff', 22);
    if (plate) {
      figure.said = { ...plate, untilMs: nowMs + SAID_MS };
      this.group.add(plate.mesh);
    }
    return true;
  }

  // --- The pointer: only this player's own are pointed at, to choose the one that is talked to.

  intersect(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    return this.nearest(origin, direction)?.dist ?? null;
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    const hit = this.nearest(origin, direction);
    this.aimed = hit?.key ?? null;
    return hit?.dist ?? null;
  }

  clearAim(): void {
    this.aimed = null;
  }

  press(): boolean {
    if (this.aimed === null) return false;
    this.onPress(this.aimed);
    return true;
  }

  release(): void {}

  scroll(): void {}

  /** The conversation whose body the pointer is on now, if any. */
  get aimedKey(): ActorKey | null {
    return this.aimed;
  }

  /** The drawn body of this player's actor `key`, to leave out of the picture it takes. */
  objectOf(key: ActorKey): THREE.Object3D | null {
    return this.figures.get(`own:${key || 'main'}`)?.group ?? null;
  }

  dispose(): void {
    for (const figure of this.figures.values()) this.drop(figure);
    this.figures.clear();
    for (const g of [this.head, this.visor, this.eye, this.body, this.plate]) g.dispose();
    this.dark.dispose();
    this.group.removeFromParent();
  }

  private nearest(origin: THREE.Vector3, direction: THREE.Vector3): { key: ActorKey; dist: number } | null {
    this.ray.set(origin, direction);
    let best: { key: ActorKey; dist: number } | null = null;
    for (const figure of this.figures.values()) {
      if (figure.key === undefined) continue;
      this.sphere.center.copy(figure.group.position);
      if (!this.ray.intersectSphere(this.sphere, this.hit)) continue;
      const dist = this.hit.distanceTo(origin);
      if (!best || dist < best.dist) best = { key: figure.key, dist };
    }
    return best;
  }

  private make(id: string, key: ActorKey | undefined): Figure {
    const group = new THREE.Group();
    // The other player's are a little warmer, to tell whose is whose.
    const shell = new THREE.MeshStandardMaterial({ color: key === undefined ? 0xe9dcc8 : 0xd5e4f2, roughness: 0.5, metalness: 0.1 });
    const eyes = new THREE.MeshBasicMaterial({ color: EYES.idle });
    group.add(new THREE.Mesh(this.head, shell), new THREE.Mesh(this.visor, this.dark));
    for (const side of [-1, 1]) {
      const eye = new THREE.Mesh(this.eye, eyes);
      // -Z is where it looks.
      eye.position.set(side * HEAD_M * 0.36, HEAD_M * 0.08, -HEAD_M * 0.95);
      group.add(eye);
    }
    const body = new THREE.Mesh(this.body, shell);
    body.rotation.x = Math.PI;
    body.position.y = -HEAD_M - 0.25;
    group.add(body);
    const figure: Figure = { group, eyes, shell, name: '', namePlate: null, said: null, key };
    this.figures.set(id, figure);
    this.group.add(group);
    return figure;
  }

  private rename(figure: Figure, name: string): void {
    figure.name = name;
    if (figure.namePlate) this.discard(figure.namePlate);
    figure.namePlate = makePlate(this.plate, name, 0.04, figure.key === undefined ? '#ffe9c4' : '#d9f1ff', 16);
    if (figure.namePlate) this.group.add(figure.namePlate.mesh);
  }

  private unsay(figure: Figure): void {
    if (figure.said) this.discard(figure.said);
    figure.said = null;
  }

  private discard(plate: Plate): void {
    plate.mesh.removeFromParent();
    plate.mesh.material.map?.dispose();
    plate.mesh.material.dispose();
  }

  private drop(figure: Figure): void {
    figure.group.removeFromParent();
    figure.eyes.dispose();
    figure.shell.dispose();
    if (figure.namePlate) this.discard(figure.namePlate);
    this.unsay(figure);
  }
}

/** Text on a dark plate, `size` metres a line, at most `widthEm` letters' heights wide. Null where there is no canvas. */
function makePlate(geometry: THREE.PlaneGeometry, text: string, size: number, color: string, widthEm: number): Plate | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const em = 40;
  const font = `600 ${em}px ${FAMILY}`;
  ctx.font = font;
  const lines = wrapLabel(text, (s) => ctx.measureText(s).width, em * widthEm).slice(0, 8);
  if (lines.length === 0) return null;
  const pad = em * 0.4;
  const lineHeight = em * 1.25;
  canvas.width = Math.ceil(Math.max(...lines.map((s) => ctx.measureText(s).width)) + pad * 2);
  canvas.height = Math.ceil(lines.length * lineHeight + pad);
  ctx.font = font; // Resizing the canvas reset it.
  ctx.fillStyle = 'rgba(11, 22, 38, 0.78)';
  ctx.beginPath();
  ctx.roundRect(0, 0, canvas.width, canvas.height, em * 0.3);
  ctx.fill();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = color;
  lines.forEach((s, i) => ctx.fillText(s, canvas.width / 2, pad / 2 + (i + 0.5) * lineHeight));
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false }));
  const metres = size / em;
  mesh.scale.set(canvas.width * metres, canvas.height * metres, 1);
  return { mesh, height: canvas.height * metres };
}
