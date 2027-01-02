/** Screens: which of the player's screens are in the room, who sees them, how sharp they are sent and received, and whether the pointer drives them. */
import type { Sharing } from '../../screen/sharing.ts';
import type { ScreenMenu } from '../../xr/menu/types.ts';
import type { Option, Setting } from '../registry.ts';
import type { DisplayAccess } from './graphics.ts';

export interface ScreensAccess {
  forwarded: { menu: () => ScreenMenu; toggleMouse: () => void; toggleSource: (id: string) => void };
  screens: { readonly all: ReadonlyArray<{ id: string; label?: string | undefined }>; prefs: (id: string) => { shared: boolean }; isHere?: (id: string) => boolean };
  screenControls: { control: (id: string, what: 'share' | 'close') => void; readonly pcSound: { line: string; take: boolean } | null; readonly pcSoundDetail: string; takePcSound: () => void; readonly pcSoundShared?: boolean; sharePcSound?: () => Promise<void> };
  display: DisplayAccess;
  sharing: Sharing;
}

const RECEIVE_OPTIONS: readonly Option[] = [
  { value: '2160p60', name: '4K, 60 fps' },
  { value: '1440p60', name: '1440p, 60 fps' },
  { value: '1080p60', name: '1080p, 60 fps' },
  { value: '1080p30', name: '1080p, 30 fps' },
  { value: '720p30', name: '720p, 30 fps' },
];

const SEND_BITRATE_OPTIONS: readonly Option[] = [
  { value: 'max', name: 'Maximum' },
  { value: 'high', name: 'High' },
  { value: 'standard', name: 'Standard' },
];

/** What a player may say of how a screen looks. */
const SHARP = 'resolution 4k 1440p 1080p 720p blurry fuzzy pixelated text read sharp sharper laggy choppy stutter slow fps frame rate bitrate streaming';

/** Where everything about the sound of shared screens is, in Sound. */
export const PC_SOUND_GROUP = 'Sound of your screens';

export function screenSettings(page: ScreensAccess): Setting[] {
  const menu = page.forwarded.menu();
  const at = (key: string, group: string, label: string, keywords: string, help?: string) => ({ key: `screens.${key}`, section: 'screens' as const, group, label, keywords, ...(help ? { help } : {}) });
  /** Beside "Screen sound", which it is about. */
  const pcSoundAt = (key: string, label: string, help: string) => ({
    key: `screens.${key}`,
    section: 'sound' as const,
    group: PC_SOUND_GROUP,
    label,
    help,
    keywords: 'audio pc computer screen sound music hear silent echo feedback loop friend take live both same time share system',
  });
  const share = page.screenControls.sharePcSound;
  const { sharing } = page;
  return [
    {
      ...at('share', 'Show in the room', 'Share your screen', 'show friend start stop turn on off present screen sharing share screen pc desktop monitor', 'On: the screen you shared last is in the room, and your friend sees it. Off: nobody does'),
      quick: true,
      kind: 'toggle',
      get: sharing.screen.on,
      set: sharing.screen.set,
      says: sharing.screen.line,
      confirm: (to) => (to === 'on' ? 'Your friend then sees your screen' : null),
    },
    {
      key: 'sound.share',
      section: 'sound',
      group: PC_SOUND_GROUP,
      label: 'Share your PC’s sound',
      help: 'Your friend hears what your PC plays. To hear both PCs at once, each of you starts this before entering VR',
      keywords: 'audio pc computer screen sound music hear friend start stop turn on off share sound system',
      quick: true,
      kind: 'toggle',
      get: sharing.sound.on,
      set: sharing.sound.set,
      says: sharing.sound.line,
      confirm: (to) => (to === 'on' ? 'Your friend then hears what your PC plays' : null),
    },
    {
      ...at('mouse_control', 'Use them', 'PC mouse control', 'pointer click cursor remote desktop computer use keyboard type drive operate', 'Your pointer works as the mouse on a screen shown from your PC'),
      quick: true,
      kind: 'toggle',
      get: () => page.forwarded.menu().mouse,
      set: () => page.forwarded.toggleMouse(),
      confirm: (to) => (to === 'on' ? 'Pointing at a screen then moves your computer’s mouse' : null),
    },
    ...menu.sources.map(
      (source): Setting => ({
        ...at(`show.${source.id}`, 'Show in the room', `Show ${source.label}`, 'screen share monitor display desktop window open put add bring close remove computer pc cast', 'Puts this screen of your PC in the room'),
        quick: true,
        kind: 'toggle',
        get: () => page.forwarded.menu().sources.some((s) => s.id === source.id && s.state !== 'off'),
        set: () => page.forwarded.toggleSource(source.id),
        confirm: (to) => (to === 'on' ? `It puts “${source.label}” in the room, where your friend sees it` : null),
      }),
    ),
    ...(share
      ? [
          {
            ...pcSoundAt('pc_sound_share', 'Share this PC’s sound', 'Your friend hears what your PC plays, without the lobby in it: when you both do, both PCs are heard at once. Pick a screen and tick “Also share system audio”. Start it before you enter VR'),
            // The switch does it for a player; here an agent finds the browser's own capture.
            hidden: true as const,
            kind: 'action' as const,
            button: () => (page.screenControls.pcSoundShared ? 'Stop' : 'Share'),
            run: () => void share(),
          },
        ]
      : []),
    ...(page.screenControls.pcSound
      ? [
          {
            ...pcSoundAt('pc_sound', 'Whose PC is heard', 'Both at once when both share their PC’s sound; else one PC at a time'),
            kind: 'info' as const,
            get: () => page.screenControls.pcSound?.line ?? 'No PC sound is live.',
          },
          {
            ...pcSoundAt('pc_sound_take', 'Make your PC the one heard', 'Your friend then hears your PC, and you no longer hear theirs. Not needed once both share their PC’s sound'),
            kind: 'action' as const,
            button: () => (page.screenControls.pcSound?.take ? 'Take' : 'Yours'),
            run: () => page.screenControls.takePcSound(),
          },
        ]
      : []),
    {
      ...pcSoundAt('pc_sound_detail', 'PC sound in detail', 'Who is heard, what is sent, what arrives and what turns it down: for when a PC is not heard'),
      keywords: 'audio pc computer screen sound hear cannot why not working silent nothing diagnose debug status level build version friend',
      kind: 'info',
      get: () => page.screenControls.pcSoundDetail,
    },
    ...page.screens.all.map(({ id, label }): Setting => {
      const name = label || 'Your screen';
      return {
        ...at(`shared.${id}`, 'Who sees them', `Your friend sees ${name}`, 'screen share shared private show hide stop only me invisible cannot see', page.screens.isHere?.(id) === false ? 'It stands in another room: on brings it here' : 'Off: only you see it'),
        kind: 'toggle',
        get: () => page.screens.prefs(id).shared && page.screens.isHere?.(id) !== false,
        set: () => page.screenControls.control(id, 'share'),
        confirm: (to) => (to === 'on' ? `It shows “${name}” to your friend` : null),
      };
    }),
    {
      ...at('receive_quality', 'Picture', 'Quality of your friend’s screens', `incoming receive ${SHARP}`, 'The most you ask of them: size and frames per second'),
      kind: 'choice',
      options: () => RECEIVE_OPTIONS,
      get: () => page.display.settings.receiveQuality,
      set: (value) => page.display.set('receiveQuality', value),
    },
    {
      ...at('auto_reduce', 'Picture', 'Lower your friend’s screens when slow', 'auto automatic reduce incoming performance laggy stutter fps frame rate', 'Steps their screen down while your frame rate is low'),
      kind: 'toggle',
      get: () => page.display.settings.autoReduce,
      set: (on) => page.display.set('autoReduce', on ? 'on' : 'off'),
    },
    {
      ...at('send_bitrate', 'Picture', 'Quality of the screens you send', `outgoing upload sent ${SHARP}`, 'Higher keeps text sharp for your friend, and needs a faster connection'),
      kind: 'choice',
      options: () => SEND_BITRATE_OPTIONS,
      get: () => page.display.settings.sendBitrate,
      set: (value) => page.display.set('sendBitrate', value),
    },
  ];
}
