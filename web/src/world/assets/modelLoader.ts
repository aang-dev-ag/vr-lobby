/**
 * Turns the bytes of a GLB into something to draw. Imported only when a room first shows a model:
 * three.js' GLTFLoader is a download of its own (see `codeSplitting` in vite.config.ts).
 *
 * The bytes have passed `inspectGlb`, so they refer to nothing outside themselves. The loading manager
 * makes sure of it once more: the loader wraps embedded pictures in `blob:` addresses and gets to
 * open those and nothing else.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone as cloneWithSkeletons } from 'three/examples/jsm/utils/SkeletonUtils.js';

/** The room has no reflections to show, and a fully metallic surface without any is black. */
const MAX_METALNESS = 0.5;

export interface ModelOptions {
  maxTexturePx: number;
  /** Leave out what a mobile GPU cannot afford: real refraction draws the room once more per eye. */
  simple: boolean;
  /** Anisotropic filtering level for all textures in the model. */
  maxAnisotropy?: number;
}

export interface ModelInstance {
  readonly object: THREE.Object3D;
  /** 0..1: how much of `color` the model glows with. */
  highlight(color: THREE.Color, amount: number): void;
  dispose(): void;
}

/** A loaded model. Instances share its geometry and textures and must go before it does. */
export interface ModelTemplate {
  instantiate(): ModelInstance;
  setAnisotropy(anisotropy: number): void;
  dispose(): void;
}

function eachMesh(root: THREE.Object3D, visit: (mesh: THREE.Mesh) => void): void {
  root.traverse((object) => {
    // Points and lines have a geometry and a material too.
    if ('geometry' in object && 'material' in object) visit(object as THREE.Mesh);
  });
}

const materialsOf = (mesh: THREE.Mesh): THREE.Material[] => (Array.isArray(mesh.material) ? mesh.material : [mesh.material]);

function texturesOf(material: THREE.Material): THREE.Texture[] {
  return Object.values(material).filter((v): v is THREE.Texture => v instanceof THREE.Texture);
}

/** A file's own lights would light the whole room, and its cameras are of no use: keeps only their place. */
function removeLightsAndCameras(root: THREE.Object3D): void {
  const found: THREE.Object3D[] = [];
  root.traverse((object) => {
    if (object instanceof THREE.Light || object instanceof THREE.Camera) found.push(object);
  });
  for (const object of found) {
    const plain = new THREE.Object3D();
    plain.position.copy(object.position);
    plain.quaternion.copy(object.quaternion);
    plain.scale.copy(object.scale);
    if (object.children.length) plain.add(...object.children);
    object.parent?.add(plain);
    object.removeFromParent();
    if (object instanceof THREE.Light) object.dispose();
  }
}

async function shrink(source: THREE.Texture['source'], maxPx: number): Promise<void> {
  const image: unknown = source.data;
  if (!(image instanceof ImageBitmap)) return;
  const factor = maxPx / Math.max(image.width, image.height);
  if (factor >= 1) return;
  source.data = await createImageBitmap(image, {
    resizeWidth: Math.max(1, Math.round(image.width * factor)),
    resizeHeight: Math.max(1, Math.round(image.height * factor)),
    resizeQuality: 'high',
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  });
  source.needsUpdate = true;
  image.close();
}

function adjustMaterial(material: THREE.Material, simple: boolean): void {
  if (material instanceof THREE.MeshStandardMaterial) material.metalness = Math.min(material.metalness, MAX_METALNESS);
  if (simple && material instanceof THREE.MeshPhysicalMaterial && material.transmission > 0) {
    material.transmission = 0;
    material.transparent = true;
    material.depthWrite = false;
    material.opacity = Math.min(material.opacity, 0.4);
  }
}

export async function loadModel(
  bytes: Uint8Array,
  { maxTexturePx, simple, maxAnisotropy }: ModelOptions,
): Promise<ModelTemplate> {
  const manager = new THREE.LoadingManager();
  manager.setURLModifier((url) => {
    if (!url.startsWith('blob:')) throw new Error(`a model may not load ${url.slice(0, 80)}`);
    return url;
  });
  const { scene } = await new GLTFLoader(manager).parseAsync(bytes.slice().buffer, '');

  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  removeLightsAndCameras(scene);
  eachMesh(scene, (mesh) => {
    geometries.add(mesh.geometry);
    for (const material of materialsOf(mesh)) materials.add(material);
  });
  const initialAniso = Math.min(16, Math.max(1, maxAnisotropy ?? 4));
  for (const material of materials) {
    adjustMaterial(material, simple);
    for (const texture of texturesOf(material)) {
      texture.anisotropy = initialAniso;
      textures.add(texture);
    }
  }
  const free = (): void => {
    for (const geometry of geometries) geometry.dispose();
    for (const material of materials) material.dispose();
    for (const texture of textures) {
      texture.dispose();
      if (texture.source.data instanceof ImageBitmap) texture.source.data.close();
    }
  };
  try {
    // One after the other: full-size copies of several pictures at once are what takes the memory.
    for (const source of new Set(Array.from(textures, (texture) => texture.source))) await shrink(source, maxTexturePx);
  } catch (err) {
    free();
    throw err;
  }
  return {
    instantiate: () => instantiate(scene),
    setAnisotropy(anisotropy: number) {
      const clamped = Math.min(16, Math.max(1, anisotropy));
      for (const texture of textures) {
        if (texture.anisotropy !== clamped) {
          texture.anisotropy = clamped;
          texture.needsUpdate = true;
        }
      }
    },
    dispose: free,
  };
}

/** Its own materials, so that one can light up alone; everything heavy is shared. */
function instantiate(scene: THREE.Object3D): ModelInstance {
  const object = cloneWithSkeletons(scene);
  const copies = new Map<THREE.Material, THREE.Material>();
  const glowing: Array<{ material: THREE.MeshStandardMaterial; emissive: THREE.Color }> = [];
  const copy = (material: THREE.Material): THREE.Material => {
    let own = copies.get(material);
    if (!own) {
      own = material.clone();
      copies.set(material, own);
      if (own instanceof THREE.MeshStandardMaterial) glowing.push({ material: own, emissive: own.emissive.clone() });
    }
    return own;
  };
  eachMesh(object, (mesh) => {
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(copy) : copy(mesh.material);
  });
  return {
    object,
    highlight(color, amount) {
      for (const { material, emissive } of glowing) material.emissive.copy(emissive).lerp(color, amount);
    },
    dispose() {
      object.removeFromParent();
      for (const material of copies.values()) material.dispose();
      object.traverse((child) => {
        if (child instanceof THREE.SkinnedMesh) child.skeleton.dispose();
      });
    },
  };
}
