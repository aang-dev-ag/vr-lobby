/**
 * The two switches a player has for what their friend gets of their PC: its screen, and its sound. Each does what of
 * the finer settings (settings/sections/screens.ts) the player would mean by it, and says how it stands.
 */
import type { ScreenMenu } from '../xr/menu/types.ts';
import { bridgeScreenId, type LocalScreens } from './localScreens.ts';

export interface SharingDeps {
  screens: Pick<LocalScreens, 'all' | 'isHere' | 'prefs' | 'toggleShared'>;
  sources: () => ScreenMenu['sources'];
  /** Shows a screen of the bridge, or hides it. */
  toggleSource: (id: string) => void;
  /** Shares a screen, which comes along from another room, or takes it back. */
  toggleShared: (id: string) => void;
  /** Which screens were shared last, by their ids in the room. */
  last: { read(): string; write(ids: string): void };
  sound: {
    /** The browser captures this PC's sound. */
    captured: () => boolean;
    stop: () => void;
    /** Asks the player what to capture; null where no such question can be shown, as in VR. */
    start: () => (() => void) | null;
    /** Opens the browser's picker, from VR too: it then shows on the PC's own screen. */
    pick: () => void;
    /** How picking goes, while that is to be said. */
    pickLine: () => string | null;
    /** What the bridge sends of a screen's sound: `on`, `off` or `here`; null without a bridge that does. */
    bridge: () => string | null;
    setBridge: (value: string) => void;
    /** This PC's sound waits while the friend's is heard. */
    waits: () => boolean;
    take: () => void;
  };
  /** There is nothing to share yet: shows the player what to set up. */
  setUp: () => void;
}

export function createSharing(deps: SharingDeps) {
  const { screens, sound } = deps;
  const windows = () => screens.all.filter((s) => !s.panel);
  const seen = () => windows().filter((s) => screens.isHere(s.id) && screens.prefs(s.id).shared);
  /** Screens of the bridge that are on their way into the room, for the friend to see. */
  const starting = () => deps.sources().filter((s) => s.state === 'starting' && screens.prefs(bridgeScreenId(s.id)).shared);
  const last = (): string[] => deps.last.read().split(' ').filter(Boolean);
  /** Those shared last, else the first. */
  const usual = <T>(all: readonly T[], idOf: (one: T) => string): T[] => {
    const before = all.filter((one) => last().includes(idOf(one)));
    return before.length > 0 ? before : all.slice(0, 1);
  };

  const sharesScreen = (): boolean => seen().length > 0 || starting().length > 0;
  const bridged = (): boolean => {
    const now = sound.bridge();
    return now !== null && now !== 'off';
  };
  /** How the bridge's sound was on last. */
  let wasOn = 'on';
  const soundOn = (): boolean => (sound.captured() || bridged()) && !sound.waits();

  return {
    screen: {
      on: sharesScreen,
      line: (): string => {
        const shown = seen();
        if (shown.length > 0) return shown.length === 1 ? `They see ${shown[0]!.label || 'your screen'}` : `They see ${shown.length} screens`;
        const coming = starting()[0];
        if (coming) return `Starting ${coming.label}`;
        if (windows().length > 0) return windows().some((s) => screens.isHere(s.id)) ? 'Only you see it' : 'It is in another room: press to bring it';
        return deps.sources().length > 0 ? 'Nobody sees it' : 'Press to set it up';
      },
      set: (on: boolean): void => {
        if (!on) {
          const ids = [...seen().map((s) => s.id), ...starting().map((s) => bridgeScreenId(s.id))];
          if (ids.length > 0) deps.last.write(ids.join(' '));
          // One the browser captures stays in the room: it could not be picked again in VR.
          for (const s of seen()) if (!s.forwarded) deps.toggleShared(s.id);
          for (const s of deps.sources()) if (ids.includes(bridgeScreenId(s.id))) deps.toggleSource(s.id);
          return;
        }
        if (windows().length > 0) {
          for (const s of usual(windows(), (w) => w.id)) deps.toggleShared(s.id);
          return;
        }
        const sources = deps.sources();
        if (sources.length === 0) return deps.setUp();
        for (const s of usual(sources, (one) => bridgeScreenId(one.id))) {
          if (!screens.prefs(bridgeScreenId(s.id)).shared) screens.toggleShared(bridgeScreenId(s.id));
          deps.toggleSource(s.id);
        }
      },
    },
    sound: {
      on: soundOn,
      pick: sound.pick,
      pickLine: sound.pickLine,
      /** Nothing here sends this PC's sound yet, so turning it on means picking what is heard. */
      needsPick: (): boolean => !sound.waits() && sound.bridge() === null,
      line: (): string => {
        if (sound.waits()) return 'Their PC is heard now';
        if (!soundOn()) return 'Only you hear it';
        return sharesScreen() ? 'They hear your PC' : 'Heard once you share a screen';
      },
      set: (on: boolean): void => {
        if (!on) {
          if (sound.captured()) sound.stop();
          if (bridged()) {
            wasOn = sound.bridge() ?? wasOn;
            sound.setBridge('off');
          }
          return;
        }
        if (sound.waits()) return sound.take();
        const start = sound.start();
        if (start) return start();
        if (sound.bridge() === null) return deps.setUp();
        sound.setBridge(wasOn);
        sound.take();
      },
    },
  };
}
export type Sharing = ReturnType<typeof createSharing>;
