/** Per-player display quality, distance sharpness, anti-aliasing, and performance options. */
import type { DisplaySettings, QualityPreset } from '../../scene/displaySettings.ts';
import type { Option, Setting } from '../registry.ts';

export interface DisplayAccess {
  readonly settings: Readonly<DisplaySettings>;
  preset(): QualityPreset;
  set(key: string, value: string): void;
  reset(): void;
}

const KEY_NAMES: Partial<Record<keyof DisplaySettings, string>> = {
  eyeResolution: 'eye_resolution',
  distanceSharpness: 'distance_sharpness',
  antiAliasing: 'anti_aliasing',
  screenFilter: 'screen_filter',
  skyQuality: 'sky_quality',
  worldDetail: 'world_detail',
};

function displayChoice(
  display: DisplayAccess,
  key: keyof DisplaySettings,
  group: string,
  label: string,
  values: ReadonlyArray<readonly [value: string, name: string]>,
  help?: string,
): Setting {
  const options: Option[] = values.map(([value, name]) => ({ value, name }));
  return {
    key: `display.${KEY_NAMES[key] ?? key}`,
    section: 'display',
    group,
    label,
    ...(help ? { help } : {}),
    kind: 'choice',
    options: () => options,
    get: () => String(display.settings[key]),
    set: (value) => display.set(key, value),
  };
}

export function displaySettings(display: DisplayAccess): Setting[] {
  const presetOptions: Option[] = [
    { value: 'max', name: 'Max quality' },
    { value: 'quality', name: 'Quality' },
    { value: 'balanced', name: 'Balanced' },
    { value: 'performance', name: 'Performance' },
  ];
  return [
    {
      key: 'display.preset',
      section: 'display',
      group: 'Preset',
      label: 'Quality preset',
      help: 'Sets all display and screen-streaming options together (yours only)',
      kind: 'choice',
      options: () => presetOptions,
      get: () => display.preset(),
      set: (value) => display.set('preset', value),
    },
    displayChoice(
      display,
      'eyeResolution',
      'Resolution & sharpness',
      'Eye resolution',
      [
        ['native', 'Native'],
        ['1.25x', 'Super 1.25×'],
        ['1.5x', 'Super 1.5×'],
        ['2688', '2688 px cap'],
        ['2160', '2160 px cap'],
        ['1728', '1728 px'],
      ],
      'Supersampling or capping WebXR eye width; applies immediately in VR',
    ),
    displayChoice(
      display,
      'distanceSharpness',
      'Resolution & sharpness',
      'Distance sharpness',
      [
        ['high', 'Sharp'],
        ['normal', 'Normal'],
        ['soft', 'Soft'],
      ],
      'Mipmap detail bias for distant windows, labels, and panels',
    ),
    displayChoice(
      display,
      'anisotropy',
      'Resolution & sharpness',
      'Texture filtering',
      [
        ['16', '16×'],
        ['8', '8×'],
        ['4', '4×'],
        ['1', 'Off'],
      ],
      'Anisotropic filtering keeps angled and distant screens and textures sharp',
    ),
    displayChoice(
      display,
      'antiAliasing',
      'Anti-aliasing',
      'Edge smoothing',
      [
        ['high', 'High'],
        ['standard', 'Standard'],
        ['off', 'Low'],
      ],
      'Smooths floor grid lines, panel borders, and cutout 3D textures',
    ),
    displayChoice(
      display,
      'screenFilter',
      'Shared screen display',
      'Screen filter',
      [
        ['rgss', 'Supersampled'],
        ['fast', 'Fast'],
      ],
      '4-tap rotated-grid linear-light filter keeps small text crisp in the eye buffer',
    ),
    {
      key: 'display.screen_sharpness',
      section: 'display',
      group: 'Shared screen display',
      label: 'Screen sharpening',
      help: 'Contrast-adaptive sharpening applied to shared screens',
      kind: 'number',
      min: 0,
      max: 100,
      step: 5,
      unit: '%',
      get: () => display.settings.screenSharpness,
      set: (value) => display.set('screenSharpness', String(value)),
    },
    displayChoice(
      display,
      'skyQuality',
      'Room detail',
      'Sky quality',
      [
        ['live', 'Live shader'],
        ['baked-4k', 'Baked 4K'],
        ['baked-2k', 'Baked 2K'],
        ['baked-1536', 'Baked 1536'],
      ],
      'Live shader keeps animated skies at full sharpness; baked uses a cubemap',
    ),
    displayChoice(
      display,
      'worldDetail',
      'Room detail',
      'World detail',
      [
        ['high', 'High'],
        ['normal', 'Normal'],
        ['low', 'Low'],
      ],
      'Texture resolution cap, label sharpness, and curve detail for new objects',
    ),
    displayChoice(
      display,
      'foveation',
      'Performance options',
      'Fixed foveation',
      [
        ['off', 'Off'],
        ['low', 'Low'],
        ['medium', 'Medium'],
        ['high', 'High'],
      ],
      'Optional edge-resolution reduction for mobile or slower headsets',
    ),
    {
      key: 'display.reset',
      section: 'display',
      group: 'Reset',
      label: 'Display settings',
      help: 'Restores the default quality preset for this device',
      kind: 'action',
      button: () => 'Reset',
      run: () => display.reset(),
    },
  ];
}
