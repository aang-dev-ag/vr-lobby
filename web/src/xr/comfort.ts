/**
 * The player's own settings for getting around and staying comfortable in VR, and the arithmetic
 * behind them. Kept in this browser; nothing of it is sent to anyone. The defaults are how the lobby
 * behaved before there was anything to set.
 */

const CHOICES = {
  turn: ['snap', 'smooth', 'off'],
  snapDeg: ['15', '30', '45', '90'],
  turnSpeed: ['slow', 'medium', 'fast'],
  move: ['smooth', 'teleport', 'off'],
  moveSpeed: ['slow', 'normal', 'fast'],
  direction: ['head', 'hand'],
  /** The stick that walks; the other one turns and scrolls. */
  sticks: ['left', 'right'],
  /** Direction twisting your wrist rotates a held gizmo. */
  wristTurn: ['normal', 'reversed'],
  vignette: ['off', 'light', 'strong'],
  blink: ['off', 'on'],
  space: ['off', 'on'],
  voice: ['50', '100', '150'],
  /** The loudspeaker that announces an update (changes/announcer.ts). */
  announce: ['on', 'off'],
  announceVolume: ['25', '50', '75', '100', '125', '150'],
} as const;

export type ChoiceKey = keyof typeof CHOICES;

export type ComfortSettings = { [K in ChoiceKey]: (typeof CHOICES)[K][number] } & {
  /** How much higher than the seat's eye height the player is put. */
  heightCm: number;
};

export const DEFAULT_COMFORT: Readonly<ComfortSettings> = {
  turn: 'snap',
  snapDeg: '30',
  turnSpeed: 'medium',
  move: 'smooth',
  moveSpeed: 'normal',
  direction: 'head',
  sticks: 'left',
  wristTurn: 'normal',
  vignette: 'off',
  blink: 'off',
  space: 'off',
  voice: '100',
  announce: 'on',
  announceVolume: '100',
  heightCm: 0,
};

export const HEIGHT_STEP_CM = 5;
export const HEIGHT_MAX_CM = 50;

export const TURN_SPEED_RAD_PER_SEC: Record<ComfortSettings['turnSpeed'], number> = {
  slow: Math.PI / 3,
  medium: Math.PI / 2,
  fast: (5 * Math.PI) / 6,
};
export const MOVE_SPEED_MPS: Record<ComfortSettings['moveSpeed'], number> = { slow: 1.2, normal: 2, fast: 3.5 };
export const VIGNETTE_STRENGTH: Record<ComfortSettings['vignette'], number> = { off: 0, light: 0.55, strong: 1 };
/** With personal space on, the friend is not drawn closer to the player than this. */
export const PERSONAL_SPACE_M = 0.6;

const clampHeight = (cm: number): number => Math.max(-HEIGHT_MAX_CM, Math.min(HEIGHT_MAX_CM, Math.round(cm)));

/** What was stored, with the default for anything missing or unknown (an older or a newer build's). */
export function parseComfort(stored: string): ComfortSettings {
  let raw: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(stored);
    if (value && typeof value === 'object') raw = value as Record<string, unknown>;
  } catch {
    // nothing stored yet, or not ours
  }
  const out: Record<string, unknown> = { ...DEFAULT_COMFORT };
  for (const [key, allowed] of Object.entries(CHOICES)) {
    if ((allowed as readonly unknown[]).includes(raw[key])) out[key] = raw[key];
  }
  if (typeof raw.heightCm === 'number' && Number.isFinite(raw.heightCm)) out.heightCm = clampHeight(raw.heightCm);
  return out as ComfortSettings;
}

/** `value` of `key` chosen on the menu; `height` steps `up`, `down` or back to `zero`. Unknown ones change nothing. */
export function changeComfort(settings: Readonly<ComfortSettings>, key: string, value: string): ComfortSettings {
  if (key === 'heightCm') {
    const cm = Number(value);
    return Number.isFinite(cm) ? { ...settings, heightCm: clampHeight(cm) } : { ...settings };
  }
  if (key === 'height') {
    const heightCm = value === 'zero' ? 0 : settings.heightCm + (value === 'up' ? HEIGHT_STEP_CM : -HEIGHT_STEP_CM);
    return { ...settings, heightCm: clampHeight(heightCm) };
  }
  if (!Object.hasOwn(CHOICES, key) || !(CHOICES[key as ChoiceKey] as readonly string[]).includes(value)) return { ...settings };
  return { ...settings, [key]: value };
}

/** The settings as they are now; `choose` takes a press on the menu and keeps what it gives. */
export function comfortStore(
  stored: string,
  apply: (settings: ComfortSettings) => void,
): { readonly settings: ComfortSettings; choose(target: string): void } {
  let settings = parseComfort(stored);
  apply(settings);
  return {
    get settings() {
      return settings;
    },
    choose(target) {
      const [, key, value] = target.split(':');
      settings = target === 'comfort_reset' ? { ...DEFAULT_COMFORT } : changeComfort(settings, key ?? '', value ?? '');
      apply(settings);
    },
  };
}
