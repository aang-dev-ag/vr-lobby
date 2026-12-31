/** The screens in the room: which are shown, who sees them, streaming quality, and whether the pointer drives them. */
import type { ScreenMenu } from '../../xr/menu/types.ts';
import type { Option, Setting } from '../registry.ts';
import type { DisplayAccess } from './display.ts';

export interface ScreensAccess {
  forwarded: { menu: () => ScreenMenu; toggleMouse: () => void; toggleSource: (id: string) => void };
  screens: { readonly all: ReadonlyArray<{ id: string; label?: string | undefined }>; prefs: (id: string) => { shared: boolean } };
  screenControls: { control: (id: string, what: 'share') => void };
  display: DisplayAccess;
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

export function screenSettings(page: ScreensAccess): Setting[] {
  const menu = page.forwarded.menu();
  const at = (key: string, group: string, label: string, help?: string) => ({ key: `screens.${key}`, section: 'screens' as const, group, label, ...(help ? { help } : {}) });
  return [
    {
      ...at('receive_quality', 'Streaming quality', 'Incoming screen quality', 'Maximum resolution and frame rate requested from your friend'),
      kind: 'choice',
      options: () => RECEIVE_OPTIONS,
      get: () => page.display.settings.receiveQuality,
      set: (value) => page.display.set('receiveQuality', value),
    },
    {
      ...at('auto_reduce', 'Streaming quality', 'Auto-lower if slow', 'Steps down your friend’s screen when your frame rate drops'),
      kind: 'toggle',
      get: () => page.display.settings.autoReduce,
      set: (on) => page.display.set('autoReduce', on ? 'on' : 'off'),
    },
    {
      ...at('send_bitrate', 'Streaming quality', 'Outgoing bitrate', 'Higher bitrates keep text sharp when sharing your screen'),
      kind: 'choice',
      options: () => SEND_BITRATE_OPTIONS,
      get: () => page.display.settings.sendBitrate,
      set: (value) => page.display.set('sendBitrate', value),
    },
    {
      ...at('mouse_control', 'Control', 'Mouse control', 'Your pointer drives the computer behind a forwarded screen'),
      quick: true,
      kind: 'toggle',
      get: () => page.forwarded.menu().mouse,
      set: () => page.forwarded.toggleMouse(),
      confirm: (to) => (to === 'on' ? 'Pointing at a screen then moves your computer’s mouse' : null),
    },
    ...menu.sources.map(
      (source): Setting => ({
        ...at(`show.${source.id}`, 'Screens of your computer', source.label, 'From your lobby bridge'),
        quick: true,
        kind: 'toggle',
        get: () => page.forwarded.menu().sources.some((s) => s.id === source.id && s.state !== 'off'),
        set: () => page.forwarded.toggleSource(source.id),
        confirm: (to) => (to === 'on' ? `It puts “${source.label}” in the room, where your friend sees it` : null),
      }),
    ),
    ...page.screens.all.map(({ id, label }): Setting => {
      const name = label || 'Your screen';
      return {
        ...at(`shared.${id}`, 'Who sees your screens', name, 'Your friend sees it'),
        kind: 'toggle',
        get: () => page.screens.prefs(id).shared,
        set: () => page.screenControls.control(id, 'share'),
        confirm: (to) => (to === 'on' ? `It shows “${name}” to your friend` : null),
      };
    }),
  ];
}
