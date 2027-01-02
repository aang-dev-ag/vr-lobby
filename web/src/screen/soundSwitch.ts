/**
 * This PC's sound in the gizmo's menu of the player's own screens, under who sees the screen: on or off, and the
 * browser's list of windows and tabs to take it from. It is the switch of Settings > Sound (sharing.ts), at hand
 * where the screen is shared.
 */
import type { ThingOption } from '../ui/thingOption.ts';
import type { Sharing } from './sharing.ts';

export function soundSwitch(sound: Sharing['sound']): ThingOption[] {
  const on = sound.on();
  return [
    {
      kind: 'toggle',
      id: 'share-sound',
      label: 'Share sound',
      value: on,
      set: (to) => (to && sound.needsPick() ? sound.pick() : sound.set(to)),
    },
    { kind: 'note', id: 'share-sound-line', label: sound.pickLine() ?? sound.line() },
    { kind: 'button', id: 'share-sound-pick', label: 'Pick a window or tab…', press: sound.pick },
  ];
}
