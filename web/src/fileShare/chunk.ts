/** The binary messages on `files`: a part of a file. Layout: protocol/files.md. */

/** High nibble 0xF: a part of a shared file; low nibble: version 1. */
const MAGIC_VER = 0xf1;
const HEADER_BYTES = 16;
/** Small, so that a pose never waits long behind one. */
export const CHUNK_BYTES = 16 * 1024;

export interface Chunk {
  /** The request it answers. */
  n: number;
  offset: number;
  /** A view into the message, not a copy. */
  payload: Uint8Array;
}

export function encodeChunk(n: number, offset: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(HEADER_BYTES + payload.length);
  const view = new DataView(out.buffer);
  out[0] = MAGIC_VER;
  view.setUint32(4, n, true);
  view.setFloat64(8, offset, true);
  out.set(payload, HEADER_BYTES);
  return out;
}

export function decodeChunk(bytes: Uint8Array): Chunk | null {
  const length = bytes.length - HEADER_BYTES;
  if (length < 1 || length > CHUNK_BYTES || bytes[0] !== MAGIC_VER) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = view.getFloat64(8, true);
  if (!Number.isSafeInteger(offset) || offset < 0) return null;
  return { n: view.getUint32(4, true), offset, payload: bytes.subarray(HEADER_BYTES) };
}
