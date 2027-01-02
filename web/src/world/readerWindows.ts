/**
 * The windows the player reads in: links (linkViewer.ts) and the ideas repository (ideasViewer.ts). Both
 * are fetched when first opened; to the room they are one set.
 */
import * as THREE from 'three';
import type { Movable } from '../ui/movable.ts';
import { guestActing } from '../ui/guest.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { Shareable } from '../ui/share.ts';
import type { IdeasSource } from '../agents/agentLink.ts';
import { createIdeasViewer } from './ideasViewer.ts';
import { createLinkViewer, type LinkBridge, type LinkViewerStage } from './linkViewer.ts';

export interface ReaderWindows {
  readonly group: THREE.Group;
  readonly panels: readonly ScenePanel[];
  elements(): Iterable<Shareable>;
  movables(): readonly Movable[];
  /** A link from the player's own agent or room, which may name a file of theirs: that opens for them, not when the friend presses it. */
  readonly openOwnLink: (href: string, label: string) => void;
  /** A link from the other player's window: a file it names is on their computer, not on this one. */
  readonly openFriendLink: (href: string, label: string) => void;
  openIdeas(): void;
  update(): void;
  dispose(): void;
}

export function createReaderWindows(stage: LinkViewerStage, bridge: () => LinkBridge & { readonly ideas?: IdeasSource | null }, status: (text: string) => void): ReaderWindows {
  const links = createLinkViewer(stage, bridge, status);
  const ideas = createIdeasViewer(stage, () => bridge().ideas ?? null, status);
  const group = new THREE.Group();
  group.name = 'reader-windows';
  group.add(links.group, ideas.group);

  return {
    group,
    panels: [links.panel, ideas.panel],
    elements: () => [...links.elements(), ...ideas.elements()],
    movables: () => [...links.movables(), ...ideas.movables()],
    openOwnLink: (href, label) => links.open(href, label, { allowLocal: !guestActing() }),
    openFriendLink: (href, label) => links.open(href, label, { allowLocal: false }),
    openIdeas: () => ideas.open(),
    update() {
      links.update();
      ideas.update();
    },
    dispose() {
      links.dispose();
      ideas.dispose();
      group.removeFromParent();
    },
  };
}
