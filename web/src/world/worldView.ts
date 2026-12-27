import * as THREE from 'three';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import type { GraphicsProfile } from '../scene/graphicsProfile.ts';
import type { AssetVisuals, ModelInstance } from './assets/assetVisuals.ts';
import { rayToShape, shapeHalfExtents } from './shapeMath.ts';
import type { WorldEntity, WorldLabel, WorldShape, WorldStore } from './types.ts';

export interface WorldViewOptions {
  store: Pick<WorldStore, 'entities' | 'subscribe'>;
  /** Coarser curves and smaller labels when the headset draws the room itself. Default: full. */
  profile?: Pick<GraphicsProfile, 'id'>;
  /** Where models and textures come from. Without it entities show only their shapes. */
  assets?: Pick<AssetVisuals, 'model' | 'texture'>;
}

export interface WorldPick {
  id: string;
  /** Metres along the ray. */
  distance: number;
}

interface Label {
  mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  height: number;
}

interface Item {
  entity: WorldEntity;
  /** Carries the entity's pose; what `objectFor` returns. */
  object: THREE.Group;
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial> | null;
  geometryKey: string;
  emissive: THREE.Color;
  label: Label | null;
  hover: number;
  /** Shown in place of `mesh` once it is loaded. */
  model: ModelInstance | null;
  modelAsset: string;
  releaseModel: (() => void) | null;
  texture: THREE.Texture | null;
  textureAsset: string;
  releaseTexture: (() => void) | null;
}

/** Grabbable things are at least this big (half extent) to the pointer, so small ones can be hit. */
const MIN_AIM_HALF_M = 0.025;
const LABEL_GAP_M = 0.03;
const LABEL_MAX_WIDTH_EM = 18;
const HIGHLIGHT = new THREE.Color(0x3f7fa8);
const DEFAULT_COLOR = '#cccccc';

/**
 * Draws the world's entities: one mesh each, plus a floating label where there is one. Follows the
 * store by itself; poses that change every frame come in through `setPose`.
 *
 * Boxes, balls, cylinders and cones share one unit geometry each and are scaled; capsules and
 * tori cannot be stretched, so equal ones share a geometry. Materials are plain
 * `MeshStandardMaterial` in every graphics profile, like the rest of the room; blending is only
 * switched on for see-through ones, which cost most on the headset's own GPU.
 */
export class WorldView {
  readonly group = new THREE.Group();

  private readonly items = new Map<string, Item>();
  private readonly labelled = new Set<Item>();
  private readonly geometries = new Map<string, { geometry: THREE.BufferGeometry; users: number }>();
  private readonly labelGeometry = new THREE.PlaneGeometry(1, 1);
  private highlighted: ReadonlySet<string> = new Set();
  private readonly unsubscribe: () => void;
  private readonly fine: boolean;
  private readonly assets: WorldViewOptions['assets'];

  private readonly origin: Vec3Tuple = [0, 0, 0];
  private readonly direction: Vec3Tuple = [0, 0, 0];
  private readonly pos: Vec3Tuple = [0, 0, 0];
  private readonly rot: QuatTuple = [0, 0, 0, 1];
  private readonly half: Vec3Tuple = [0, 0, 0];
  private readonly picked: WorldPick = { id: '', distance: 0 };

  constructor({ store, profile, assets }: WorldViewOptions) {
    this.assets = assets;
    this.group.name = 'agent-world';
    this.fine = profile?.id !== 'steam-frame';
    for (const entity of store.entities()) this.add(entity);
    this.unsubscribe = store.subscribe((change) => {
      switch (change.kind) {
        case 'spawn':
          this.add(change.entity);
          break;
        case 'remove':
          this.remove(change.entity.id);
          break;
        case 'reset':
          for (const id of [...this.items.keys()]) this.remove(id);
          break;
        case 'update': {
          const item = this.items.get(change.entity.id);
          if (!item) break;
          item.entity = change.entity;
          const { patch } = change;
          if (patch.shape !== undefined || patch.scale !== undefined) this.buildMesh(item);
          else if (patch.material !== undefined) this.styleMesh(item);
          if (patch.model !== undefined || patch.scale !== undefined) this.syncModel(item);
          if (patch.label !== undefined) this.buildLabel(item);
          if (patch.pos || patch.rot) this.setPose(change.entity.id, change.entity.pos, change.entity.rot);
          break;
        }
      }
    });
  }

  /** The object that carries an entity's pose. */
  objectFor(id: string): THREE.Object3D | null {
    return this.items.get(id)?.object ?? null;
  }

  setPose(id: string, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void {
    const item = this.items.get(id);
    if (!item) return;
    item.object.position.set(pos[0], pos[1], pos[2]);
    item.object.quaternion.set(rot[0], rot[1], rot[2], rot[3]);
  }

  /**
   * The nearest entity with a shape along the ray (unit `direction`). Sensors are zones rather than
   * things, so they are looked through unless they can be grabbed. The result is reused: read it
   * before the next call.
   */
  pick(origin: THREE.Vector3, direction: THREE.Vector3): Readonly<WorldPick> | null {
    origin.toArray(this.origin);
    direction.toArray(this.direction);
    let best = Infinity;
    for (const { entity, object } of this.items.values()) {
      if (!entity.shape || (entity.body?.sensor && !entity.grabbable)) continue;
      object.position.toArray(this.pos);
      object.quaternion.toArray(this.rot);
      const d = rayToShape(
        this.origin,
        this.direction,
        entity.shape,
        entity.scale ?? 1,
        this.pos,
        this.rot,
        entity.grabbable ? MIN_AIM_HALF_M : 0,
      );
      if (d < 0 || d >= best) continue;
      best = d;
      this.picked.id = entity.id;
      this.picked.distance = d;
    }
    return best < Infinity ? this.picked : null;
  }

  /** Entities to light up softly (aimed at, or in reach). The set is read every frame, not copied. */
  setHighlighted(ids: ReadonlySet<string>): void {
    this.highlighted = ids;
  }

  /** Shows everything as it is without the player pointing at it, until the returned function is called. */
  withoutHighlights(): () => void {
    const lit = [...this.items.values()].filter((item) => item.hover > 0);
    const show = (on: boolean): void => {
      for (const item of lit) {
        const amount = on ? 0.6 * item.hover : 0;
        item.mesh?.material.emissive.copy(item.emissive).lerp(HIGHLIGHT, amount);
        item.model?.highlight(HIGHLIGHT, amount);
      }
    };
    show(false);
    return () => show(true);
  }

  /** Once per frame, after the poses: fades highlights and turns labels to the viewer (room frame). */
  update(dtSec: number, viewer: THREE.Vector3): void {
    const k = 1 - Math.exp(-18 * dtSec);
    for (const item of this.items.values()) {
      const want = this.highlighted.has(item.entity.id) ? 1 : 0;
      if ((!item.mesh && !item.model) || item.hover === want) continue;
      item.hover += (want - item.hover) * k;
      if (Math.abs(want - item.hover) < 0.01) item.hover = want;
      item.mesh?.material.emissive.copy(item.emissive).lerp(HIGHLIGHT, 0.6 * item.hover);
      item.model?.highlight(HIGHLIGHT, 0.6 * item.hover);
    }
    for (const { entity, object, label } of this.labelled) {
      if (!label) continue;
      let y = object.position.y;
      if (entity.shape) {
        // Above its highest point, however it is turned.
        const [hx, hy, hz] = shapeHalfExtents(entity.shape, entity.scale ?? 1, this.half);
        const { x: qx, y: qy, z: qz, w: qw } = object.quaternion;
        y += LABEL_GAP_M + label.height / 2;
        y +=
          entity.shape.kind === 'sphere'
            ? hy
            : hx * Math.abs(2 * (qx * qy + qw * qz)) +
              hy * Math.abs(1 - 2 * (qx * qx + qz * qz)) +
              hz * Math.abs(2 * (qy * qz - qw * qx));
      }
      label.mesh.position.set(object.position.x, y, object.position.z);
      label.mesh.lookAt(viewer);
    }
  }

  dispose(): void {
    this.unsubscribe();
    for (const id of [...this.items.keys()]) this.remove(id);
    this.labelGeometry.dispose();
    this.group.removeFromParent();
  }

  // --- Entities ---

  private add(entity: WorldEntity): void {
    this.remove(entity.id);
    const object = new THREE.Group();
    object.name = entity.id;
    const item: Item = {
      entity,
      object,
      mesh: null,
      geometryKey: '',
      emissive: new THREE.Color(0),
      label: null,
      hover: 0,
      model: null,
      modelAsset: '',
      releaseModel: null,
      texture: null,
      textureAsset: '',
      releaseTexture: null,
    };
    this.items.set(entity.id, item);
    this.group.add(object);
    this.setPose(entity.id, entity.pos, entity.rot);
    this.buildMesh(item);
    this.syncModel(item);
    this.buildLabel(item);
  }

  private remove(id: string): void {
    const item = this.items.get(id);
    if (!item) return;
    this.dropMesh(item);
    this.takeTexture(item, '');
    this.dropModel(item);
    this.dropLabel(item);
    this.group.remove(item.object);
    this.items.delete(id);
  }

  private dropMesh(item: Item): void {
    if (!item.mesh) return;
    item.object.remove(item.mesh);
    item.mesh.material.dispose();
    this.releaseGeometry(item.geometryKey);
    item.mesh = null;
  }

  private buildMesh(item: Item): void {
    this.dropMesh(item);
    const { shape, scale = 1 } = item.entity;
    if (!shape) return this.takeTexture(item, '');
    const [a, b = a, c = a] = shape.size;
    const unit = shape.kind !== 'capsule' && shape.kind !== 'torus';
    item.geometryKey = unit ? shape.kind : `${shape.kind}:${a}:${b}`;
    const mesh = new THREE.Mesh(this.takeGeometry(item.geometryKey, shape), new THREE.MeshStandardMaterial());
    if (shape.kind === 'box') mesh.scale.set(a, b, c);
    else if (shape.kind === 'sphere') mesh.scale.setScalar(a);
    else if (unit) mesh.scale.set(a, b, a);
    mesh.scale.multiplyScalar(scale);
    item.mesh = mesh;
    item.object.add(mesh);
    this.styleMesh(item);
  }

  private styleMesh(item: Item): void {
    if (!item.mesh) return;
    const { color, emissive, opacity = 1, metalness = 0, roughness = 0.6, texture } = item.entity.material ?? {};
    // May hand over the texture at once, which styles the mesh; the rest here then repeats it.
    this.takeTexture(item, texture ?? '');
    const material = item.mesh.material;
    // Cut out, not blended: that needs no sorting, and is cheaper in a headset.
    const alphaTest = item.texture?.userData.cutout ? 0.5 * opacity : 0;
    if (material.map !== item.texture || material.alphaTest !== alphaTest) material.needsUpdate = true;
    material.map = item.texture;
    material.alphaTest = alphaTest;
    const transparent = opacity < 1;
    if (material.transparent !== transparent) material.needsUpdate = true;
    material.color.set(color ?? (item.texture ? '#ffffff' : DEFAULT_COLOR));
    item.emissive.set(emissive ?? '#000000');
    material.emissive.copy(item.emissive).lerp(HIGHLIGHT, 0.6 * item.hover);
    material.metalness = metalness;
    material.roughness = roughness;
    material.opacity = opacity;
    material.transparent = transparent;
    material.depthWrite = !transparent;
    item.mesh.visible = opacity > 0 && !item.model;
  }

  // --- Assets ---

  /** `asset`: the hash the material names now, or ''. */
  private takeTexture(item: Item, asset: string): void {
    if (item.textureAsset === asset) return;
    item.releaseTexture?.();
    item.releaseTexture = null;
    item.texture = null;
    item.textureAsset = asset;
    if (!asset || !this.assets) return;
    item.releaseTexture = this.assets.texture(asset, (texture) => {
      item.texture = texture;
      this.styleMesh(item);
    });
  }

  private syncModel(item: Item): void {
    const { model } = item.entity;
    if (item.modelAsset !== (model?.asset ?? '')) this.dropModel(item);
    if (!model || !this.assets) return;
    if (item.modelAsset === model.asset) return this.placeModel(item);
    item.modelAsset = model.asset;
    item.releaseModel = this.assets.model(model.asset, (instance) => {
      item.model = instance;
      instance.highlight(HIGHLIGHT, 0.6 * item.hover);
      item.object.add(instance.object);
      this.placeModel(item);
      this.styleMesh(item);
    });
  }

  private placeModel(item: Item): void {
    const { model, scale = 1 } = item.entity;
    if (!item.model || !model) return;
    const [x, y, z] = model.offset ?? [0, 0, 0];
    item.model.object.position.set(x * scale, y * scale, z * scale);
    item.model.object.scale.setScalar(scale * (model.scale ?? 1));
  }

  /** The shape shows again. */
  private dropModel(item: Item): void {
    item.model = null;
    item.modelAsset = '';
    item.releaseModel?.();
    item.releaseModel = null;
    this.styleMesh(item);
  }

  private takeGeometry(key: string, shape: WorldShape): THREE.BufferGeometry {
    let entry = this.geometries.get(key);
    if (!entry) {
      entry = { geometry: this.makeGeometry(shape), users: 0 };
      this.geometries.set(key, entry);
    }
    entry.users++;
    return entry.geometry;
  }

  private releaseGeometry(key: string): void {
    const entry = this.geometries.get(key);
    if (!entry || --entry.users > 0) return;
    entry.geometry.dispose();
    this.geometries.delete(key);
  }

  private makeGeometry({ kind, size }: WorldShape): THREE.BufferGeometry {
    const round = this.fine ? 32 : 20;
    const [a, b = a] = size;
    switch (kind) {
      case 'box':
        return new THREE.BoxGeometry(1, 1, 1);
      case 'sphere':
        return new THREE.SphereGeometry(1, round, round / 2);
      case 'cylinder':
        return new THREE.CylinderGeometry(1, 1, 1, round);
      case 'cone':
        return new THREE.ConeGeometry(1, 1, round);
      case 'capsule':
        // Three.js takes the height of the straight part.
        return new THREE.CapsuleGeometry(a, Math.max(0, b - 2 * a), this.fine ? 8 : 5, round);
      case 'torus':
        return new THREE.TorusGeometry(a, b, this.fine ? 14 : 8, this.fine ? 40 : 24).rotateX(Math.PI / 2);
    }
  }

  // --- Labels ---

  private dropLabel(item: Item): void {
    this.labelled.delete(item);
    if (!item.label) return;
    const { mesh } = item.label;
    this.group.remove(mesh);
    mesh.material.map?.dispose();
    mesh.material.dispose();
    item.label = null;
  }

  private buildLabel(item: Item): void {
    this.dropLabel(item);
    const { label } = item.entity;
    if (!label || !label.text.trim() || typeof document === 'undefined') return;
    item.label = this.makeLabel(label);
    if (!item.label) return;
    this.group.add(item.label.mesh);
    this.labelled.add(item);
  }

  private makeLabel({ text, size = 0.08, color = '#eaf3fc' }: WorldLabel): Label | null {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const em = this.fine ? 56 : 40;
    const font = `600 ${em}px -apple-system, "Segoe UI", Roboto, sans-serif`;
    ctx.font = font;
    const lines = wrapLabel(text, (s) => ctx.measureText(s).width, em * LABEL_MAX_WIDTH_EM);
    const pad = em * 0.4;
    const lineHeight = em * 1.25;
    canvas.width = Math.ceil(Math.max(...lines.map((s) => ctx.measureText(s).width)) + pad * 2);
    canvas.height = Math.ceil(lines.length * lineHeight + pad);
    ctx.font = font; // Resizing the canvas reset it.
    ctx.fillStyle = 'rgba(11, 22, 38, 0.72)';
    ctx.beginPath();
    ctx.roundRect(0, 0, canvas.width, canvas.height, em * 0.3);
    ctx.fill();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color;
    lines.forEach((s, i) => ctx.fillText(s, canvas.width / 2, pad / 2 + (i + 0.5) * lineHeight));
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(
      this.labelGeometry,
      new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false }),
    );
    const metres = size / em;
    mesh.scale.set(canvas.width * metres, canvas.height * metres, 1);
    return { mesh, height: canvas.height * metres };
  }
}

/** Breaks text at spaces and newlines; a single word wider than a line is cut. */
export function wrapLabel(text: string, width: (s: string) => number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (let word of paragraph.split(/\s+/).filter(Boolean)) {
      const joined = line ? `${line} ${word}` : word;
      if (width(joined) <= maxWidth) {
        line = joined;
        continue;
      }
      if (line) lines.push(line);
      while (width(word) > maxWidth && word.length > 1) {
        let n = word.length - 1;
        while (n > 1 && width(word.slice(0, n)) > maxWidth) n--;
        lines.push(word.slice(0, n));
        word = word.slice(n);
      }
      line = word;
    }
    if (line) lines.push(line);
  }
  return lines;
}
