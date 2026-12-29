import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { createLinkViewerImpl } from './linkViewerImpl.ts';
import type { LinkBridge } from './linkViewer.ts';

function makeStage() {
  return {
    getListenerPose: () => ({ pos: new THREE.Vector3(0, 1.5, 0), forward: new THREE.Vector3(0, 0, -1) }),
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('link viewer', () => {
  it('opens web and local links through the bridge and disables local links inside fetched pages', async () => {
    const fetchLink = vi.fn(async (url: string, _allowLocal: boolean) => ({
      ok: true,
      kind: 'markdown' as const,
      title: 'Guide',
      final_url: url,
      body: 'Read [next](https://example.org/next) or [local](file:///abs/secret.ts)',
      truncated: true,
    }));
    const openLinkExternal = vi.fn(() => true);
    const status = vi.fn();
    const bridge: LinkBridge = { canFetchLinks: true, fetchLink, openLinkExternal };
    const viewer = createLinkViewerImpl(makeStage(), () => bridge, status);

    viewer.open('https://example.org/start', 'Start', { allowLocal: true });
    await flush();
    expect(fetchLink).toHaveBeenCalledWith('https://example.org/start', false);
    expect([...viewer.elements()]).toHaveLength(1);
    const win = [...viewer.elements()][0] as unknown as {
      title: string;
      layout: { hits: Array<{ press?: () => void }> };
    };
    expect(win.title).toBe('Guide');
    // Only the web link inside the fetched page is clickable; local link is blocked.
    expect(win.layout.hits).toHaveLength(1);
    win.layout.hits[0]!.press!();
    await flush();
    expect(fetchLink).toHaveBeenLastCalledWith('https://example.org/next', false);
    expect([...viewer.elements()]).toHaveLength(2);

    viewer.open('README.md', 'README', { allowLocal: true });
    await flush();
    expect(fetchLink).toHaveBeenLastCalledWith('README.md', true);
    expect([...viewer.elements()]).toHaveLength(3);

    viewer.dispose();
  });

  it('rejects local links when allowLocal is false and falls back cleanly on older bridges', async () => {
    const status = vi.fn();
    const fetchLink = vi.fn();
    const oldBridge: LinkBridge = { canFetchLinks: false, fetchLink, openLinkExternal: vi.fn(() => false) };
    const viewer = createLinkViewerImpl(makeStage(), () => oldBridge, status);

    viewer.open('/abs/secret.ts', 'Secret', { allowLocal: false });
    expect(status).toHaveBeenCalledWith('That link cannot be opened.');
    expect([...viewer.elements()]).toHaveLength(0);

    viewer.open('https://example.org/page', 'Example');
    await flush();
    expect([...viewer.elements()]).toHaveLength(1);
    expect(fetchLink).not.toHaveBeenCalled();

    viewer.dispose();
  });
});
