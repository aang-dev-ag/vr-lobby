/**
 * The screens this player has in the room: windows captured here and screens the lobby bridge forwards.
 * Which are shared and where each stands is remembered by id.
 */
import { DEFAULT_PREFS, MAX_SCREENS, readScreenPrefs, writeScreenPrefs, type Placement, type ScreenPrefs } from './layout.ts';
import type { ScreenShareHandle } from './screenCapture.ts';
import type { ScreenCanvas } from './virtualScreen.ts';

export interface LocalScreen extends ScreenShareHandle {
  id: string;
  /** The bridge source it shows, for a forwarded one. */
  sourceId?: string;
  /** A panel pulled off the wrist (pinnedPanels.ts), not a window or a computer's screen. */
  panel?: boolean;
  /** The friend who is shown it can press it. */
  usable?: boolean;
  /** What is shown here in place of `stream`, which is then only for the friend. */
  canvasSource?: ScreenCanvas | undefined;
}

export const bridgeScreenId = (sourceId: string): string => `b-${sourceId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 38)}`;

/** The screens a build hands to the next one; one that shared a single window hands that. */
export function handedScreens(screens: readonly LocalScreen[] | undefined, screen: ScreenShareHandle | null | undefined): LocalScreen[] {
  if (screens) return [...screens];
  return screen ? [{ ...screen, id: 'c1' }] : [];
}

export function createLocalScreens(initial: readonly LocalScreen[], stored: string, store: (value: string) => void) {
  const list: LocalScreen[] = [...initial];
  const prefs = readScreenPrefs(stored);
  // A window is shared until the player says otherwise; a panel of theirs only once they say so.
  const prefsOf = (id: string): ScreenPrefs => prefs.get(id) ?? (id.startsWith('w-') ? { ...DEFAULT_PREFS, shared: false } : DEFAULT_PREFS);
  const change = (id: string, next: Partial<ScreenPrefs>, save: boolean): void => {
    prefs.set(id, { ...prefsOf(id), ...next });
    if (save) store(writeScreenPrefs(prefs));
  };

  return {
    get all(): readonly LocalScreen[] {
      return list;
    },
    /** Those the friend sees. */
    get shared(): readonly LocalScreen[] {
      return list.filter((s) => prefsOf(s.id).shared);
    },
    get full(): boolean {
      return list.length >= MAX_SCREENS;
    },
    get: (id: string): LocalScreen | undefined => list.find((s) => s.id === id),
    prefs: prefsOf,
    /** The lowest free one, so that a window shared again stands where the last one did. */
    nextCaptureId(): string {
      let n = 1;
      while (list.some((s) => s.id === `c${n}`)) n++;
      return `c${n}`;
    },
    /** False when there are as many as there can be. */
    add(screen: LocalScreen): boolean {
      const at = list.findIndex((s) => s.id === screen.id);
      if (at >= 0) list[at] = screen;
      else if (list.length >= MAX_SCREENS) return false;
      else list.push(screen);
      return true;
    },
    remove(id: string): LocalScreen | undefined {
      const at = list.findIndex((s) => s.id === id);
      return at < 0 ? undefined : list.splice(at, 1)[0];
    },
    toggleShared(id: string): void {
      change(id, { shared: !prefsOf(id).shared }, true);
    },
    /** Drops what is remembered of a screen. */
    forget(id: string): void {
      if (prefs.delete(id)) store(writeScreenPrefs(prefs));
    },
    /** `save`: it was put down; while it is being moved nothing is written. */
    place(id: string, placement: Placement, save: boolean): void {
      change(id, { placement }, save);
    },
  };
}

export type LocalScreens = ReturnType<typeof createLocalScreens>;
