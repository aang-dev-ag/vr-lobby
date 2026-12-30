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
    getContext: () => ({ fillStyle: '', fillRect, drawImage, save: () => {}, translate: () => {}, restore: () => {} }),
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

describe('what the friend who is shown a pinned panel can press', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it('is the agent’s panel while its player shares it, and no page of the wrist menu', () => {
    fakeCanvas();
    const screens = createLocalScreens([], '', () => {});
    const guest = vi.fn();
    const pinned = createPinnedPanels({
      screens,
      changed: () => {},
      source: (view) => (view === 'hosted' ? { ...makeSource(view), guest } : makeSource(view)),
      read: () => '',
      store: () => {},
    });
    const [panel, page] = [pinned.pin('hosted', null)!, pinned.pin('settings', null)!];
    expect([screens.get(panel)!.usable, screens.get(page)!.usable]).toEqual([true, undefined]);
    expect(pinned.usable(panel)).toBe(false);
    screens.toggleShared(panel);
    screens.toggleShared(page);
    expect([pinned.usable(panel), pinned.usable(page)]).toEqual([true, false]);
    expect(pinned.guest(page, { kind: 'down', u: 0.5, v: 0.5 })).toBe(false);
    expect(pinned.guest(panel, { kind: 'down', u: 0.5, v: 0.5 })).toBe(true);
    screens.toggleShared(panel);
    pinned.guest(panel, { kind: 'up', u: 0.5, v: 0.5 });
    expect(guest.mock.calls).toEqual([[{ kind: 'down', u: 0.5, v: 0.5 }], [{ kind: 'cancel' }]]);
    pinned.dispose();
  });
});

describe('a pinned panel shown from its own canvas', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it('counts the paintings for the local screen and copies nothing onto the video while nobody watches', () => {
    const { drawImage, fillRect } = fakeCanvas();
    const screens = createLocalScreens([], '', () => {});
    let watched = false;
    let changed = true;
    const source = { ...makeSource('menu'), render: () => changed };
    const pinned = createPinnedPanels({ screens, changed: () => {}, source: () => source, needsKeepalive: () => watched, read: () => '', store: () => {} });
    pinned.pin('menu', null);
    const local = screens.get(panelScreenId('menu'))!.canvasSource!;
    expect(local.canvas).toBe(source.canvas);
    drawImage.mockClear();
    fillRect.mockClear();

    pinned.update(1000);
    pinned.update(2000);
    expect(local.paints()).toBe(2);
    expect(drawImage).not.toHaveBeenCalled();
    expect(fillRect).not.toHaveBeenCalled();

    changed = false;
    pinned.update(3000);
    expect(local.paints()).toBe(2);

    watched = true;
    pinned.update(4000);
    expect(drawImage).toHaveBeenCalledTimes(1);
    pinned.dispose();
  });

  it('keeps painting fallback panels with overlays when unwatched, while skipping idle keepalives', () => {
    const { drawImage, fillRect } = fakeCanvas();
    const screens = createLocalScreens([], '', () => {});
    let changed = true;
    const source: PanelSource = { ...makeSource('window'), over: () => {}, render: () => changed };
    const pinned = createPinnedPanels({ screens, changed: () => {}, source: () => source, needsKeepalive: () => false, read: () => '', store: () => {} });
    pinned.pin('window', null);
    expect(screens.get(panelScreenId('window'))!.canvasSource).toBeUndefined();
    drawImage.mockClear();
    fillRect.mockClear();

    pinned.update(1000);
    expect(drawImage).toHaveBeenCalledTimes(1);

    changed = false;
    pinned.update(5000);
    expect(drawImage).toHaveBeenCalledTimes(1);
    pinned.dispose();
  });
});
