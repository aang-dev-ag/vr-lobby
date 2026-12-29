import * as THREE from 'three';
import type { Movable } from '../ui/movable.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { Shareable } from '../ui/share.ts';
import type { LinkBridge, LinkOpenOptions, LinkViewerImpl, LinkViewerStage } from './linkViewerImpl.ts';

/**
 * Entry-safe door for VR link reader windows (`linkViewerImpl.ts`). Imports only types from `ui/`
 * so the window library and Markdown parser stay out of the initial bundle.
 */

export type { LinkBridge, LinkOpenOptions, LinkViewerStage };

export interface LinkViewer {
  readonly group: THREE.Group;
  readonly panel: ScenePanel;
  elements(): Iterable<Shareable>;
  movables(): readonly Movable[];
  open(href: string, label?: string, options?: LinkOpenOptions): void;
  update(): void;
  dispose(): void;
}

export function createLinkViewer(stage: LinkViewerStage, bridge: () => LinkBridge, status: (text: string) => void): LinkViewer {
  const group = new THREE.Group();
  group.name = 'link-viewer';
  let impl: LinkViewerImpl | null = null;
  let loading: Promise<LinkViewerImpl> | null = null;
  let disposed = false;

  const load = (): Promise<LinkViewerImpl> => {
    loading ??= import('./linkViewerImpl.ts').then(
      (module) => {
        const created = module.createLinkViewerImpl(stage, bridge, status);
        if (disposed) {
          created.dispose();
          return created;
        }
        impl = created;
        group.add(created.group);
        return created;
      },
      (err: unknown) => {
        loading = null;
        throw err;
      },
    );
    return loading;
  };

  return {
    group,
    panel: {
      intersect: (origin, direction, holding) => impl?.panel.intersect(origin, direction, holding) ?? null,
      aim: (origin, direction) => impl?.panel.aim(origin, direction) ?? null,
      clearAim: () => impl?.panel.clearAim(),
      press: () => impl?.panel.press() ?? false,
      release: () => impl?.panel.release(),
      scroll: (dy) => impl?.panel.scroll(dy),
    },
    elements: () => impl?.elements() ?? [],
    movables: () => impl?.movables() ?? [],
    open(href, label, options) {
      if (impl) {
        impl.open(href, label, options);
        return;
      }
      load().then(
        (loaded) => {
          if (!disposed) loaded.open(href, label, options);
        },
        (err: unknown) => {
          console.warn('[vr-lobby] link viewer could not load:', err);
          status('Could not open the link panel.');
        },
      );
    },
    update() {
      impl?.update();
    },
    dispose() {
      disposed = true;
      impl?.dispose();
      group.removeFromParent();
    },
  };
}
