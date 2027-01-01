import { afterEach, describe, expect, it } from 'vitest';
import { createAssetCache, memoryStorage } from '../world/assets/assetCache.ts';
import { createAssetOps } from '../world/assets/assetOps.ts';
import { png } from '../world/assets/assets.testhelper.ts';
import { createWorldAssets } from '../world/assets/worldAssets.ts';
import { readScene } from '../world/prototypes/sceneLibrary.ts';
import { createWorldStore } from '../world/worldStore.ts';
import { offerFriendPhotos, takePhotos, type Photo } from './channel.ts';

function setup() {
  const store = createWorldStore({ localPeerId: 0, engines: () => ['none'], send: () => {} });
  const assets = createWorldAssets({
    store,
    cache: createAssetCache({ storage: async () => memoryStorage() }),
    send: () => {},
    sendChunk: () => false,
    bufferedAmount: () => 0,
    canAsk: () => false,
  });
  return { store, ops: createAssetOps(store, assets) };
}

const data_b64 = btoa(String.fromCharCode(...png(8, 4)));
const photo = { mime: 'image/png', data_b64, from: 'Scout' };

describe('a framed photo', () => {
  it('hangs with the shape of its picture, and a second one beside the first', async () => {
    const { store, ops } = setup();
    const first = await ops.photo_frame({ mime: 'image/png', data_b64, caption: 'The tower' });
    const [backing, picture] = (first as { ids: string[] }).ids.map((id) => store.get(id)!);
    expect(picture!.shape!.size).toEqual([0.4, 0.2, 0.006]);
    expect(picture!.material!.texture).toMatch(/^[0-9a-f]{64}$/);
    expect(backing!.label!.text).toBe('The tower');
    // The same picture again moves its frame.
    await ops.photo_frame({ mime: 'image/png', data_b64, at: [0, 1, 0] });
    expect(store.size).toBe(2);
    const other = await ops.photo_frame({ mime: 'image/png', data_b64: btoa(String.fromCharCode(...png(8, 8))) });
    expect((other as { at: number[] }).at).toEqual([1.3, 0.9, 0.6]);
    expect(store.size).toBe(4);
  });

  it('can be written into a scene by an agent', () => {
    const { things } = readScene(`root = Scene([p])\np = Photo([0, 1, 0], "${'a'.repeat(64)}", 1.5)`);
    expect(things[0]!.specs).toHaveLength(2);
  });
});

describe('delivering a photo', () => {
  afterEach(() => offerFriendPhotos(null));

  it('gives it to the player, the friend and a persona of theirs, and says who got none', async () => {
    const mine: Photo[] = [];
    const theirs: Array<[Photo, string | undefined]> = [];
    takePhotos((p) => mine.push(p));
    offerFriendPhotos({
      personas: () => [{ id: 'abcd1234', name: 'Billy' }],
      unavailable: () => null,
      send: async (p, persona) => void theirs.push([p, persona]),
    });
    const { ops } = setup();
    const result = await ops.photo_deliver({ ...photo, to: ['my_player', 'friend', 'billy', 'Nobody'] });
    expect(result).toMatchObject({ delivered: ['my_player', 'friend', 'billy'], failed: [{ to: 'Nobody', why: expect.stringContaining('Billy') }] });
    expect(mine).toEqual([photo]);
    expect(theirs).toEqual([[photo, undefined], [photo, 'abcd1234']]);
  });

  it('says why where the friend cannot take it', async () => {
    const { ops } = setup();
    expect(await ops.photo_deliver({ ...photo, to: ['friend'] })).toEqual({ delivered: [], failed: [{ to: 'friend', why: 'the other player is not here' }] });
  });
});
