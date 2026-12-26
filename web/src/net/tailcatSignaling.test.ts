import { describe, expect, it } from 'vitest';
import { decodeWasmBytes } from './tailcatSignaling.ts';

const RAW_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Response(bytes as Uint8Array<ArrayBuffer>).body!.pipeThrough(
    new CompressionStream('gzip'),
  );
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe('decodeWasmBytes', () => {
  it('passes through raw \\0asm bytes already decompressed by Vite dev server', async () => {
    const out = await decodeWasmBytes(RAW_WASM);
    expect(Array.from(out)).toEqual(Array.from(RAW_WASM));
  });

  it('decompresses gzip-encoded \\0asm bytes served by static hosts', async () => {
    const gz = await gzipBytes(RAW_WASM);
    expect(gz[0]).toBe(0x1f);
    expect(gz[1]).toBe(0x8b);
    const out = await decodeWasmBytes(gz);
    expect(Array.from(out)).toEqual(Array.from(RAW_WASM));
  });

  it('rejects non-WASM, non-gzip payloads', async () => {
    await expect(decodeWasmBytes(new Uint8Array([0x3c, 0x21, 0x64, 0x6f]))).rejects.toThrow(
      /magic bytes/i,
    );
  });
});
