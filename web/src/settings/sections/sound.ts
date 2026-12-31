/** What this player hears and says, apart from the speech servers (bridge.ts). */
import type { Movable } from '../../ui/movable.ts';
import { MAX_VOLUME } from '../../ui/soundOptions.ts';
import type { Setting } from '../registry.ts';
import { comfortChoice, type ComfortAccess } from './comfort.ts';

export interface SoundAccess {
  micOn: () => boolean;
  flipMic: () => void;
  voices: { readonly on: boolean; set: (on: boolean) => void };
  /** What the player can move; those that make sound have its volume in their gizmo's menu. */
  movables: () => readonly Movable[];
}

/** The volume of a thing, taken from its gizmo's menu (ui/soundOptions.ts); null for one that is silent. */
function volumeOf(thing: Movable): { get: () => number; set: (percent: number) => void } | null {
  const option = (id: string) => thing.options?.().find((o) => o.id === id);
  const volume = option('sound-volume');
  if (volume?.kind !== 'slider') return null;
  const muted = (): boolean => {
    const button = option('sound-mute');
    return button?.kind === 'button' && button.label.startsWith('Unmute');
  };
  const flip = (): void => {
    const button = option('sound-mute');
    if (button?.kind === 'button') button.press?.();
  };
  return {
    get: () => {
      const now = option('sound-volume');
      return muted() || now?.kind !== 'slider' ? 0 : Math.round(now.value * 100);
    },
    set(percent) {
      if ((percent === 0) !== muted()) flip();
      const now = option('sound-volume');
      if (percent > 0 && now?.kind === 'slider') now.set?.(percent / 100);
    },
  };
}

export function soundSettings(comfort: ComfortAccess, page: SoundAccess): Setting[] {
  const at = (key: string, group: string, label: string, help?: string) => ({ key: `sound.${key}`, section: 'sound' as const, group, label, ...(help ? { help } : {}) });
  return [
    {
      ...at('microphone', 'Voice', 'Your microphone', 'Your friend hears you'),
      kind: 'toggle',
      get: page.micOn,
      set: page.flipMic,
      confirm: (to) => (to === 'on' ? 'It turns your microphone on' : null),
    },
    { ...comfortChoice(comfort, 'voice', at('friend_volume', 'Voice', 'Your friend’s voice'), [['50', '50%'], ['100', '100%'], ['150', '150%']]), quick: true },
    { ...at('persona_voices', 'Voice', 'Persona voices', 'Whether you hear agents speak'), quick: true, kind: 'toggle', get: () => page.voices.on, set: (on) => page.voices.set(on) },
    comfortChoice(comfort, 'announce', at('announcements', 'Announcements', 'Announce lobby updates aloud'), [['on', 'On'], ['off', 'Off']]),
    comfortChoice(comfort, 'announceVolume', at('announcement_volume', 'Announcements', 'Announcement volume'), ['25', '50', '75', '100', '125', '150'].map((v) => [v, `${v}%`] as const)),
    ...page.movables().flatMap((thing): Setting[] => {
      const volume = volumeOf(thing);
      if (!volume) return [];
      const about = at(`thing.${thing.key}`, 'Things in the room', thing.title, 'Only what you hear; 0 mutes it');
      return [{ ...about, kind: 'number', min: 0, max: MAX_VOLUME * 100, step: 5, unit: '%', get: volume.get, set: volume.set }];
    }),
  ];
}
