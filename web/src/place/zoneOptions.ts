/** Gizmo menu options for entities carrying an `audio_zone` component. */
import type { ThingOption } from '../ui/movable.ts';
import { AUDIO_ZONE_MAX_GAIN, AUDIO_ZONE_PROFILES, type AudioZoneProfile, type WorldEntity, type WorldStore } from '../world/types.ts';

export interface ZoneBypass {
  get(): boolean;
  set(on: boolean): void;
}

const GAIN_STEP = 0.05;

function roundGain(value: number): number {
  const stepped = Math.round(value / GAIN_STEP) * GAIN_STEP;
  return Math.min(AUDIO_ZONE_MAX_GAIN, Math.max(0, Number(stepped.toFixed(2))));
}

function patchZone(store: Pick<WorldStore, 'get' | 'update'>, id: string, patch: { gain?: number; profile?: AudioZoneProfile; mute_mic?: boolean }): void {
  const entity = store.get(id);
  if (!entity?.audio_zone) return;
  store.update(id, { audio_zone: { ...entity.audio_zone, ...patch } });
}

/** Options added to the gizmo menu of a standalone audio zone or a group containing one. */
export function audioZoneOptions(
  store: Pick<WorldStore, 'get' | 'update'>,
  entity: WorldEntity,
  bypass?: ZoneBypass,
): ThingOption[] {
  const zone = entity.audio_zone;
  if (!zone) return [];
  const gain = zone.gain ?? 1;
  const profile: AudioZoneProfile = zone.profile ?? 'normal';
  const options: ThingOption[] = [
    { kind: 'note', id: 'zone-note', label: `Audio zone · ${profile}` },
    {
      kind: 'slider',
      id: 'zone-gain',
      label: 'Zone volume',
      value: gain,
      min: 0,
      max: AUDIO_ZONE_MAX_GAIN,
      step: GAIN_STEP,
      shown: gain === 0 ? 'Muted' : `${Math.round(gain * 100)}%`,
      set: (value) => patchZone(store, entity.id, { gain: roundGain(value) }),
    },
    {
      kind: 'menu',
      id: 'zone-profile',
      label: 'Profile',
      options: AUDIO_ZONE_PROFILES.map((name) => ({
        kind: 'button' as const,
        id: `zone-profile-${name}`,
        label: name,
        on: name === profile,
        press: () => patchZone(store, entity.id, { profile: name }),
      })),
    },
  ];
  options.push({
    kind: 'toggle',
    id: 'zone-mute-mic',
    label: 'Mute mic inside',
    value: zone.mute_mic === true,
    set: (on) => patchZone(store, entity.id, { mute_mic: on }),
  });
  if (bypass) {
    options.push({
      kind: 'toggle',
      id: 'zone-bypass',
      label: 'Bypass zones (me)',
      value: bypass.get(),
      set: (on) => bypass.set(on),
    });
  }
  return options;
}
