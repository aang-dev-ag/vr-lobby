/** Moving: getting around, turning and staying comfortable (xr/comfort.ts). */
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
  at: Pick<Setting, 'key' | 'section' | 'group' | 'label' | 'help' | 'keywords'>,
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

export function movingSettings(comfort: ComfortAccess, recentre: () => void): Setting[] {
  const at = (key: string, group: string, label: string, keywords: string, help?: string) => ({ key: `comfort.${key}`, section: 'moving' as const, group, label, keywords, ...(help ? { help } : {}) });
  const choice = (field: ChoiceKey, key: string, group: string, label: string, values: ReadonlyArray<readonly [string, string]>, keywords: string, help?: string): Setting =>
    comfortChoice(comfort, field, at(key, group, label, keywords, help), values);
  return [
    { ...at('recentre', 'Where you are', 'Recentre', 'recenter recalibrate reset view position seat centre center middle lost stuck drifted wrong place facing', 'Back to your seat, at your height'), quick: true, kind: 'action', button: () => 'Recentre', run: recentre },
    {
      ...at('height_cm', 'Where you are', 'Your height', 'tall short low high floor ground sitting standing', 'Raises or lowers your eyes, in centimetres'),
      kind: 'number',
      min: -HEIGHT_MAX_CM,
      max: HEIGHT_MAX_CM,
      step: HEIGHT_STEP_CM,
      unit: 'cm',
      get: () => comfort.settings.heightCm,
      set: (cm) => comfort.choose(`setting:heightCm:${cm}`),
    },
    choice('turn', 'turning', 'Turning', 'How you turn', [['snap', 'Snap'], ['smooth', 'Smooth'], ['off', 'Off']], 'turning rotate spin snap turn smooth turn sick nausea', 'Snap turns you in steps, Smooth steadily'),
    choice('snapDeg', 'snap_angle', 'Turning', 'Snap turn angle', [['15', '15°'], ['30', '30°'], ['45', '45°'], ['90', '90°']], 'degrees step amount bigger smaller rotate', 'How far one snap turns you'),
    choice('turnSpeed', 'turn_speed', 'Turning', 'Smooth turn speed', [['slow', 'Slow'], ['medium', 'Medium'], ['fast', 'Fast']], 'rotate fast faster slow slower'),
    choice('move', 'walking', 'Walking', 'How you walk', [['smooth', 'Smooth'], ['teleport', 'Teleport'], ['off', 'Off']], 'walking move movement locomotion glide travel jump sick nausea', 'Smooth glides, Teleport jumps to where you point'),
    choice('moveSpeed', 'walking_speed', 'Walking', 'Walking speed', [['slow', 'Slow'], ['normal', 'Normal'], ['fast', 'Fast']], 'move fast faster slow slower run'),
    choice('direction', 'forward', 'Walking', 'Walking direction', [['head', 'Where you look'], ['hand', 'Where you point']], 'forward towards head hand controller steer gaze'),
    choice('sticks', 'walking_stick', 'Walking', 'Stick for walking', [['left', 'Left'], ['right', 'Right']], 'thumbstick joystick controller left handed right handed hand swap', 'The other stick turns and scrolls'),
    choice('vignette', 'vignette', 'Comfort', 'Darken edges while moving', [['off', 'Off'], ['light', 'Light'], ['strong', 'Strong']], 'vignette tunnel black border motion sickness nausea sick dizzy queasy feel', 'Narrows your view as you move, against motion sickness'),
    choice('blink', 'blink', 'Comfort', 'Blink on snap turn and teleport', [['off', 'Off'], ['on', 'On']], 'fade flash black blackout motion sickness sick nausea', 'A short fade in place of a sudden jump'),
    choice('space', 'personal_space', 'Comfort', 'Personal space', [['off', 'Off'], ['on', 'On']], 'bubble close near inside distance hide disappear vanish', 'Hides your friend when they stand too close'),
    choice('wristTurn', 'wrist_rotation', 'Hands', 'Twist direction when holding', [['normal', 'Normal'], ['reversed', 'Reversed']], 'wrist rotation rotate object grab hold invert backwards wrong way turn', 'Reversed turns what you hold the other way'),
    { ...at('reset', 'Start over', 'Reset all movement', 'defaults comfort moving restore undo original', 'Turning, walking and comfort as they were at first'), kind: 'action', button: () => 'Reset all', run: () => comfort.choose('comfort_reset') },
  ];
}
