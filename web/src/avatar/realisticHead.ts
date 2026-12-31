/**
 * The realistic head: a glTF 2.0 head-and-shoulders bust with the 52 ARKit shape keys
 * (public/avatar/realistic-head.glb, built by scripts/avatar/build-realistic-head.py), moved by the
 * same FaceFrame as the simple bust.
 *
 * What the file has to be (the contract; any head made to it can stand in):
 *  - metres, +Y up, the face looks along -Z, the origin at the point a headset's pose is given for
 *    (0.03 m below and 0.1 m behind the middle of the eyes);
 *  - two nodes `head` and `body` at the origin; what turns with the head hangs under `head`, and
 *    what bends between the two (the neck) is skinned to both;
 *  - shape keys named as ARKit names them (`extras.targetNames`), on any mesh, any subset. Only
 *    the face should have many: every other mesh is drawn without morphing or with a few keys;
 *  - optionally a node `mouth` under `head`, where the voice comes from.
 *
 * This module is downloaded, with three.js' GLTFLoader, only when a player chooses the realistic head.
 */
import * as THREE from 'three';
import { applyMorphWeights, easeMorphWeights, faceFrameToMorphWeights, morphIndexMap } from './faceMorphs.ts';
import { ARKIT52_COUNT } from '../protocol/arkit52.ts';
import type { FaceFrame } from './types.ts';

export const REALISTIC_HEAD_URL = './avatar/realistic-head.glb';

/**
 * The clothes fade out towards where the bust is cut, as the simple bust's shoulders do: downwards to
 * the cut at the chest (metres below the origin), and sideways to the cuts at the arms.
 */
const FADE_FROM_Y = -0.2;
const FADE_TO_Y = -0.292;
const FADE_FROM_X = 0.15;
const FADE_TO_X = 0.212;

interface Morphed {
  influences: number[];
  map: Int8Array;
}

const fetched = new Map<string, Promise<ArrayBuffer>>();

function bytesOf(url: string): Promise<ArrayBuffer> {
  let bytes = fetched.get(url);
  if (!bytes) {
    bytes = fetch(url).then((response) => {
      if (!response.ok) throw new Error(`the head could not be loaded (HTTP ${response.status})`);
      return response.arrayBuffer();
    });
    // A failure is not kept: the next try asks again.
    bytes.catch(() => fetched.delete(url));
    fetched.set(url, bytes);
  }
  return bytes;
}

/** Makes a material fade out towards the cuts, by where the vertex is in the file (before any bending). */
function fadeDownwards(material: THREE.Material): void {
  material.transparent = true;
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vBustFade;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>\nvBustFade = smoothstep(${FADE_TO_Y.toFixed(3)}, ${FADE_FROM_Y.toFixed(3)}, position.y) * (1.0 - smoothstep(${FADE_FROM_X.toFixed(3)}, ${FADE_TO_X.toFixed(3)}, abs(position.x)));`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vBustFade;')
      .replace('#include <alphatest_fragment>', 'diffuseColor.a *= vBustFade;\n#include <alphatest_fragment>');
  };
  material.customProgramCacheKey = () => 'vr-lobby-bust-fade';
}

export class RealisticHead {
  /** Put where the head is; its own turning is done inside. Empty until `ready`. */
  readonly object = new THREE.Group();
  /** Resolves when the head is drawn; rejects when the file cannot be used. */
  readonly ready: Promise<void>;
  private head: THREE.Object3D | null = null;
  private body: THREE.Object3D | null = null;
  private mouth: THREE.Object3D | null = null;
  private morphed: Morphed[] = [];
  private readonly target = new Float32Array(ARKIT52_COUNT);
  private readonly weights = new Float32Array(ARKIT52_COUNT);
  private disposed = false;

  constructor(url: string = REALISTIC_HEAD_URL) {
    this.object.name = 'avatar-realistic-head';
    this.ready = this.load(url);
  }

  private async load(url: string): Promise<void> {
    const [{ GLTFLoader }, bytes] = await Promise.all([import('three/examples/jsm/loaders/GLTFLoader.js'), bytesOf(url)]);
    const gltf = await new GLTFLoader().parseAsync(bytes, '');
    const root = gltf.scene;
    const head = root.getObjectByName('head');
    const body = root.getObjectByName('body');
    if (!head || !body) throw new Error('the head file has no `head` and `body` nodes');
    if (this.disposed) {
      disposeTree(root);
      return;
    }
    root.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh) return;
      // The bust is small and always near its place: testing it against the view costs more than it saves,
      // and a bent neck or an open jaw must not be cut away by the bounds of the resting shape.
      mesh.frustumCulled = false;
      if (mesh.morphTargetDictionary && mesh.morphTargetInfluences) {
        this.morphed.push({ influences: mesh.morphTargetInfluences, map: morphIndexMap(mesh.morphTargetDictionary, mesh.morphTargetInfluences.length) });
      }
      const material = mesh.material as THREE.MeshStandardMaterial;
      // The room has nothing to mirror: without this a skin looks wet.
      material.envMapIntensity = 0;
      const morphs = mesh.morphTargetInfluences?.length ?? 0;
      if (mesh.geometry.boundingBox === null) mesh.geometry.computeBoundingBox();
      // What reaches down to the cut and is not the face: the clothes.
      if (morphs === 0 && !material.alphaTest && mesh.geometry.boundingBox!.min.y < FADE_FROM_Y) fadeDownwards(material);
      // The eyes lie in the shade of their sockets, where the room's light is all sky: they would be blue-grey.
      if (child.name === 'eyes' && material.map) {
        material.emissive.setScalar(1);
        material.emissiveMap = material.map;
        material.emissiveIntensity = 0.3;
      }
      if (!(mesh as THREE.SkinnedMesh).isSkinnedMesh) {
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
      }
    });
    this.head = head;
    this.body = body;
    this.mouth = root.getObjectByName('mouth') ?? null;
    this.object.add(root);
  }

  get loaded(): boolean {
    return this.head !== null;
  }

  /** Triangles drawn, for the performance numbers. */
  get triangles(): number {
    let count = 0;
    this.object.traverse((child) => {
      const geometry = (child as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
      if (geometry) count += (geometry.index?.count ?? geometry.getAttribute('position').count) / 3;
    });
    return count;
  }

  getMouthWorldPosition(out: THREE.Vector3): THREE.Vector3 {
    return (this.mouth ?? this.head ?? this.object).getWorldPosition(out);
  }

  /**
   * `headQuaternion`: the head's turning in the room; `bodyYaw`: where the shoulders face, about +Y.
   * `this.object` is expected to carry the position only.
   */
  update(face: FaceFrame, headQuaternion: THREE.Quaternion, bodyYaw: number, dtSec: number): void {
    if (!this.head || !this.body) return;
    this.head.quaternion.copy(headQuaternion);
    this.body.rotation.set(0, bodyYaw, 0);
    faceFrameToMorphWeights(face, this.target);
    easeMorphWeights(this.weights, this.target, dtSec * 1000);
    for (const { influences, map } of this.morphed) applyMorphWeights(influences, map, this.weights);
  }

  dispose(): void {
    this.disposed = true;
    disposeTree(this.object);
    this.object.clear();
    this.head = this.body = this.mouth = null;
    this.morphed = [];
  }
}

function disposeTree(root: THREE.Object3D): void {
  const textures = new Set<THREE.Texture>();
  root.traverse((child) => {
    const mesh = child as THREE.SkinnedMesh;
    if (!mesh.isMesh) return;
    mesh.geometry.dispose();
    if (mesh.isSkinnedMesh) mesh.skeleton.dispose();
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      for (const value of Object.values(material)) if (value instanceof THREE.Texture) textures.add(value);
      material.dispose();
    }
  });
  for (const texture of textures) texture.dispose();
}
