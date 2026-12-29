import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalScreens } from './localScreens.ts';
import { createPinnedPanels, panelScreenId, type PanelSource } from './pinnedPanels.ts';

function fakeCanvas() {
  const drawImage = vi.fn();
  const fillRect = vi.fn();
  const track = { contentHint: '', stop: vi.fn() } as unknown as MediaStreamTrack;
  const stream = { getVideoTracks: () => [track] } as unknown as MediaStream;
  const canvas = {
    width: 100,
    height: 100,
    getContext: () => ({ fillStyle: '', fillRect, drawImage }),
    captureStream: () => stream,
  };
  vi.stubGlobal('document', { createElement: () => ({ ...canvas }) });
  return { drawImage, fillRect };
}

function makeSource(title: string): PanelSource {
  return {
    title,
    canvas: { width: 100, height: 100 } as HTMLCanvasElement,
    render: () => false,
    point: () => {},
    down: () => {},
    up: () => {},
    dispose: () => {},
  };
}

describe('createPinnedPanels keepalive and repaint', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it('skips keepalive repaints when needsKeepalive is false and repaints on demand or when true', () => {
    const { drawImage, fillRect } = fakeCanvas();
    const screens = createLocalScreens([], '', () => {});
    const keepalive = new Map<string, boolean>([
      [panelScreenId('menu'), false],
      [panelScreenId('games'), false],
    ]);
    const pinned = createPinnedPanels({
      screens,
      changed: () => {},
      source: (view) => makeSource(view),
      needsKeepalive: (id) => keepalive.get(id) ?? false,
      read: () => '',
      store: () => {},
    });

    pinned.pin('menu', null);
    pinned.pin('games', null);
    drawImage.mockClear();
    fillRect.mockClear();

    pinned.update(1000);
    expect(drawImage).not.toHaveBeenCalled();
    expect(fillRect).not.toHaveBeenCalled();

    keepalive.set(panelScreenId('games'), true);
    pinned.update(1000);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(fillRect).toHaveBeenCalledTimes(1);

    pinned.repaint(panelScreenId('menu'));
    expect(drawImage).toHaveBeenCalledTimes(2);

    pinned.repaint();
    expect(drawImage).toHaveBeenCalledTimes(4);
    pinned.dispose();
  });
});
