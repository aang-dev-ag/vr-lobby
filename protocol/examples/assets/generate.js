#!/usr/bin/env node
// Makes the files 06-assets.json uses: a small house (GLB), a wooden board (PNG) and a chime (WAV).
// They are committed, as 06-assets.json names them by hash: node examples/assets/generate.js
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

/** @param {Buffer} bytes */
function crc32(bytes) {
  let crc = ~0;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

/**
 * An RGB picture. @param {number} size @param {(x: number, y: number) => number[]} colorAt
 */
function png(size, colorAt) {
  const rows = Buffer.alloc(size * (1 + size * 3));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) rows.set(colorAt(x, y), y * (1 + size * 3) + 1 + x * 3);
  }
  /** @param {string} type @param {Buffer} data */
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits, RGB
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Dark joints between staggered bricks. */
const bricks = png(64, (x, y) => {
  const row = y >> 4;
  const joint = y % 16 < 2 || (x + (row % 2) * 16) % 32 < 2;
  return joint ? [205, 196, 180] : [168 + ((row * 37) % 24), 84, 62];
});

/** Planks with an arrow pointing up, to show which way round a texture is. */
const planks = png(64, (x, y) => {
  const arrow = (y >= 12 && y < 32 && Math.abs(x - 31.5) <= (y - 11) * 0.8) || (y >= 32 && y < 52 && Math.abs(x - 31.5) < 6);
  if (arrow) return [250, 240, 200];
  return x % 16 === 0 ? [92, 60, 34] : [150 + ((x >> 4) * 13) % 30, 104, 62];
});

/** Walls of 1 x 1 x 1 m with a roof of 0.6 m, standing on its origin. */
function house() {
  /** @type {number[][]} */
  const corners = []; // position, normal, uv
  /** @param {number[][]} points Counter-clockwise from the outside. @param {number[][]} uvs */
  const face = (points, uvs) => {
    const [a, b, c] = points;
    const [u, v] = [b.map((n, i) => n - a[i]), c.map((n, i) => n - a[i])];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const length = Math.hypot(...n);
    for (let i = 2; i < points.length; i++) {
      for (const k of [0, i - 1, i]) corners.push([...points[k], ...n.map((w) => w / length), ...uvs[k]]);
    }
  };
  const square = [[0, 1], [1, 1], [1, 0], [0, 0]]; // glTF counts v downwards
  /** Four sides, turned about +Y. @param {number[][]} points @param {number[][]} uvs */
  const around = (points, uvs) => {
    for (let side = 0; side < 4; side++) {
      const [s, c] = [[0, 1], [1, 0], [0, -1], [-1, 0]][side];
      face(points.map(([x, y, z]) => [c * x + s * z, y, c * z - s * x]), uvs);
    }
  };
  around([[-0.5, 0, 0.5], [0.5, 0, 0.5], [0.5, 1, 0.5], [-0.5, 1, 0.5]], square);
  const walls = corners.length;
  around([[-0.6, 1, 0.6], [0.6, 1, 0.6], [0, 1.6, 0]], [[0, 1], [1, 1], [0.5, 0]]);
  face([[-0.6, 1, -0.6], [0.6, 1, -0.6], [0.6, 1, 0.6], [-0.6, 1, 0.6]], square);

  const vertices = Buffer.alloc(corners.length * 32);
  corners.flat().forEach((v, i) => vertices.writeFloatLE(v, i * 4));
  const picture = Buffer.concat([bricks, Buffer.alloc(-bricks.length & 3)]);
  const bin = Buffer.concat([vertices, picture]);

  /** @param {number} first @param {number} count */
  const accessors = (first, count) => {
    const points = corners.slice(first, first + count);
    /** @param {(...values: number[]) => number} pick */
    const extent = (pick) => [0, 1, 2].map((i) => pick(...points.map((p) => p[i])));
    const common = { bufferView: 0, componentType: 5126, count };
    return [
      { ...common, byteOffset: first * 32, type: 'VEC3', min: extent(Math.min), max: extent(Math.max) },
      { ...common, byteOffset: first * 32 + 12, type: 'VEC3' },
      { ...common, byteOffset: first * 32 + 24, type: 'VEC2' },
    ];
  };
  const json = {
    asset: { version: '2.0', generator: 'vr-lobby examples' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'house', mesh: 0 }],
    meshes: [
      {
        primitives: [
          { attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, material: 0 },
          { attributes: { POSITION: 3, NORMAL: 4, TEXCOORD_0: 5 }, material: 1 },
        ],
      },
    ],
    materials: [
      { name: 'bricks', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.9 } },
      { name: 'roof', pbrMetallicRoughness: { baseColorFactor: [0.13, 0.22, 0.38, 1], metallicFactor: 0, roughnessFactor: 0.7 } },
    ],
    textures: [{ source: 0, sampler: 0 }],
    samplers: [{ magFilter: 9729, minFilter: 9987 }],
    images: [{ bufferView: 1, mimeType: 'image/png' }],
    accessors: [...accessors(0, walls), ...accessors(walls, corners.length - walls)],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: vertices.length, byteStride: 32, target: 34962 },
      { buffer: 0, byteOffset: vertices.length, byteLength: bricks.length },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  let text = JSON.stringify(json);
  text += ' '.repeat(-text.length & 3);
  const header = Buffer.alloc(20);
  header.write('glTF', 0, 'latin1');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + text.length + bin.length, 8);
  header.writeUInt32LE(text.length, 12);
  header.write('JSON', 16, 'latin1');
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.write('BIN\0', 4, 'latin1');
  return Buffer.concat([header, Buffer.from(text), binHeader, bin]);
}

/** Two bell tones, 16-bit mono. */
function chime() {
  const rate = 16_000;
  const samples = Math.round(rate * 0.9);
  const out = Buffer.alloc(44 + samples * 2);
  out.write('RIFF', 0, 'latin1');
  out.writeUInt32LE(36 + samples * 2, 4);
  out.write('WAVEfmt ', 8, 'latin1');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(1, 22); // one channel
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'latin1');
  out.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    let v = 0;
    for (const [start, hz] of [[0, 1046.5], [0.18, 1568]]) {
      const t = i / rate - start;
      if (t >= 0) v += 0.35 * Math.min(1, t * 200) * Math.exp(-5 * t) * Math.sin(2 * Math.PI * hz * t);
    }
    const end = Math.min(1, (samples - i) / 400); // to silence, so that it does not click
    out.writeInt16LE(Math.round(v * end * 32_000), 44 + i * 2);
  }
  return out;
}

for (const [name, bytes] of /** @type {Array<[string, Buffer]>} */ ([['house.glb', house()], ['planks.png', planks], ['chime.wav', chime()]])) {
  writeFileSync(new URL(name, import.meta.url), bytes);
  console.log(`${createHash('sha256').update(bytes).digest('hex')}  ${name}  ${bytes.length} bytes`);
}
