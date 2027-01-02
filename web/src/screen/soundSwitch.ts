/**
 * This PC's sound in the gizmo's menu of the player's own screens, under who sees the screen. Turning it on always
 * opens the browser's own list of windows, tabs and screens, in VR too: that is the sound the players share with
 * (the owner's decision, 2027-01-02). What the bridge sends is the business of Settings > Sound, and does not count as on here.
 */
import type { ThingOption } from '../ui/thingOption.ts';
import type { Sharing } from './sharing.ts';

export function soundSwitch(sound: Sharing['sound']): ThingOption[] {
  const on = sound.captured();
  const off = sound.bridged() ? 'Only your bridge’s sound is sent' : 'Only you hear it';
  return [
    // Off is silence: the bridge's sound does not step in for what was picked.
    { kind: 'toggle', id: 'share-sound', label: 'Share sound', value: on, set: (to) => (to ? sound.pick() : sound.set(false)) },
    { kind: 'note', id: 'share-sound-line', label: sound.pickLine() ?? (on ? sound.line() : off) },
    ...(on ? [{ kind: 'button', id: 'share-sound-pick', label: 'Pick something else…', press: sound.pick } as const] : []),
  ];
}
