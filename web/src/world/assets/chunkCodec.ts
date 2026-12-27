/** The binary messages on `world-assets`. Layout: protocol/world.md §7. */
import { WORLD_ASSET_CHUNK_BYTES, WORLD_MAX_ASSET_BYTES } from '../types.ts';

/** High nibble 0xC: an asset chunk; low nibble: version 1. */
export const ASSET_CHUNK_MAGIC_VER = 0xc1;
export const ASSET_CHUNK_HEADER_BYTES = 44;

export interface AssetChunk {
  hash: string;
  /** Where `payload` goes in the asset. */
  offset: number;
  /** Of the whole asset. */
  size: number;
  /** A view into the message, not a copy. */
  payload: Uint8Array;
}

/** One message holding the part of `asset` that starts at `offset`. */
export function encodeAssetChunk(hash: string, asset: Uint8Array, offset: number): Uint8Array {
  const length = Math.min(WORLD_ASSET_CHUNK_BYTES, asset.length - offset);
  const out = new Uint8Array(ASSET_CHUNK_HEADER_BYTES + length);
  const v = new DataView(out.buffer);
  out[0] = ASSET_CHUNK_MAGIC_VER;
  for (let i = 0; i < 32; i++) out[4 + i] = parseInt(hash.slice(i * 2, i * 2 + 2), 16);
  v.setUint32(36, offset, true);
  v.setUint32(40, asset.length, true);
  out.set(asset.subarray(offset, offset + length), ASSET_CHUNK_HEADER_BYTES);
  return out;
}

/** Null for anything that is not a well-formed chunk within the limits. */
export function decodeAssetChunk(bytes: Uint8Array): AssetChunk | null {
  const length = bytes.length - ASSET_CHUNK_HEADER_BYTES;
  if (length < 1 || length > WORLD_ASSET_CHUNK_BYTES || bytes[0] !== ASSET_CHUNK_MAGIC_VER) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = v.getUint32(36, true);
  const size = v.getUint32(40, true);
  if (size > WORLD_MAX_ASSET_BYTES || offset + length > size) return null;
  return { hash: toHex(bytes.subarray(4, 36)), offset, size, payload: bytes.subarray(ASSET_CHUNK_HEADER_BYTES) };
}

export function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/** An asset's name. Needs a secure context (https or localhost), as does the microphone. */
export async function hashAsset(bytes: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error('assets need the page to be opened over https or from localhost');
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)));
}
