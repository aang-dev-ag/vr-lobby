import { afterEach, describe, expect, it, vi } from 'vitest';
import { Mirror, type Picture } from './mirror.ts';

function fakeDocument() {
  const calls: string[] = [];
  const ctx = {
    fillStyle: '',
    fillRect: () => calls.push('fill'),
    drawImage: () => calls.push('copy'),
    save: () => calls.push('save'),
    restore: () => calls.push('restore'),
    translate: (x: number, y: number) => calls.push(`translate ${x} ${y}`),
  };
  const track = { contentHint: '', stop: vi.fn() };
  vi.stubGlobal('document', {
    createElement: () => ({ width: 0, height: 0, getContext: () => ctx, captureStream: () => ({ getVideoTracks: () => [track] }) }),
  });
  return calls;
}

describe('Mirror', () => {
  afterEach(() => void vi.unstubAllGlobals());
  const canvas = { width: 100, height: 80 } as HTMLCanvasElement;

  it('draws what lies over the canvas in the canvas’s own pixels', () => {
    const calls = fakeDocument();
    const over = vi.fn(() => calls.push('over'));
    const picture: Picture = { canvas, area: { x: 10, y: 20, w: 50, h: 40 }, over };
    const mirror = Mirror.of(picture)!;
    calls.length = 0;
    mirror.refresh(picture, true, 0);
    expect(calls).toEqual(['fill', 'copy', 'save', 'translate -10 -20', 'over', 'restore']);
  });

  it('copies a moving picture more often than a still one, and neither for nobody', () => {
    const calls = fakeDocument();
    const mirror = Mirror.of({ canvas })!;
    mirror.refresh({ canvas }, true, 0);
    const copies = (picture: Picture, at: number, watched = true): number => {
      calls.length = 0;
      mirror.refresh(picture, false, at, watched);
      return calls.filter((c) => c === 'copy').length;
    };
    expect(copies({ canvas }, 100)).toBe(0);
    expect(copies({ canvas, moving: true }, 100, false)).toBe(0);
    expect(copies({ canvas, moving: true }, 100)).toBe(1);
    expect(copies({ canvas }, 700)).toBe(1);
  });
});
