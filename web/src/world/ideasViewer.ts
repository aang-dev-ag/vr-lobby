import * as THREE from 'three';
import type { Movable } from '../ui/movable.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { Shareable } from '../ui/share.ts';
import type { IdeasSource } from '../agents/agentLink.ts';
import type { IdeasViewerImpl, IdeasViewerStage } from './ideasViewerImpl.ts';

/**
 * Entry-safe door for the window of the ideas repository (`ideasViewerImpl.ts`). Imports only types from
 * `ui/` so the window library stays out of the initial bundle.
 */

export interface IdeasViewer {
  readonly group: THREE.Group;
  readonly panel: ScenePanel;
  elements(): Iterable<Shareable>;
  movables(): readonly Movable[];
  open(): void;
  update(): void;
  dispose(): void;
}

export function createIdeasViewer(stage: IdeasViewerStage, source: () => IdeasSource | null, status: (text: string) => void): IdeasViewer {
  const group = new THREE.Group();
  group.name = 'ideas-viewer';
  let impl: IdeasViewerImpl | null = null;
  let loading = false;
  let disposed = false;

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
    open() {
      if (impl) return impl.open();
      if (loading) return;
      loading = true;
      import('./ideasViewerImpl.ts').then(
        (module) => {
          if (disposed) return;
          impl = module.createIdeasViewerImpl(stage, source);
          group.add(impl.group);
          impl.open();
        },
        (err: unknown) => {
          loading = false;
          console.warn('[vr-lobby] the ideas window could not load:', err);
          status('Could not open the ideas window.');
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
