import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { givePlayer } from '../photos/channel.ts';
import { PictureHistory, memoryPictures } from './pictureHistory.ts';
import { COUNTDOWN_S, HOLD_MS, MAX_ATTACHED, RequestPicture } from './requestPicture.ts';

const picture = { mime: 'image/jpeg', data_b64: 'aGVsbG8=' };

describe('RequestPicture', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const make = (why: string | null = null) => {
    const said: string[] = [];
    const take = vi.fn(() => Promise.resolve(picture));
    const history = new PictureHistory(Promise.resolve(memoryPictures()), async () => undefined);
    const shot = new RequestPicture({ unavailable: () => why, several: () => true, take, say: (t) => said.push(t), history });
    return { shot, take, said, history };
  };
  const countDown = () => vi.advanceTimersByTimeAsync(COUNTDOWN_S * 1000);

  it('keeps a photo an agent sent, says so, and marks it until it is opened', () => {
    const { shot, said, history } = make();
    expect(givePlayer({ ...picture, from: 'Scout', note: 'the tower' })).toBe(true);
    expect(said).toEqual(['New photo from Scout. Wrist menu, Clipboard, Pictures.']);
    expect(shot.menu().pictures).toMatchObject([{ from: 'Scout', note: 'the tower', unseen: true, attached: false }]);
    shot.seen(history.entries[0]!.id);
    expect(shot.menu().pictures[0]).not.toHaveProperty('unseen');
    // It does not go with what the player says next.
    expect(shot.pictures).toEqual([]);
  });

  it('takes the picture after the countdown and holds it until it is sent', async () => {
    const { shot, take } = make();
    shot.press();
    expect(take).not.toHaveBeenCalled();
    await countDown();
    expect(shot.pictures).toEqual([picture]);
    expect(shot.send(() => false)).toBe(false);
    expect(shot.pictures).toEqual([picture]);
    const request = vi.fn(() => true);
    shot.send(request);
    expect(request).toHaveBeenCalledWith([picture]);
    expect(shot.pictures).toEqual([]);
  });

  it('drops it on a second press, also while counting', async () => {
    const { shot, take } = make();
    shot.press();
    shot.press();
    await countDown();
    expect(take).not.toHaveBeenCalled();
    shot.press();
    await countDown();
    shot.press();
    expect(shot.pictures).toEqual([]);
  });

  it('drops one that nothing was said about', async () => {
    const { shot } = make();
    shot.press();
    await countDown();
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    expect(shot.pictures).toEqual([]);
  });

  it('says why none can be sent, and takes none', async () => {
    const { shot, take, said } = make('Update the lobby bridge');
    shot.press();
    await countDown();
    expect(take).not.toHaveBeenCalled();
    expect(said).toEqual(['Update the lobby bridge']);
  });

  it('keeps every picture taken, and sends kept ones again, several at once', async () => {
    const { shot, history } = make();
    shot.press();
    await countDown();
    shot.send(() => true);
    shot.press();
    await countDown();
    shot.send(() => true);
    expect(history.entries).toHaveLength(2);
    for (const { id } of history.entries) shot.attach(id);
    const request = vi.fn(() => true);
    shot.send(request);
    expect(request).toHaveBeenCalledWith([picture, picture]);
    expect(shot.menu().pictures.map((p) => p.attached)).toEqual([false, false]);
  });

  it('attaches no more than a request carries, and one where the bridge takes one', () => {
    const { shot, history } = make();
    for (let i = 0; i <= MAX_ATTACHED; i++) history.add(picture, i);
    for (const { id } of history.entries) shot.attach(id);
    expect(shot.pictures).toHaveLength(MAX_ATTACHED);
    const old = new RequestPicture({ unavailable: () => null, several: () => false, take: () => Promise.resolve(picture), say: () => {}, history });
    for (const { id } of history.entries) old.attach(id);
    expect(old.pictures).toHaveLength(1);
    old.drop();
    shot.drop();
  });
});
