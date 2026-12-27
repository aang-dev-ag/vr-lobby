import { describe, expect, it } from 'vitest';
import {
  WORLD_MAX_ASSET_BYTES,
  WORLD_MAX_MODEL_TRIANGLES,
  WorldError,
} from '../types.ts';
import { glb, mp3, ogg, png, triangleGlb, wav } from './assets.testhelper.ts';
import { inspectAsset } from './inspect.ts';
import { hasAlpha, imageSize, sniffMime } from './sniff.ts';

function refusal(bytes: Uint8Array): string {
  try {
    inspectAsset(bytes);
  } catch (err) {
    expect(err).toBeInstanceOf(WorldError);
    return (err as WorldError).message;
  }
  throw new Error('was accepted');
}

const text = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('inspectAsset', () => {
  it('goes by the contents', () => {
    expect(inspectAsset(png(64, 32))).toEqual({ mime: 'image/png', kind: 'image', details: { image: { width: 64, height: 32 } } });
    expect(inspectAsset(wav(1.5))).toEqual({ mime: 'audio/wav', kind: 'sound', details: { sound: { seconds: 1.5 } } });
    expect(inspectAsset(mp3(100)).details.sound!.seconds).toBeCloseTo(2.61, 2);
    expect(inspectAsset(mp3(100, true)).details.sound!.seconds).toBeCloseTo(2.61, 2);
    expect(inspectAsset(ogg(12))).toMatchObject({ mime: 'audio/ogg', details: { sound: { seconds: 12 } } });
    expect(inspectAsset(triangleGlb())).toEqual({
      mime: 'model/gltf-binary',
      kind: 'model',
      details: { model: { triangles: 1, textures: 0, bounds: { min: [0, 0, 0], max: [1, 1, 0] } } },
    });
  });

  it('says what else a file is', () => {
    expect(refusal(new Uint8Array(0))).toContain('empty');
    expect(refusal(text('{"asset":{"version":"2.0"}}'))).toContain('.gltf');
    expect(refusal(text('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toContain('SVG');
    expect(refusal(text('GIF89a..........'))).toContain('GIF');
    expect(refusal(new Uint8Array(100))).toContain('.glb');
    expect(refusal(new Uint8Array(WORLD_MAX_ASSET_BYTES + 1))).toContain('4 MiB');
  });

  it('refuses what is small as a file and huge once decoded', () => {
    expect(refusal(png(60_000, 60_000))).toContain('60000 x 60000');
    expect(refusal(ogg(3600))).toContain('3600 s');
    expect(refusal(wav(400))).toContain('400 s');
    expect(refusal(png(0, 10))).toContain('broken');
  });

  it('survives any file cut short', () => {
    for (const whole of [png(8, 8), wav(0.01), mp3(2, true), ogg(1), triangleGlb()]) {
      for (let n = 0; n < Math.min(whole.length, 700); n++) {
        try {
          inspectAsset(whole.slice(0, n));
        } catch (err) {
          expect(err).toBeInstanceOf(WorldError);
        }
      }
    }
  });
});

describe('pictures', () => {
  it('give their size in JPEG and WebP too', () => {
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc4, 0, 3, 9, 0xff, 0xc2, 0, 17, 8, 1, 2, 3, 4, 3]);
    expect(sniffMime(jpeg)).toBe('image/jpeg');
    expect(imageSize(jpeg, 'image/jpeg')).toEqual({ width: 0x304, height: 0x102 });
    const webp = new Uint8Array(30);
    webp.set(text('RIFF....WEBPVP8X'));
    webp.set([0x10, 0, 0, 0, 0xff, 0x01, 0, 0x7f, 0, 0], 20);
    expect(imageSize(webp, 'image/webp')).toEqual({ width: 512, height: 128 });
    expect(hasAlpha(webp, 'image/webp')).toBe(true);
  });
});

describe('a GLB', () => {
  const refused = (change: (json: any) => void, extra?: Uint8Array): string => refusal(triangleGlb(change, extra));

  it('must be whole', () => {
    const whole = triangleGlb();
    expect(refusal(whole.slice(0, -4))).toContain('cut short');
    const old = whole.slice();
    old[4] = 1;
    expect(refusal(old)).toContain('version 1');
    expect(refusal(glb('{nope'))).toContain('JSON');
    expect(refusal(glb([]))).toContain('not an object');
  });

  it('must hold everything itself', () => {
    expect(refused((j) => (j.buffers[0].uri = 'data.bin'))).toContain('embedded');
    expect(refused((j) => (j.images = [{ uri: 'https://example.com/a.png' }]))).toContain('embedded');
    expect(refused((j) => (j.images = [{ uri: 'blob:https://example.com/1' }]))).toContain('embedded');
    // Wherever an extension may hide one.
    expect(refused((j) => (j.nodes[0].extensions = { SOME_thing: { deep: [{ uri: '//x' }] } }))).toContain('embedded');
    expect(() => inspectAsset(triangleGlb((j) => (j.extras = { uri: 'where it came from' })))).not.toThrow();
  });

  it.each([
    ['KHR_draco_mesh_compression', 'Draco'],
    ['EXT_meshopt_compression', 'meshopt'],
    ['KHR_texture_basisu', 'KTX2'],
    ['EXT_mesh_gpu_instancing', 'instancing'],
  ])('must not use %s, required or not, listed or not', (name, word) => {
    expect(refused((j) => (j.extensionsRequired = j.extensionsUsed = [name]))).toContain(word);
    expect(refused((j) => (j.extensionsUsed = [name]))).toContain(word);
    expect(refused((j) => (j.nodes[0].extensions = { [name]: {} }))).toContain(word);
  });

  it('may require what is supported and use what can be ignored', () => {
    const ok = triangleGlb((j) => {
      j.extensionsRequired = ['KHR_materials_unlit'];
      j.extensionsUsed = ['KHR_materials_unlit', 'VENDOR_nicety'];
    });
    expect(() => inspectAsset(ok)).not.toThrow();
    expect(refused((j) => (j.extensionsRequired = ['VENDOR_must_have']))).toContain('VENDOR_must_have');
  });

  it('must not refer to what is not there', () => {
    expect(refused((j) => (j.nodes[0].mesh = 5))).toContain('mesh 5');
    expect(refused((j) => (j.scenes[0].nodes = [9]))).toContain('node 9');
    expect(refused((j) => (j.accessors[0].bufferView = 3))).toContain('buffer view 3');
    expect(refused((j) => (j.meshes[0].primitives[0].indices = -1))).toContain('accessor');
    expect(refused((j) => (j.bufferViews[0].byteLength = 1000))).toContain('outside the data');
    expect(refused((j) => (j.bufferViews[0].byteOffset = -4))).toContain('outside the data');
    expect(refused((j) => (j.buffers[0].byteLength = 1e9))).toContain('longer than the data');
    expect(refused((j) => (j.accessors[0].count = 4))).toContain('runs past');
    expect(refused((j) => (j.accessors[0].byteOffset = 1e12))).toContain('runs past');
  });

  it('must not make the loader produce data the file does not have', () => {
    expect(refused((j) => j.accessors.push({ componentType: 5126, type: 'MAT4', count: 4e9 }))).toContain('at most');
    expect(
      refused((j) => {
        for (let i = 0; i < 10; i++) j.accessors.push({ componentType: 5126, type: 'MAT4', count: 500_000 });
      }),
    ).toContain('more geometry');
    expect(
      refused((j) => {
        for (let i = 0; i < 100; i++) j.bufferViews.push({ buffer: 0, byteLength: 36 });
      }),
    ).toContain('overlap');
  });

  it('must not loop', () => {
    expect(refused((j) => (j.nodes[0].children = [0]))).toContain('inside itself');
    expect(refused((j) => (j.scenes[0].nodes = [0, 0]))).toContain('two parents');
  });

  it('counts a mesh every time it is drawn', () => {
    const n = 600;
    const change = (vertices: number) => (j: any) => {
      j.nodes = Array.from({ length: n }, () => ({ mesh: 0 }));
      j.scenes[0].nodes = j.nodes.map((_: unknown, i: number) => i);
      j.accessors[0] = { componentType: 5126, type: 'VEC3', count: vertices };
    };
    expect(refused(change(3 * 400))).toContain(`${n * 400} triangles; at most ${WORLD_MAX_MODEL_TRIANGLES}`);
    expect(refused(change(3))).toContain('600 separate meshes');
  });

  it('is limited in textures, and they have to be pictures', () => {
    const picture = png(4, 4, 3);
    const withImages = (count: number, bytes = picture) =>
      triangleGlb((j) => {
        j.bufferViews.push({ buffer: 0, byteOffset: 36, byteLength: bytes.length });
        j.images = Array.from({ length: count }, () => ({ bufferView: 1, mimeType: 'image/png' }));
        j.textures = j.images.map((_: unknown, source: number) => ({ source }));
      }, bytes);
    expect(inspectAsset(withImages(16)).details.model!.textures).toBe(16);
    expect(refusal(withImages(17))).toContain('17 textures');
    expect(refusal(withImages(1, text('<svg onload="alert(1)"/>')))).toContain('not a PNG');
    expect(refusal(withImages(16, png(4096, 4096, 3)))).toContain('megapixels');
  });

  it('gives its size as the scene shows it', () => {
    const info = inspectAsset(
      triangleGlb((j) => {
        // Scaled by 2, turned a quarter about +Y (x to -z), then moved up by its parent.
        j.nodes = [{ translation: [0, 5, 0], children: [1] }, { mesh: 0, scale: [2, 2, 2], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] }];
      }),
    ).details.model!;
    const { min, max } = info.bounds!;
    [0, 5, -2].forEach((v, i) => expect(min[i]).toBeCloseTo(v, 3));
    [0, 7, 0].forEach((v, i) => expect(max[i]).toBeCloseTo(v, 3));
  });

  it('needs something to show, in one scene', () => {
    expect(refused((j) => (j.scenes[0].nodes = []))).toContain('nothing to show');
    expect(refused((j) => delete j.scenes)).toContain('nothing to show');
    expect(refused((j) => j.scenes.push({ nodes: [0] }))).toContain('2 scenes');
  });
});
