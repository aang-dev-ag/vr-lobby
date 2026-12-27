/** Small files built byte by byte, whole enough for the checks and as broken as a test wants. */

type Obj = Record<string, unknown>;

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));

export function glb(json: unknown, bin: Uint8Array = new Uint8Array(0)): Uint8Array {
  const text = typeof json === 'string' ? json : JSON.stringify(json);
  const jsonBytes = new TextEncoder().encode(text.padEnd(Math.ceil(text.length / 4) * 4));
  const out = concat(new Uint8Array(20), jsonBytes, new Uint8Array(8), bin);
  const v = new DataView(out.buffer);
  out.set(ascii('glTF'), 0);
  v.setUint32(4, 2, true);
  v.setUint32(8, out.length, true);
  v.setUint32(12, jsonBytes.length, true);
  v.setUint32(16, 0x4e4f534a, true);
  v.setUint32(20 + jsonBytes.length, bin.length, true);
  v.setUint32(24 + jsonBytes.length, 0x004e4942, true);
  return out;
}

/** One triangle in the corner of a unit cube, drawn once. `change` edits the JSON before it is packed. */
export function triangleGlb(change: (json: any) => void = () => {}, extraBin: Uint8Array = new Uint8Array(0)): Uint8Array {
  const points = new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
  const bin = concat(points, extraBin);
  const json: Obj = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
    buffers: [{ byteLength: bin.length }],
  };
  change(json);
  return glb(json, bin);
}

/** Only the header, which is all that is looked at. `filler` makes different or longer files. */
export function png(width: number, height: number, filler = 0): Uint8Array {
  const out = new Uint8Array(33 + filler);
  out.set(ascii('\x89PNG\r\n\x1a\n'), 0);
  out.set(ascii('IHDR'), 12);
  const v = new DataView(out.buffer);
  v.setUint32(8, 13);
  v.setUint32(16, width);
  v.setUint32(20, height);
  for (let i = 33; i < out.length; i++) out[i] = (i * 31 + filler) & 255;
  return out;
}

export function wav(seconds: number, rate = 8000): Uint8Array {
  const size = Math.round(seconds * rate);
  const out = new Uint8Array(44 + size);
  const v = new DataView(out.buffer);
  out.set(ascii('RIFF'), 0);
  v.setUint32(4, 36 + size, true);
  out.set(ascii('WAVEfmt '), 8);
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate, true);
  v.setUint16(32, 1, true);
  v.setUint16(34, 8, true);
  out.set(ascii('data'), 36);
  v.setUint32(40, size, true);
  return out;
}

/** `frames` silent MPEG-1 layer III frames of 128 kbit/s at 44.1 kHz, 26.1 ms each. */
export function mp3(frames: number, tag = false): Uint8Array {
  const frame = new Uint8Array(417);
  frame.set([0xff, 0xfb, 0x90, 0x00]);
  const id3 = new Uint8Array(tag ? 30 : 0);
  if (tag) id3.set([...ascii('ID3'), 4, 0, 0, 0, 0, 0, 20]);
  return concat(id3, ...Array.from({ length: frames }, () => frame));
}

/** An Opus stream of two pages that says it is `seconds` long. */
export function ogg(seconds: number): Uint8Array {
  const page = (granule: number, body: Uint8Array): Uint8Array => {
    const out = concat(new Uint8Array(28), body);
    out.set(ascii('OggS'), 0);
    new DataView(out.buffer).setUint32(6, granule, true);
    out[26] = 1;
    out[27] = body.length;
    return out;
  };
  return concat(page(0, concat(ascii('OpusHead'), new Uint8Array(11))), page(seconds * 48_000, new Uint8Array(40)));
}
