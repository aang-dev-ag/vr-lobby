/**
 * One `InstancedMesh` for all the plain solids of a kind: opaque, untextured boxes, balls, cylinders
 * and cones that are not lit up cost one draw call per eye together instead of one each.
 */
import * as THREE from 'three';
import type { WorldShape } from './types.ts';

/** One thing drawn as an instance. Whoever owns it writes its pose, size and colour, then tells `WorldInstances`. */
export interface InstanceMember {
  readonly position: THREE.Vector3;
  readonly quaternion: THREE.Quaternion;
  readonly scale: THREE.Vector3;
  readonly color: THREE.Color;
  /** Kept by `WorldInstances`; null and meaningless while not drawn here. */
  batch: InstanceBatch | null;
  index: number;
}

export interface InstanceBatch {
  readonly key: string;
  readonly geometryKey: string;
  readonly material: THREE.MeshStandardMaterial;
  mesh: THREE.InstancedMesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  /** By instance index. */
  readonly members: InstanceMember[];
}

/** The unit geometries are shared with the meshes drawn on their own, and counted by their owner. */
export interface GeometryPool {
  take(key: string, shape: WorldShape): THREE.BufferGeometry;
  release(key: string): void;
}

const FIRST_CAPACITY = 16;
const matrix = new THREE.Matrix4();

/**
 * Says that the numbers of one instance changed. Only the stretch from the first to the last one changed since the last
 * frame goes to the GPU, or one moving ball among thousands of blocks would send all of them again in every frame.
 */
function changed(attribute: THREE.InstancedBufferAttribute, index: number): void {
  attribute.needsUpdate = true;
  const from = index * attribute.itemSize;
  const to = from + attribute.itemSize;
  // three.js empties the list once they are there.
  const range = attribute.updateRanges[0];
  if (!range) return attribute.addUpdateRange(from, attribute.itemSize);
  const end = Math.max(range.start + range.count, to);
  range.start = Math.min(range.start, from);
  range.count = end - range.start;
}

export class WorldInstances {
  private readonly batches = new Map<string, InstanceBatch>();
  private readonly parent: THREE.Object3D;
  private readonly geometries: GeometryPool;

  constructor(parent: THREE.Object3D, geometries: GeometryPool) {
    this.parent = parent;
    this.geometries = geometries;
  }

  /** Draws the member in the batch of its shape and finish, moving it there from another one. */
  put(member: InstanceMember, shape: WorldShape, metalness: number, roughness: number): void {
    const key = `${shape.kind}:${metalness}:${roughness}`;
    if (member.batch?.key !== key) {
      this.remove(member);
      const batch = this.batches.get(key) ?? this.create(key, shape, metalness, roughness);
      if (batch.members.length === batch.mesh.instanceMatrix.count) this.grow(batch);
      member.batch = batch;
      member.index = batch.members.length;
      batch.members.push(member);
      batch.mesh.count = batch.members.length;
    }
    this.move(member);
    this.paint(member);
  }

  /** Its position, rotation or size changed. */
  move(member: InstanceMember): void {
    const { batch } = member;
    if (!batch) return;
    batch.mesh.setMatrixAt(member.index, matrix.compose(member.position, member.quaternion, member.scale));
    changed(batch.mesh.instanceMatrix, member.index);
  }

  remove(member: InstanceMember): void {
    const { batch, index } = member;
    if (!batch) return;
    member.batch = null;
    const last = batch.members.pop()!;
    batch.mesh.count = batch.members.length;
    if (last !== member) {
      // The last one takes the free place.
      batch.members[index] = last;
      last.index = index;
      this.move(last);
      this.paint(last);
    }
    if (batch.members.length === 0) this.drop(batch);
  }

  private paint(member: InstanceMember): void {
    const { mesh } = member.batch!;
    mesh.setColorAt(member.index, member.color);
    changed(mesh.instanceColor!, member.index);
  }

  private create(key: string, shape: WorldShape, metalness: number, roughness: number): InstanceBatch {
    // White: the instance colour multiplies it.
    const material = new THREE.MeshStandardMaterial({ color: 0xffffff, metalness, roughness });
    const geometry = this.geometries.take(shape.kind, shape);
    const mesh = this.makeMesh(key, geometry, material, FIRST_CAPACITY);
    const batch: InstanceBatch = { key, geometryKey: shape.kind, material, mesh, members: [] };
    this.batches.set(key, batch);
    return batch;
  }

  private makeMesh(
    key: string,
    geometry: THREE.BufferGeometry,
    material: THREE.MeshStandardMaterial,
    capacity: number,
  ): InstanceBatch['mesh'] {
    const mesh = new THREE.InstancedMesh(geometry, material, capacity);
    mesh.name = `agent-world-batch:${key}`;
    // There from the first render, so that the shader is compiled with it.
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3).fill(1), 3);
    mesh.count = 0;
    // The instances are all over the room, and move.
    mesh.frustumCulled = false;
    // The mesh itself stays put: each instance has its own matrix.
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    this.parent.add(mesh);
    return mesh;
  }

  private grow(batch: InstanceBatch): void {
    const old = batch.mesh;
    const mesh = this.makeMesh(batch.key, old.geometry, batch.material, old.instanceMatrix.count * 2);
    mesh.instanceMatrix.array.set(old.instanceMatrix.array);
    mesh.instanceColor!.array.set(old.instanceColor!.array);
    mesh.count = old.count;
    old.removeFromParent();
    old.dispose();
    batch.mesh = mesh;
  }

  private drop(batch: InstanceBatch): void {
    batch.mesh.removeFromParent();
    batch.mesh.dispose();
    batch.material.dispose();
    this.geometries.release(batch.geometryKey);
    this.batches.delete(batch.key);
  }
}
