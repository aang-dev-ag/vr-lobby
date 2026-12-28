/**
 * Looks through a GLB before three.js gets to see it: whether it is whole, stands on its own, needs
 * nothing the room cannot decode, and stays within the limits. Free of three.js.
 *
 * The limits on lengths and counts matter as much as the ones on triangles: a few hundred bytes of
 * JSON can ask a loader for gigabytes of zeros, or draw one mesh a million times.
 */
import {
  WORLD_MAX_IMAGE_PIXELS,
  WORLD_MAX_MODEL_PARTS,
  WORLD_MAX_MODEL_TEXTURES,
  WORLD_MAX_MODEL_TRIANGLES,
  WorldError,
} from '../types.ts';
import { imageSize, sniffMime } from './sniff.ts';

export interface GlbInfo {
  triangles: number;
  textures: number;
  /** The corners of its box, in the file's own metres. Null when the file does not say. */
  bounds: { min: [number, number, number]; max: [number, number, number] } | null;
}

/** Extensions the loader would act on and this room does not have the means for, or does not want. */
const REFUSED: Record<string, string> = {
  KHR_draco_mesh_compression: 'Draco compression',
  EXT_meshopt_compression: 'meshopt compression',
  KHR_meshopt_compression: 'meshopt compression',
  KHR_texture_basisu: 'KTX2 textures',
  EXT_texture_avif: 'AVIF textures',
  EXT_mesh_gpu_instancing: 'GPU instancing',
};
/** What a file may require. Others are fine as long as the file can be shown without them. */
const SUPPORTED = new Set([
  'KHR_lights_punctual',
  'KHR_materials_anisotropy',
  'KHR_materials_clearcoat',
  'KHR_materials_diffuse_roughness',
  'KHR_materials_dispersion',
  'KHR_materials_emissive_strength',
  'KHR_materials_ior',
  'KHR_materials_iridescence',
  'KHR_materials_sheen',
  'KHR_materials_specular',
  'KHR_materials_transmission',
  'KHR_materials_unlit',
  'KHR_materials_volume',
  'KHR_mesh_quantization',
  'KHR_texture_transform',
  'EXT_texture_webp',
]);

const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
/** Enough for three separate corners per triangle. */
const MAX_VERTICES = 3 * WORLD_MAX_MODEL_TRIANGLES;
const MAX_LIST = 4096;
/** Elements a loader has to make up, because no bytes in the file back them. */
const MAX_UNBACKED = 2 * MAX_VERTICES;
const MAX_MORPHED_VERTICES = 1_000_000;
/** The loader reads animations although the room does not play them, and copies the keys of each channel. */
const MAX_ANIMATION_KEYS = 1_000_000;

const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

type Obj = Record<string, unknown>;

function bad(problem: string): never {
  throw new WorldError('invalid', `the GLB ${problem}`);
}
function tooMuch(problem: string): never {
  throw new WorldError('limit', `the GLB ${problem}`);
}

const isObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** `json[key]` as a list of objects; absent counts as empty. */
function list(json: Obj, key: string): Obj[] {
  const v = json[key] ?? [];
  if (!Array.isArray(v) || !v.every(isObject)) bad(`is broken: "${key}" is not a list of objects`);
  if (v.length > MAX_LIST) tooMuch(`has ${v.length} ${key}; at most ${MAX_LIST} are allowed`);
  return v;
}

function at(items: readonly Obj[], index: unknown, what: string): Obj {
  if (!isCount(index) || index >= items.length) bad(`is broken: it refers to ${what} ${String(index)}, which does not exist`);
  return items[index];
}

/** The two chunks of the container. */
function unpack(bytes: Uint8Array): { json: Obj; bin: Uint8Array } {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 20 || sniffMime(bytes) !== 'model/gltf-binary') bad('is not a GLB file (it does not begin with "glTF")');
  if (v.getUint32(4, true) !== 2) bad(`is version ${v.getUint32(4, true)}; only glTF 2.0 is supported`);
  if (v.getUint32(8, true) !== bytes.length) {
    bad(`is cut short or has extra bytes: its header says ${v.getUint32(8, true)} bytes, it has ${bytes.length}`);
  }
  let json: unknown;
  let bin: Uint8Array = new Uint8Array(0);
  for (let offset = 12, n = 0; offset < bytes.length; n++) {
    if (offset + 8 > bytes.length) bad('is broken: a chunk header is cut off');
    const length = v.getUint32(offset, true);
    const type = v.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + length > bytes.length) bad('is broken: a chunk runs past the end of the file');
    const chunk = bytes.subarray(start, start + length);
    if (n === 0) {
      if (type !== JSON_CHUNK) bad('is broken: its first chunk is not JSON');
      try {
        json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(chunk));
      } catch {
        bad('is broken: its JSON cannot be read');
      }
    } else if (n === 1 && type === BIN_CHUNK) {
      bin = chunk;
    }
    offset = start + length;
  }
  if (!isObject(json)) bad('is broken: its JSON is not an object');
  return { json, bin };
}

/** Every extension the file names, listed or merely used, and any address it holds. */
function scan(json: Obj): Set<string> {
  const names = new Set<string>();
  for (const key of ['extensionsUsed', 'extensionsRequired']) {
    if (Array.isArray(json[key])) for (const name of json[key]) names.add(String(name));
  }
  // A stack of its own: the nesting is up to the file.
  const stack: unknown[] = [json];
  while (stack.length) {
    const value = stack.pop();
    if (typeof value !== 'object' || value === null) continue;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'extras') continue; // free-form, and nothing reads it
      if (key === 'uri') bad('refers to another file or address ("uri"); export it as one self-contained .glb with everything embedded');
      if (key === 'extensions' && isObject(child)) for (const name of Object.keys(child)) names.add(name);
      if (typeof child === 'object' && child !== null) stack.push(child);
    }
  }
  return names;
}

function checkExtensions(json: Obj): void {
  const names = scan(json);
  for (const [name, what] of Object.entries(REFUSED)) {
    if (names.has(name)) bad(`uses ${what} (${name}), which is not supported here; export it without`);
  }
  const required = Array.isArray(json.extensionsRequired) ? json.extensionsRequired.map(String) : [];
  const missing = required.filter((name) => !SUPPORTED.has(name));
  if (missing.length) bad(`requires ${missing.join(', ')}, which is not supported here; export it without`);
}

function checkBuffers(json: Obj, bin: Uint8Array): Obj[] {
  const buffers = list(json, 'buffers');
  if (buffers.length > 1) bad('has more than one buffer; a GLB holds its data in one');
  // The chunk may be up to 3 bytes longer than the buffer in it.
  const size = buffers.length ? buffers[0].byteLength : 0;
  if (!isCount(size) || size > bin.length) bad('is broken: its buffer is longer than the data in the file');
  const views = list(json, 'bufferViews');
  let total = 0;
  for (const view of views) {
    const offset = view.byteOffset ?? 0;
    if (view.buffer !== 0 || !isCount(offset) || !isCount(view.byteLength) || offset + view.byteLength > size) {
      bad('is broken: a buffer view lies outside the data');
    }
    const stride = view.byteStride;
    if (stride !== undefined && (!isCount(stride) || stride < 4 || stride > 252)) bad('is broken: a buffer view has an impossible stride');
    total += view.byteLength;
  }
  // The loader copies each view.
  if (total > 2 * bin.length) bad('is broken: its buffer views overlap');
  return views;
}

function checkAccessors(json: Obj, views: readonly Obj[]): Obj[] {
  const accessors = list(json, 'accessors');
  let unbacked = 0;
  const fits = (viewIndex: unknown, byteOffset: unknown, count: number, itemBytes: number, strided: boolean): void => {
    const view = at(views, viewIndex, 'buffer view');
    const offset = byteOffset ?? 0;
    const stride = strided && isCount(view.byteStride) ? view.byteStride : itemBytes;
    if (!isCount(offset) || offset + (count - 1) * stride + itemBytes > (view.byteLength as number)) {
      bad('is broken: an accessor runs past its buffer view');
    }
  };
  for (const accessor of accessors) {
    const { count, componentType, type } = accessor;
    const itemBytes = (COMPONENT_BYTES[componentType as number] ?? 0) * (COMPONENTS[type as string] ?? 0);
    if (!itemBytes || !isCount(count) || count < 1) bad('is broken: an accessor has no valid type or count');
    if (count > MAX_VERTICES) tooMuch(`has ${count} vertices in one mesh; at most ${MAX_VERTICES} are allowed`);
    if (accessor.bufferView !== undefined) fits(accessor.bufferView, accessor.byteOffset, count, itemBytes, true);
    else unbacked += count;
    if (accessor.sparse !== undefined) {
      const { sparse } = accessor;
      if (!isObject(sparse) || !isCount(sparse.count) || sparse.count < 1 || sparse.count > count || !isObject(sparse.indices) || !isObject(sparse.values)) {
        bad('is broken: a sparse accessor is malformed');
      }
      const indexBytes = COMPONENT_BYTES[sparse.indices.componentType as number] ?? 0;
      if (!indexBytes) bad('is broken: a sparse accessor is malformed');
      fits(sparse.indices.bufferView, sparse.indices.byteOffset, sparse.count, indexBytes, false);
      fits(sparse.values.bufferView, sparse.values.byteOffset, sparse.count, itemBytes, false);
      unbacked += count;
    }
  }
  if (unbacked > MAX_UNBACKED) tooMuch('describes far more geometry than it contains');
  return accessors;
}

function checkImages(json: Obj, bin: Uint8Array, views: readonly Obj[]): number {
  const images = list(json, 'images');
  const textures = list(json, 'textures');
  const count = Math.max(images.length, textures.length);
  if (count > WORLD_MAX_MODEL_TEXTURES) {
    tooMuch(`has ${count} textures; at most ${WORLD_MAX_MODEL_TEXTURES} are allowed (combine them into an atlas)`);
  }
  let pixels = 0;
  for (const image of images) {
    const view = at(views, image.bufferView, 'buffer view');
    const start = (view.byteOffset as number | undefined) ?? 0;
    const bytes = bin.subarray(start, start + (view.byteLength as number));
    const mime = sniffMime(bytes);
    const size = mime && imageSize(bytes, mime);
    if (!size) bad('holds a texture that is not a PNG, JPEG or WebP picture');
    pixels += size.width * size.height;
  }
  if (pixels > WORLD_MAX_IMAGE_PIXELS) {
    const million = (n: number): number => Math.round(n / 1e6);
    tooMuch(`has ${million(pixels)} megapixels of textures; at most ${million(WORLD_MAX_IMAGE_PIXELS)} are allowed`);
  }
  return textures.length;
}

interface MeshStats {
  triangles: number;
  parts: number;
  box: { min: number[]; max: number[] } | null;
}

function vec(v: unknown, length: number): number[] | null {
  return Array.isArray(v) && v.length === length && v.every((n) => Number.isFinite(n)) ? (v as number[]) : null;
}

function measureMesh(mesh: Obj, accessors: readonly Obj[]): MeshStats {
  const stats: MeshStats = { triangles: 0, parts: 0, box: null };
  for (const primitive of list(mesh, 'primitives')) {
    if (!isObject(primitive.attributes) || primitive.attributes.POSITION === undefined) bad('has a mesh without vertex positions');
    const attributes = Object.values(primitive.attributes).map((index) => at(accessors, index, 'accessor'));
    const position = at(accessors, primitive.attributes.POSITION, 'accessor');
    if (position.type !== 'VEC3') bad('is broken: vertex positions are not three numbers each');
    const vertices = position.count as number;
    if (attributes.some((a) => a.count !== vertices)) bad('is broken: a mesh\'s attributes differ in length');
    const targets = list(primitive, 'targets');
    for (const target of targets) for (const index of Object.values(target)) at(accessors, index, 'accessor');
    if (targets.length * vertices > MAX_MORPHED_VERTICES) tooMuch('has too many morph targets; export it without shape keys');
    const drawn = primitive.indices === undefined ? vertices : (at(accessors, primitive.indices, 'accessor').count as number);
    const mode = primitive.mode ?? 4;
    if (!isCount(mode) || mode > 6) bad('is broken: a mesh has an unknown drawing mode');
    stats.parts++;
    // Points and lines cost about as much as a triangle each.
    stats.triangles += mode === 4 ? Math.floor(drawn / 3) : mode > 4 ? Math.max(0, drawn - 2) : drawn;
    const min = vec(position.min, 3);
    const max = vec(position.max, 3);
    if (!min || !max) continue;
    stats.box ??= { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
    for (let i = 0; i < 3; i++) {
      stats.box.min[i] = Math.min(stats.box.min[i], min[i]);
      stats.box.max[i] = Math.max(stats.box.max[i], max[i]);
    }
  }
  return stats;
}

/** Column-major, like glTF. */
type Mat4 = number[];
const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  }
  return out;
}

function localMatrix(node: Obj): Mat4 {
  const matrix = vec(node.matrix, 16);
  if (matrix) return matrix;
  const [x, y, z, w] = vec(node.rotation, 4) ?? [0, 0, 0, 1];
  const [sx, sy, sz] = vec(node.scale, 3) ?? [1, 1, 1];
  const [tx, ty, tz] = vec(node.translation, 3) ?? [0, 0, 0];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

/** Walks what the default scene draws, so that a mesh used ten times counts ten times. */
function measureScene(json: Obj, accessors: readonly Obj[]): Omit<GlbInfo, 'textures'> {
  const nodes = list(json, 'nodes');
  const scenes = list(json, 'scenes');
  const meshes = list(json, 'meshes').map((mesh) => measureMesh(mesh, accessors));
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let triangles = 0;
  let parts = 0;
  const seen = new Set<unknown>();
  const stack: Array<[index: unknown, parent: Mat4]> = [];
  const push = (children: unknown, parent: Mat4): void => {
    if (children === undefined) return;
    if (!Array.isArray(children)) bad('is broken: a list of nodes is not a list');
    for (const index of children) stack.push([index, parent]);
  };
  if (scenes.length === 0) bad('has no scene, so there is nothing to show');
  const shown = at(scenes, json.scene ?? 0, 'scene');
  push(shown.nodes, IDENTITY);
  while (stack.length) {
    const [index, parent] = stack.pop()!;
    const node = at(nodes, index, 'node');
    if (seen.has(index)) bad('is broken: a node has two parents, or is inside itself');
    seen.add(index);
    const matrix = multiply(parent, localMatrix(node));
    push(node.children, matrix);
    if (node.mesh === undefined) continue;
    if (!isCount(node.mesh) || node.mesh >= meshes.length) bad(`is broken: it refers to mesh ${JSON.stringify(node.mesh)}, which does not exist`);
    const mesh = meshes[node.mesh];
    triangles += mesh.triangles;
    parts += mesh.parts;
    if (!mesh.box) continue;
    for (let corner = 0; corner < 8; corner++) {
      const p = [0, 1, 2].map((i) => (corner & (1 << i) ? mesh.box!.max[i] : mesh.box!.min[i]));
      for (let i = 0; i < 3; i++) {
        const v = matrix[i] * p[0] + matrix[4 + i] * p[1] + matrix[8 + i] * p[2] + matrix[12 + i];
        min[i] = Math.min(min[i], v);
        max[i] = Math.max(max[i], v);
      }
    }
  }
  // The loader builds the other scenes too. Exporters rarely write any.
  if (scenes.length > 1 && scenes.some((scene) => scene !== shown && Array.isArray(scene.nodes) && scene.nodes.length > 0)) {
    bad(`has ${scenes.length} scenes; export the one to show`);
  }
  if (parts === 0) bad('has no mesh in its scene, so there is nothing to show');
  if (triangles > WORLD_MAX_MODEL_TRIANGLES) {
    tooMuch(`has ${triangles} triangles; at most ${WORLD_MAX_MODEL_TRIANGLES} are allowed (simplify or decimate it)`);
  }
  if (parts > WORLD_MAX_MODEL_PARTS) {
    tooMuch(`is made of ${parts} separate meshes; at most ${WORLD_MAX_MODEL_PARTS} are allowed (join them)`);
  }
  const tidy = (v: number): number => Number(v.toPrecision(5));
  const bounds = [...min, ...max].every(Number.isFinite)
    ? { min: min.map(tidy) as typeof min, max: max.map(tidy) as typeof max }
    : null;
  return { triangles, bounds };
}

function checkAnimations(json: Obj, accessors: readonly Obj[]): void {
  let keys = 0;
  for (const animation of list(json, 'animations')) {
    const samplers = list(animation, 'samplers');
    for (const channel of list(animation, 'channels')) {
      const sampler = at(samplers, channel.sampler, 'animation sampler');
      keys += at(accessors, sampler.output, 'accessor').count as number;
    }
  }
  if (keys > MAX_ANIMATION_KEYS) tooMuch('has too much animation, which is not played here anyway; export it without');
}

/** Throws a `WorldError` that tells an agent what to change. */
export function inspectGlb(bytes: Uint8Array): GlbInfo {
  const { json, bin } = unpack(bytes);
  if (!isObject(json.asset) || !String(json.asset.version).startsWith('2.')) bad('is not glTF 2.0');
  checkExtensions(json);
  const views = checkBuffers(json, bin);
  const accessors = checkAccessors(json, views);
  const textures = checkImages(json, bin, views);
  checkAnimations(json, accessors);
  return { ...measureScene(json, accessors), textures };
}
