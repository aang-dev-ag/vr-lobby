import * as THREE from 'three';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { labelPxFor, worldCurveSegmentsFor, type WorldDetailChoice } from '../scene/displaySettings.ts';
import type { GraphicsProfile } from '../scene/graphicsProfile.ts';
import { LAYERS } from '../ui/layers.ts';
import { Tag } from '../ui/tag.ts';
import type { AssetVisuals, ModelInstance } from './assets/assetVisuals.ts';
import { AimSpheres, type SphereMember } from './aimSpheres.ts';
import { rayToShape, shapeHalfExtents } from './shapeMath.ts';
import { WorldInstances, type InstanceMember } from './worldInstances.ts';
import type { WorldEntity, WorldLabel, WorldShape, WorldStore } from './types.ts';

export type WorldViewProfile = Pick<GraphicsProfile, 'id'> &
  Partial<Pick<GraphicsProfile, 'worldDetail' | 'antiAliasing'>>;

export interface WorldViewOptions {
  store: Pick<WorldStore, 'entities' | 'subscribe'>;
  /** Coarser curves and smaller labels when the headset draws the room itself. Default: full. */
  profile?: WorldViewProfile;
  /** Where models and textures come from. Without it entities show only their shapes. */
  assets?: Pick<AssetVisuals, 'model' | 'texture'>;
}

export interface WorldPick {
  id: string;
  /** Metres along the ray. */
  distance: number;
}

interface Item extends SphereMember {
  entity: WorldEntity;
  /** Carries the entity's pose; what `objectFor` returns. Out of the scene while there is nothing in it to draw. */
  object: THREE.Group;
  /** How it is drawn in a batch: `instance.batch` is set while it is. */
  instance: InstanceMember;
  /** Its own mesh, once it has needed one; out of `object` while it is drawn in a batch. */
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial> | null;
  geometryKey: string;
  emissive: THREE.Color;
  label: Tag | null;
  /** What the label was last placed for: the pose and the viewer. */
  faced: number[];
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
const isUnit = ({ kind }: WorldShape): boolean => kind !== 'capsule' && kind !== 'torus';
const LABEL_GAP_M = 0.03;
const LABEL_MAX_WIDTH_EM = 18;
const HIGHLIGHT = new THREE.Color(0x3f7fa8);
const DEFAULT_COLOR = '#cccccc';
/** A label stays as it is until the thing or the viewer has moved by more than this. */
const LABEL_STILL = 1e-3;

const lookFrom = new THREE.Vector3();
const lookMatrix = new THREE.Matrix4();
const parentTurn = new THREE.Quaternion();

/**
 * What `mesh.lookAt(viewer)` does, without bringing the world matrices of it and its parents up to
 * date first, which costs too much for every label in every frame.
 */
function faceViewer(mesh: THREE.Object3D, parent: THREE.Object3D, viewer: THREE.Vector3): void {
  lookFrom.copy(mesh.position).applyMatrix4(parent.matrixWorld);
  mesh.quaternion.setFromRotationMatrix(lookMatrix.lookAt(viewer, lookFrom, mesh.up));
  parentTurn.setFromRotationMatrix(lookMatrix.extractRotation(parent.matrixWorld));
  mesh.quaternion.premultiply(parentTurn.invert());
}

const still = (a: number, b: number): boolean => Math.abs(a - b) <= LABEL_STILL;

/** Whether the pose or the viewer differ from what `faced` holds, which then takes them. */
function hasMoved(faced: number[], { position: p, quaternion: q }: THREE.Object3D, v: THREE.Vector3): boolean {
  // A new `faced` holds NaN, which is never still.
  if (
    still(p.x, faced[0]!) && still(p.y, faced[1]!) && still(p.z, faced[2]!) &&
    still(q.x, faced[3]!) && still(q.y, faced[4]!) && still(q.z, faced[5]!) && still(q.w, faced[6]!) &&
    still(v.x, faced[7]!) && still(v.y, faced[8]!) && still(v.z, faced[9]!)
  )
    return false;
  faced[0] = p.x;
  faced[1] = p.y;
  faced[2] = p.z;
  faced[3] = q.x;
  faced[4] = q.y;
  faced[5] = q.z;
  faced[6] = q.w;
  faced[7] = v.x;
  faced[8] = v.y;
  faced[9] = v.z;
  return true;
}

/**
 * Draws the world's entities, plus a floating label where there is one. Follows the store by itself;
 * poses that change every frame come in through `setPose`.
 *
 * Opaque, untextured boxes, balls, cylinders and cones without a model are drawn together, one
 * `InstancedMesh` per kind and finish (worldInstances.ts). One that is lit up, see-through, glowing,
 * textured or has a model is drawn by its own mesh for as long as it is so.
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
  /** Lit up, fading, or about to be: the only ones `update` steps. */
  private readonly activeHover = new Set<Item>();
  private readonly instances: WorldInstances;
  /** The sphere round each item's position outside which a ray cannot hit it. */
  private readonly spheres = new AimSpheres<Item>();
  private readonly geometries = new Map<string, { geometry: THREE.BufferGeometry; users: number }>();
  private highlighted: ReadonlySet<string> = new Set();
  private readonly unsubscribe: () => void;
  private detail: WorldDetailChoice;
  private smoothCutout: boolean;
  private readonly assets: WorldViewOptions['assets'];

  private readonly origin: Vec3Tuple = [0, 0, 0];
  private readonly direction: Vec3Tuple = [0, 0, 0];
  private readonly pos: Vec3Tuple = [0, 0, 0];
  private readonly rot: QuatTuple = [0, 0, 0, 1];
  private readonly half: Vec3Tuple = [0, 0, 0];
  private readonly picked: WorldPick = { id: '', distance: 0 };
  private rev = 0;

  constructor({ store, profile, assets }: WorldViewOptions) {
    this.assets = assets;
    this.group.name = 'agent-world';
    this.detail = profile?.worldDetail ?? (profile?.id === 'steam-frame' ? 'low' : 'normal');
    this.smoothCutout = profile?.antiAliasing !== 'off';
    this.instances = new WorldInstances(this.group, {
      take: (key, shape) => this.takeGeometry(key, shape),
      release: (key) => this.releaseGeometry(key),
    });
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
          this.rev++;
          for (const id of [...this.items.keys()]) this.remove(id);
          break;
        case 'update': {
          const item = this.items.get(change.entity.id);
          if (!item) break;
          item.entity = change.entity;
          const { patch } = change;
          // A changed pose counts in `setPose` below.
          if ('shape' in patch || 'scale' in patch || 'grabbable' in patch || 'body' in patch || 'tags' in patch) this.rev++;
          if (patch.shape !== undefined || patch.scale !== undefined) this.buildMesh(item);
          else {
            if (patch.grabbable !== undefined) this.measure(item);
            if (patch.material !== undefined) this.styleMesh(item);
          }
          if (patch.model !== undefined || patch.scale !== undefined) this.syncModel(item);
          if (patch.model !== undefined) this.styleMesh(item);
          if (patch.label !== undefined) this.buildLabel(item);
          if (patch.pos || patch.rot) this.setPose(change.entity.id, change.entity.pos, change.entity.rot);
          break;
        }
      }
    });
  }

  setProfile(profile?: WorldViewProfile): void {
    const nextDetail = profile?.worldDetail ?? (profile?.id === 'steam-frame' ? 'low' : 'normal');
    const nextSmooth = profile?.antiAliasing !== 'off';
    const smoothChanged = nextSmooth !== this.smoothCutout;
    this.detail = nextDetail;
    this.smoothCutout = nextSmooth;
    if (!smoothChanged) return;
    for (const item of this.items.values()) {
      if (item.mesh && item.texture?.userData.cutout) this.styleMesh(item);
    }
  }

  /**
   * Goes up whenever an entity comes, goes, moves or changes shape or kind. While it stands still, so does
   * whatever was worked out from the entities and their poses.
   */
  get revision(): number {
    return this.rev;
  }

  /** The object that carries an entity's pose. */
  objectFor(id: string): THREE.Object3D | null {
    return this.items.get(id)?.object ?? null;
  }

  setPose(id: string, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void {
    const item = this.items.get(id);
    if (!item) return;
    const { position: p, quaternion: q } = item.object;
    if (p.x === pos[0] && p.y === pos[1] && p.z === pos[2] && q.x === rot[0] && q.y === rot[1] && q.z === rot[2] && q.w === rot[3]) return;
    p.set(pos[0], pos[1], pos[2]);
    this.spheres.move(item, pos[0], pos[1], pos[2]);
    q.set(rot[0], rot[1], rot[2], rot[3]);
    this.instances.move(item.instance);
    this.rev++;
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
    for (const { entity, object } of this.spheres.along(this.origin, this.direction)) {
      if (!entity.shape || ((entity.body?.sensor || entity.audio_zone) && !entity.grabbable)) continue;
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

  /** The grabbable entities that may have their surface within `reach` of the point, and some a little further off. */
  *grabbableNear(point: Readonly<Vec3Tuple>, reach: number): IterableIterator<WorldEntity> {
    for (const { entity } of this.spheres.near(point, reach)) if (entity.grabbable && entity.shape) yield entity;
  }

  /** Entities to light up softly (aimed at, or in reach). The set is read every frame, not copied. */
  setHighlighted(ids: ReadonlySet<string>): void {
    this.highlighted = ids;
  }

  /** Shows everything as it is without the player pointing at it, until the returned function is called. */
  withoutHighlights(): () => void {
    const lit = [...this.activeHover].filter((item) => item.hover > 0);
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
    for (const id of this.highlighted) {
      const item = this.items.get(id);
      if (item) this.activeHover.add(item);
    }
    for (const item of this.activeHover) {
      const want = this.highlighted.has(item.entity.id) ? 1 : 0;
      if ((item.entity.shape || item.model) && item.hover !== want) {
        const was = item.hover;
        item.hover += (want - item.hover) * k;
        if (Math.abs(want - item.hover) < 0.01) item.hover = want;
        // Lighting up takes it out of its batch; going dark puts it back.
        if ((was === 0) !== (item.hover === 0)) this.styleMesh(item);
        item.mesh?.material.emissive.copy(item.emissive).lerp(HIGHLIGHT, 0.6 * item.hover);
        item.model?.highlight(HIGHLIGHT, 0.6 * item.hover);
      }
      if (!want && item.hover === 0) this.activeHover.delete(item);
    }
    for (const { entity, object, label, faced } of this.labelled) {
      if (!label || !hasMoved(faced, object, viewer)) continue;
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
      faceViewer(label.mesh, this.group, viewer);
    }
  }

  dispose(): void {
    this.unsubscribe();
    for (const id of [...this.items.keys()]) this.remove(id);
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
      instance: {
        position: object.position,
        quaternion: object.quaternion,
        scale: new THREE.Vector3(1, 1, 1),
        color: new THREE.Color(),
        batch: null,
        index: 0,
      },
      mesh: null,
      geometryKey: '',
      emissive: new THREE.Color(0),
      label: null,
      faced: new Array<number>(10).fill(NaN),
      slot: 0,
      hover: 0,
      model: null,
      modelAsset: '',
      releaseModel: null,
      texture: null,
      textureAsset: '',
      releaseTexture: null,
    };
    this.items.set(entity.id, item);
    this.spheres.add(item);
    this.rev++;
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
    this.activeHover.delete(item);
    this.items.delete(id);
    this.spheres.remove(item);
    this.rev++;
  }

  /** Out of its batch, and its own mesh gone. */
  private dropMesh(item: Item): void {
    this.instances.remove(item.instance);
    if (!item.mesh) return;
    item.object.remove(item.mesh);
    item.mesh.material.dispose();
    this.releaseGeometry(item.geometryKey);
    item.mesh = null;
  }

  private buildMesh(item: Item): void {
    this.dropMesh(item);
    this.measure(item);
    item.faced.fill(NaN);
    const { shape, scale = 1 } = item.entity;
    if (!shape) {
      this.group.add(item.object);
      return this.takeTexture(item, '');
    }
    const [a, b = a, c = a] = shape.size;
    const size = item.instance.scale;
    if (shape.kind === 'box') size.set(a, b, c);
    else if (shape.kind === 'sphere') size.setScalar(a);
    else if (isUnit(shape)) size.set(a, b, a);
    else size.setScalar(1);
    size.multiplyScalar(scale);
    item.geometryKey = isUnit(shape) ? shape.kind : `${shape.kind}:${a}:${b}`;
    this.styleMesh(item);
  }

  private measure(item: Item): void {
    const { shape, scale = 1, grabbable } = item.entity;
    if (!shape) return this.spheres.resize(item, -1);
    const least = grabbable ? MIN_AIM_HALF_M : 0;
    const [x, y, z] = shapeHalfExtents(shape, scale, this.half);
    this.spheres.resize(
      item,
      shape.kind === 'sphere' ? Math.max(x, least) : Math.hypot(Math.max(x, least), Math.max(y, least), Math.max(z, least)),
    );
  }

  /** Draws the shape as its material, model and highlight ask for: in a batch, or by a mesh of its own. */
  private styleMesh(item: Item): void {
    const { shape, material: look, model } = item.entity;
    if (!shape) return;
    const { color, emissive, opacity = 1, metalness = 0, roughness = 0.6, texture } = look ?? {};
    // May hand over the texture at once, which styles the mesh; the rest here then repeats it.
    this.takeTexture(item, texture ?? '');
    item.emissive.set(emissive ?? '#000000');
    if (isUnit(shape) && !model && !texture && opacity >= 1 && item.emissive.getHex() === 0 && item.hover === 0) {
      // Its own mesh, if it has one, is kept for the next time: making one again could compile a shader again.
      if (item.mesh) item.object.remove(item.mesh);
      this.group.remove(item.object);
      item.instance.color.set(color ?? DEFAULT_COLOR);
      this.instances.put(item.instance, shape, metalness, roughness);
      return;
    }
    this.instances.remove(item.instance);
    item.mesh ??= new THREE.Mesh(this.takeGeometry(item.geometryKey, shape), new THREE.MeshStandardMaterial());
    item.mesh.scale.copy(item.instance.scale);
    item.object.add(item.mesh);
    this.group.add(item.object);
    const material = item.mesh.material;
    // Cut out, not blended: that needs no sorting, and is cheaper in a headset.
    const alphaTest = item.texture?.userData.cutout ? 0.5 * opacity : 0;
    const transparent = opacity < 1;
    const alphaToCoverage = alphaTest > 0 && !transparent && this.smoothCutout;
    if (
      material.map !== item.texture ||
      material.alphaTest !== alphaTest ||
      material.alphaToCoverage !== alphaToCoverage ||
      material.transparent !== transparent
    ) {
      material.needsUpdate = true;
    }
    material.map = item.texture;
    material.alphaTest = alphaTest;
    material.alphaToCoverage = alphaToCoverage;
    material.color.set(color ?? (item.texture ? '#ffffff' : DEFAULT_COLOR));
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
    const round = worldCurveSegmentsFor(this.detail);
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
        return new THREE.CapsuleGeometry(
          a,
          Math.max(0, b - 2 * a),
          this.detail === 'high' ? 12 : this.detail === 'normal' ? 8 : 5,
          round,
        );
      case 'torus':
        return new THREE.TorusGeometry(
          a,
          b,
          this.detail === 'high' ? 18 : this.detail === 'normal' ? 14 : 8,
          this.detail === 'high' ? 56 : this.detail === 'normal' ? 40 : 24,
        ).rotateX(Math.PI / 2);
    }
  }

  // --- Labels ---

  private dropLabel(item: Item): void {
    this.labelled.delete(item);
    item.label?.dispose();
    item.label = null;
  }

  private buildLabel(item: Item): void {
    this.dropLabel(item);
    const { label } = item.entity;
    if (!label || !label.text.trim() || typeof document === 'undefined') return;
    item.label = this.makeLabel(label);
    item.faced.fill(NaN);
    this.group.add(item.label.mesh);
    this.labelled.add(item);
  }

  private makeLabel({ text, size = 0.08, color }: WorldLabel): Tag {
    const tag = new Tag({ size, px: labelPxFor(this.detail), wrapEm: LABEL_MAX_WIDTH_EM, layer: LAYERS.nameplate });
    tag.show({ text, color });
    return tag;
  }
}
