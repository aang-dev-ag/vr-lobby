import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COUNTDOWN_S, HOLD_MS, RequestPicture } from './requestPicture.ts';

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
    const shot = new RequestPicture({ unavailable: () => why, take, say: (t) => said.push(t) });
    return { shot, take, said };
  };
  const countDown = () => vi.advanceTimersByTimeAsync(COUNTDOWN_S * 1000);

  it('takes the picture after the countdown and holds it until it is sent', async () => {
    const { shot, take } = make();
    shot.press();
    expect(take).not.toHaveBeenCalled();
    await countDown();
    expect(shot.picture).toBe(picture);
    expect(shot.send(() => false)).toBe(false);
    expect(shot.picture).toBe(picture);
    const request = vi.fn(() => true);
    shot.send(request);
    expect(request).toHaveBeenCalledWith(picture);
    expect(shot.picture).toBeUndefined();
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
    expect(shot.picture).toBeUndefined();
  });

  it('drops one that nothing was said about', async () => {
    const { shot } = make();
    shot.press();
    await countDown();
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    expect(shot.picture).toBeUndefined();
  });

  it('says why none can be sent, and takes none', async () => {
    const { shot, take, said } = make('Update the lobby bridge');
    shot.press();
    await countDown();
    expect(take).not.toHaveBeenCalled();
    expect(said).toEqual(['Update the lobby bridge']);
  });
});
