/**
 * How loud this player has each thing that makes sound, set in its gizmo's menu (ui/movable.ts). It is only
 * what this player hears: nothing of it is told to the friend. A thing is named by its gizmo's key.
 */
import { readStored, writeStored } from '../storedSettings.ts';
import { MAX_VOLUME, soundOptions, type SoundLevel } from '../ui/soundOptions.ts';
import type { ThingOption } from '../ui/thingOption.ts';

const KEY = 'vr-lobby.soundLevels';
/** So that things that are long gone do not fill storage. The oldest set gives way. */
const MAX_KEPT = 200;
export class SoundLevels {
  private kept: Map<string, SoundLevel> | null = null;

  constructor(private readonly storage = { read: () => readStored(KEY), write: (value: string) => writeStored(KEY, value) }) {}

  private all(): Map<string, SoundLevel> {
    if (this.kept) return this.kept;
    this.kept = new Map();
    try {
      for (const [key, volume, muted] of JSON.parse(this.storage.read() || '[]') as Array<[string, number, boolean]>) {
        if (typeof key === 'string' && volume >= 0 && volume <= MAX_VOLUME) this.kept.set(key, { volume, muted: muted === true });
      }
    } catch {
      // Not what was written: everything is as loud as it is made.
    }
    return this.kept;
  }

  get(key: string): SoundLevel {
    return this.all().get(key) ?? { volume: 1, muted: false };
  }

  /** What the thing's loudness is to be multiplied by. Asked every frame of what plays: it makes nothing. */
  gain(key: string): number {
    const level = this.all().get(key);
    return !level ? 1 : level.muted ? 0 : level.volume;
  }

  set(key: string, patch: Partial<SoundLevel>): void {
    const all = this.all();
    const next = { ...this.get(key), ...patch };
    all.delete(key);
    if (next.muted || next.volume !== 1) all.set(key, next);
    if (all.size > MAX_KEPT) all.delete(all.keys().next().value!);
    this.storage.write(JSON.stringify([...all].map(([k, { volume, muted }]) => [k, volume, muted])));
  }

  options(key: string): ThingOption[] {
    return soundOptions(this.get(key), (patch) => this.set(key, patch));
  }
}

export const soundLevels = new SoundLevels();
