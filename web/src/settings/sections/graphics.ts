/** Graphics: how sharp and smooth this player's own picture is, and what it costs in frame rate (scene/displaySettings.ts). */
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

function choice(
  display: DisplayAccess,
  key: keyof DisplaySettings,
  group: string,
  label: string,
  values: ReadonlyArray<readonly [value: string, name: string]>,
  keywords: string,
  help: string,
): Setting {
  const options: Option[] = values.map(([value, name]) => ({ value, name }));
  return {
    key: `display.${KEY_NAMES[key] ?? key}`,
    section: 'graphics',
    group,
    label,
    keywords,
    help,
    kind: 'choice',
    options: () => options,
    get: () => String(display.settings[key]),
    set: (value) => display.set(key, value),
  };
}

const PRESETS: readonly Option[] = [
  { value: 'max', name: 'Max quality' },
  { value: 'quality', name: 'Quality' },
  { value: 'balanced', name: 'Balanced' },
  { value: 'performance', name: 'Performance' },
];

export function graphicsSettings(display: DisplayAccess): Setting[] {
  return [
    {
      key: 'display.preset',
      section: 'graphics',
      group: 'Overall',
      label: 'Graphics quality',
      keywords: 'preset display picture sharp sharper blurry smooth fps frame rate performance slow laggy stutter',
      help: 'Sets everything here and how sharp screens are sent and received, for you only',
      kind: 'choice',
      options: () => PRESETS,
      get: () => display.preset(),
      set: (value) => display.set('preset', value),
    },
    choice(
      display,
      'eyeResolution',
      'Sharpness',
      'Eye resolution',
      [
        ['native', 'Native'],
        ['1.25x', 'Super 1.25×'],
        ['1.5x', 'Super 1.5×'],
        ['2688', '2688 px cap'],
        ['2160', '2160 px cap'],
        ['1728', '1728 px'],
      ],
      'supersampling render scale pixels blurry sharp sharper headset',
      'How many pixels are drawn for each eye; changes at once in VR',
    ),
    choice(display, 'distanceSharpness', 'Sharpness', 'Sharpness of far things', [['high', 'Sharp'], ['normal', 'Normal'], ['soft', 'Soft']], 'distance mipmap bias windows labels panels text blurry shimmer', 'Windows, labels and panels seen from a distance'),
    choice(display, 'anisotropy', 'Sharpness', 'Sharpness at an angle', [['16', '16×'], ['8', '8×'], ['4', '4×'], ['1', 'Off']], 'texture filtering anisotropic anisotropy slanted blurry', 'Screens and surfaces seen from the side'),
    choice(display, 'antiAliasing', 'Sharpness', 'Edge smoothing', [['high', 'High'], ['standard', 'Standard'], ['off', 'Low']], 'anti-aliasing antialiasing aa msaa jagged jaggies shimmer flicker lines', 'Against jagged lines on the floor grid, panel borders and cut-out things'),
    choice(display, 'screenFilter', 'Screens in the room', 'Screen text filter', [['rgss', 'Supersampled'], ['fast', 'Fast']], 'small text crisp sharp rgss', 'Supersampled keeps small text on a screen crisp'),
    {
      key: 'display.screen_sharpness',
      section: 'graphics',
      group: 'Screens in the room',
      label: 'Screen sharpening',
      keywords: 'sharpen sharper crisp text contrast cas',
      help: 'Makes the picture of a screen crisper; too much looks harsh',
      kind: 'number',
      min: 0,
      max: 100,
      step: 5,
      unit: '%',
      get: () => display.settings.screenSharpness,
      set: (value) => display.set('screenSharpness', String(value)),
    },
    choice(
      display,
      'skyQuality',
      'Room detail',
      'Sky quality',
      [
        ['live', 'Live'],
        ['baked-4k', 'Still, 4K'],
        ['baked-2k', 'Still, 2K'],
        ['baked-1536', 'Still, 1536'],
      ],
      'background backdrop animated moving baked shader',
      'Live keeps a moving sky moving and sharp; a still one costs less',
    ),
    choice(display, 'worldDetail', 'Room detail', 'Detail of things in the room', [['high', 'High'], ['normal', 'Normal'], ['low', 'Low']], 'world objects textures models labels curves', 'For things that come into the room from now on'),
    choice(display, 'foveation', 'Slower headsets', 'Fewer pixels at the edges', [['off', 'Off'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High']], 'fixed foveation foveated performance fps frame rate slow mobile standalone', 'Draws the edge of your view coarser, for more frames per second'),
    {
      key: 'display.reset',
      section: 'graphics',
      group: 'Start over',
      label: 'Reset graphics',
      keywords: 'defaults display restore undo original',
      help: 'Back to what suits this device',
      kind: 'action',
      button: () => 'Reset',
      run: () => display.reset(),
    },
  ];
}
