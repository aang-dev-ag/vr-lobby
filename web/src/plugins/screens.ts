/**
 * The canvases a plugin shows as screens. Here each is the canvas itself on a plane in the plugin's room; the friend
 * gets it as one more of this player's screens, as video, and stands it in the same spot.
 */
import type * as THREE from 'three';
import type { SharedScreen } from '../net/screenChannel.ts';
import { clampPlacement, type Placement } from '../screen/layout.ts';
import { clamp } from '../shared/numbers.ts';
import { CanvasScreen } from '../ui/canvasScreen.ts';
import { Mirror } from '../ui/mirror.ts';
import type { PluginCanvasScreen, PluginScreenHandle } from './api.ts';
import { isPoint } from './model.ts';

/** Of one plugin; a player's screens together are at most 16. */
const MAX_SCREENS = 4;

interface Shown {
  canvas: HTMLCanvasElement;
  stands: CanvasScreen;
  mirror: Mirror;
  everyMs: number;
  sentMs: number;
  /** Painted since the friend was last sent it. */
  painted: boolean;
  screen: SharedScreen;
}

export interface PluginScreensPage {
  /** Where a screen hangs; null while the players are in no room of a plugin. */
  root: () => THREE.Object3D | null;
  /** The friend sees them, so the video is worth painting. */
  watched: () => boolean;
  /** There are others now: the friend is to be told. */
  changed: () => void;
}

/** The screens of the plugin whose room it is. They go with the room. */
export function createPluginScreens(page: PluginScreensPage) {
  const shown = new Map<string, Shown>();

  const remove = (key: string, quiet = false): void => {
    const screen = shown.get(key);
    if (!screen) return;
    shown.delete(key);
    screen.stands.dispose();
    screen.mirror.dispose();
    if (!quiet) page.changed();
  };

  const placementOf = ({ position, yaw = 0, pitch = 0, widthM }: PluginCanvasScreen): Placement =>
    clampPlacement({ pos: [...position], yaw, pitch: Number.isFinite(pitch) ? pitch : 0, size: widthM });

  function share(plugin: string, wish: PluginCanvasScreen): PluginScreenHandle | null {
    const { canvas, widthM, position } = wish;
    const key = String(wish.key);
    const root = page.root();
    if (!root || !isPoint(position) || !(widthM > 0) || !(canvas?.width > 0 && canvas.height > 0)) return null;
    remove(key, true);
    if (shown.size >= MAX_SCREENS) return null;
    const mirror = Mirror.of({ canvas });
    if (!mirror) return null;
    // It is a film or a game sooner than a page to read.
    mirror.track.contentHint = 'motion';
    const placement = placementOf(wish);
    const stands = new CanvasScreen(canvas, placement);
    root.add(stands.object);
    const label = typeof wish.label === 'string' ? wish.label.slice(0, 128) : plugin;
    const entry: Shown = {
      canvas,
      stands,
      mirror,
      everyMs: 1000 / clamp(wish.fps ?? 30, 1, 60),
      sentMs: -Infinity,
      painted: true,
      screen: {
        id: `p-${plugin}-${key}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40),
        track: mirror.track,
        forwarded: false,
        label,
        width: mirror.width,
        height: mirror.height,
        placement,
      },
    };
    shown.set(key, entry);
    page.changed();
    return {
      key,
      changed() {
        if (shown.get(key) !== entry) return;
        entry.painted = true;
        if (!stands.painted()) return;
        entry.screen.width = canvas.width;
        entry.screen.height = canvas.height;
        page.changed();
      },
      remove() {
        if (shown.get(key) === entry) remove(key);
      },
    };
  }

  return {
    share,
    remove: (key: string): void => remove(key),
    clear(): void {
      if (shown.size === 0) return;
      for (const key of [...shown.keys()]) remove(key, true);
      page.changed();
    },
    /** For the friend, with the player's other screens (screen/localScreenControls.ts). */
    list: (): SharedScreen[] => [...shown.values()].map(({ screen }) => screen),
    /** Once a frame, after the plugin had its turn. */
    update(nowMs: number): void {
      // What was painted meanwhile goes to a friend as they come.
      if (!page.watched()) return;
      for (const entry of shown.values()) {
        const due = entry.painted && nowMs - entry.sentMs >= entry.everyMs - 2;
        entry.mirror.refresh({ canvas: entry.canvas }, due, nowMs);
        if (!due) continue;
        entry.painted = false;
        entry.sentMs = nowMs;
      }
    },
  };
}

export type PluginScreens = ReturnType<typeof createPluginScreens>;
