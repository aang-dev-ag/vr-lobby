import { describe, expect, it } from 'vitest';
import { MAX_PICTURES, PictureHistory, memoryPictures } from './pictureHistory.ts';

const picture = { mime: 'image/jpeg', data_b64: 'aGVsbG8=' };
const none = async () => undefined;

describe('PictureHistory', () => {
  it('keeps the newest first across reloads, and no more than the most', async () => {
    const storage = Promise.resolve(memoryPictures());
    const first = new PictureHistory(storage, none);
    for (let i = 0; i < MAX_PICTURES + 2; i++) first.add(picture, i);
    const again = new PictureHistory(storage, none);
    await again.loaded;
    expect(again.entries).toHaveLength(MAX_PICTURES);
    expect(again.entries[0]!.at).toBe(MAX_PICTURES + 1);
  });

  it('forgets one, or all', async () => {
    const storage = Promise.resolve(memoryPictures());
    const history = new PictureHistory(storage, none);
    const id = history.add(picture, 1);
    history.add(picture, 2);
    history.remove(id);
    expect(history.entries.map((e) => e.at)).toEqual([2]);
    history.clear();
    const again = new PictureHistory(storage, none);
    await again.loaded;
    expect(again.entries).toEqual([]);
  });
});
