/** Sound: how this player is heard, and what they hear and how loud. The speech services are in Setup (services.ts). */
import { FRIEND_SCREEN } from '../../screen/friendScreenGizmos.ts';
import type { Movable } from '../../ui/movable.ts';
import { MAX_VOLUME } from '../../ui/soundOptions.ts';
import { VOICE_MAX_PERCENT, VOICE_STEP_PERCENT } from '../../xr/comfort.ts';
import type { Setting } from '../registry.ts';
import { comfortChoice, type ComfortAccess } from './moving.ts';

export interface SoundAccess {
  micOn: () => boolean;
  flipMic: () => void;
  voices: { readonly on: boolean; set: (on: boolean) => void };
  /** What the player can move; those that make sound have its volume in their gizmo's menu. */
  movables: () => readonly Movable[];
  /** Stops the page's sound and starts it again. */
  restartSound: () => void;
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
  const at = (key: string, group: string, label: string, keywords: string, help?: string) => ({ key: `sound.${key}`, section: 'sound' as const, group, label, keywords, ...(help ? { help } : {}) });
  const theirScreens = page.movables().flatMap((thing) => (thing.key.startsWith(FRIEND_SCREEN) ? (volumeOf(thing) ?? []) : []));
  const theirPc = theirScreens[0];
  return [
    {
      ...at('microphone', 'Your voice', 'Your microphone', 'mic mute unmute muted talk speak friend hear me heard silent', 'Off: nobody hears you'),
      kind: 'toggle',
      get: page.micOn,
      set: page.flipMic,
      confirm: (to) => (to === 'on' ? 'It turns your microphone on' : null),
    },
    {
      ...at('friend_volume', 'What you hear', 'Your friend’s volume', 'voice loud quiet louder quieter low faint hear chat', 'How loud their voice is, for you only'),
      quick: true,
      kind: 'number',
      min: 0,
      max: VOICE_MAX_PERCENT,
      step: VOICE_STEP_PERCENT,
      unit: '%',
      get: () => comfort.settings.voice,
      set: (percent) => comfort.choose(`setting:voice:${percent}`),
    },
    ...(theirPc ? [{ ...at('friend_pc_volume', 'What you hear', 'Volume of your friend’s PC', 'screen sound music movie game loud quiet louder quieter mute', 'The sound of the screens they share, for you only; 0 mutes it'), kind: 'number' as const, min: 0, max: MAX_VOLUME * 100, step: 5, unit: '%', get: theirPc.get, set: (percent: number) => theirScreens.forEach((v) => v.set(percent)) }] : []),
    { ...at('persona_voices', 'What you hear', 'Hear personas speak', 'voice voices agent AI bot assistant talking stop silent mute aloud loud quiet shut up', 'Off: they answer in writing only'), quick: true, kind: 'toggle', get: () => page.voices.on, set: (on) => page.voices.set(on) },
    comfortChoice(comfort, 'announce', at('announcements', 'Announcements', 'Spoken announcements', 'announce updates notifications news read aloud loud lobby voice talking', 'The room reads its news aloud'), [['on', 'On'], ['off', 'Off']]),
    comfortChoice(comfort, 'announceVolume', at('announcement_volume', 'Announcements', 'Announcement volume', 'loud quiet louder quieter notifications news'), ['25', '50', '75', '100', '125', '150'].map((v) => [v, `${v}%`] as const)),
    ...page.movables().flatMap((thing): Setting[] => {
      const volume = volumeOf(thing);
      if (!volume) return [];
      const about = at(`thing.${thing.key}`, 'Volume of each thing', `Volume: ${thing.title}`, 'loud quiet louder quieter mute sound music', 'Only for you; 0 mutes it');
      return [{ ...about, kind: 'number', min: 0, max: MAX_VOLUME * 100, step: 5, unit: '%', get: volume.get, set: volume.set }];
    }),
    { ...at('restart', 'When sound goes wrong', 'Restart sound', 'no sound broken fix audio crackle crackling static glitch echo robotic silent stopped dead cut out', 'When you hear nothing, or it crackles'), kind: 'action', button: () => 'Restart', run: page.restartSound },
  ];
}
