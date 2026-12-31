/** Getting around and staying comfortable (xr/comfort.ts). */
import { HEIGHT_MAX_CM, HEIGHT_STEP_CM, type ChoiceKey, type ComfortSettings } from '../../xr/comfort.ts';
import type { Option, Setting } from '../registry.ts';

export interface ComfortAccess {
  readonly settings: Readonly<ComfortSettings>;
  choose: (target: string) => void;
}

/** A choice of `xr/comfort.ts`, offered as `values` with these names. */
export function comfortChoice(
  comfort: ComfortAccess,
  field: ChoiceKey,
  at: Pick<Setting, 'key' | 'section' | 'group' | 'label' | 'help'>,
  values: ReadonlyArray<readonly [value: string, name: string]>,
): Setting {
  const options: Option[] = values.map(([value, name]) => ({ value, name }));
  return {
    ...at,
    kind: 'choice',
    options: () => options,
    get: () => comfort.settings[field],
    set: (value) => comfort.choose(`setting:${field}:${value}`),
  };
}

export function comfortSettings(comfort: ComfortAccess, recentre: () => void): Setting[] {
  const choice = (field: ChoiceKey, key: string, group: string, label: string, values: ReadonlyArray<readonly [string, string]>, help?: string): Setting =>
    comfortChoice(comfort, field, { key: `comfort.${key}`, section: 'comfort', group, label, ...(help ? { help } : {}) }, values);
  return [
    choice('turn', 'turning', 'Turning', 'Turning', [['snap', 'Snap'], ['smooth', 'Smooth'], ['off', 'Off']]),
    choice('snapDeg', 'snap_angle', 'Turning', 'Snap angle', [['15', '15°'], ['30', '30°'], ['45', '45°'], ['90', '90°']], 'How far one snap turns you'),
    choice('turnSpeed', 'turn_speed', 'Turning', 'Smooth turning speed', [['slow', 'Slow'], ['medium', 'Medium'], ['fast', 'Fast']]),
    choice('move', 'walking', 'Walking', 'Walking', [['smooth', 'Smooth'], ['teleport', 'Teleport'], ['off', 'Off']]),
    choice('moveSpeed', 'walking_speed', 'Walking', 'Walking speed', [['slow', 'Slow'], ['normal', 'Normal'], ['fast', 'Fast']]),
    choice('direction', 'forward', 'Walking', 'Forward is where you', [['head', 'Look'], ['hand', 'Point']]),
    choice('sticks', 'walking_stick', 'Walking', 'Walking stick', [['left', 'Left'], ['right', 'Right']], 'The other stick turns and scrolls'),
    choice('wristTurn', 'wrist_rotation', 'Holding things', 'Wrist rotation', [['normal', 'Normal'], ['reversed', 'Reversed']], 'Which way a twist turns what you hold'),
    choice('vignette', 'vignette', 'Comfort', 'Vignette while moving', [['off', 'Off'], ['light', 'Light'], ['strong', 'Strong']]),
    choice('blink', 'blink', 'Comfort', 'Blink on snap turn and teleport', [['off', 'Off'], ['on', 'On']]),
    choice('space', 'personal_space', 'Comfort', 'Personal space', [['off', 'Off'], ['on', 'On']], 'Hides your friend when they stand too close'),
    {
      key: 'comfort.height_cm',
      section: 'comfort',
      group: 'Your seat',
      label: 'Your height',
      help: 'Raises or lowers your eyes, in centimetres',
      kind: 'number',
      min: -HEIGHT_MAX_CM,
      max: HEIGHT_MAX_CM,
      step: HEIGHT_STEP_CM,
      unit: 'cm',
      get: () => comfort.settings.heightCm,
      set: (cm) => comfort.choose(`setting:heightCm:${cm}`),
    },
    { key: 'comfort.recentre', section: 'comfort', group: 'Your seat', label: 'Recentre me', help: 'Back to your seat, at your height', quick: true, kind: 'action', button: () => 'Recentre', run: recentre },
    { key: 'comfort.reset', section: 'comfort', group: 'Your seat', label: 'Comfort and movement', help: 'Puts them back as they were at first', kind: 'action', button: () => 'Reset all', run: () => comfort.choose('comfort_reset') },
  ];
}
