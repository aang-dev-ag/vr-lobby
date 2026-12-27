import { describe, expect, it } from 'vitest';
import vectors from '../../../../protocol/test-vectors.json';
import { WORLD_ASSET_CHUNK_BYTES, WORLD_MAX_ASSET_BYTES } from '../types.ts';
import { ASSET_CHUNK_HEADER_BYTES, decodeAssetChunk, encodeAssetChunk, hashAsset, toHex } from './chunkCodec.ts';

const fromHex = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));

describe('asset chunks', () => {
  it('match the shared test vectors byte for byte', async () => {
    expect(vectors.world_asset_chunks).toHaveLength(2);
    for (const vec of vectors.world_asset_chunks) {
      const asset =
        vec.asset.text !== undefined
          ? new TextEncoder().encode(vec.asset.text)
          : Uint8Array.from({ length: vec.asset.length! }, (_, i) => (7 * i + Math.floor(i / 256)) % 256);
      expect(await hashAsset(asset), vec.name).toBe(vec.hash);
      expect(toHex(encodeAssetChunk(vec.hash, asset, vec.offset)), vec.name).toBe(vec.hex);
      const { payload, ...rest } = decodeAssetChunk(fromHex(vec.hex))!;
      expect(rest).toEqual({ hash: vec.hash, offset: vec.offset, size: vec.size });
      expect(payload).toEqual(asset.slice(vec.offset, vec.offset + vec.payload_bytes));
    }
  });

  it('refuse what cannot be one', () => {
    const good = encodeAssetChunk('ab'.repeat(32), new Uint8Array(100), 0);
    const changed = (change: (v: DataView) => void): Uint8Array => {
      const copy = good.slice();
      change(new DataView(copy.buffer));
      return copy;
    };
    expect(decodeAssetChunk(good)).not.toBeNull();
    expect(decodeAssetChunk(new Uint8Array(0))).toBeNull();
    expect(decodeAssetChunk(good.slice(0, ASSET_CHUNK_HEADER_BYTES))).toBeNull();
    expect(decodeAssetChunk(changed((v) => v.setUint8(0, 0xc2)))).toBeNull();
    expect(decodeAssetChunk(changed((v) => v.setUint32(36, 1, true)))).toBeNull(); // runs past the end
    expect(decodeAssetChunk(changed((v) => v.setUint32(36, 0xffffffff, true)))).toBeNull();
    expect(decodeAssetChunk(changed((v) => v.setUint32(40, WORLD_MAX_ASSET_BYTES + 1, true)))).toBeNull();
    const long = new Uint8Array(ASSET_CHUNK_HEADER_BYTES + WORLD_ASSET_CHUNK_BYTES + 1);
    long.set(changed((v) => v.setUint32(40, WORLD_MAX_ASSET_BYTES, true)).subarray(0, ASSET_CHUNK_HEADER_BYTES));
    expect(decodeAssetChunk(long)).toBeNull();
    expect(decodeAssetChunk(long.subarray(0, -1))).not.toBeNull();
  });
});
