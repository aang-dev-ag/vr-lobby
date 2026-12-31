/** The mute button and volume slider that a thing which makes sound has in its gizmo's menu (movable.ts). */
import type { ThingOption } from './thingOption.ts';

/** A quiet thing can be turned up to this. A video element goes to 1 only. */
export const MAX_VOLUME = 2;

export interface SoundLevel {
  volume: number;
  muted: boolean;
}

/** The mute button and the volume slider of one thing. */
export function soundOptions({ volume, muted }: SoundLevel, set: (patch: Partial<SoundLevel>) => void, max = MAX_VOLUME): ThingOption[] {
  return [
    { kind: 'button', id: 'sound-mute', label: muted ? 'Unmute sound' : 'Mute sound', press: () => set({ muted: !muted }) },
    { kind: 'slider', id: 'sound-volume', label: 'Volume (only yours)', value: volume, min: 0, max, step: 0.05, shown: `${Math.round(volume * 100)}%`, set: (v) => set({ volume: v }) },
  ];
}
