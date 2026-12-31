/**
 * The config map: every setting of this player, described once. The config menu (configContent.ts), the
 * quick page of the wrist menu and the agents' `settings_get` / `settings_set` (agentAccess.ts) are all made
 * from this list, so a setting added here is in all three. What there is: docs/CONFIG.md.
 *
 * Every value is text: `on` / `off` for a switch, a number in digits, `run` for an action.
 */

/** The sections of the config menu, in the order of its tabs: what two friends reach for first comes first. */
export const SECTIONS = [
  { id: 'together', label: 'Together' },
  { id: 'services', label: 'Services' },
  { id: 'screens', label: 'Screens' },
  { id: 'sound', label: 'Sound & voice' },
  { id: 'comfort', label: 'Comfort' },
  { id: 'display', label: 'Display' },
  { id: 'agents', label: 'Personas' },
  { id: 'pc', label: 'PC & connection' },
] as const;

export type SectionId = (typeof SECTIONS)[number]['id'];

export interface Option {
  value: string;
  name: string;
  /** For what is chosen by how it looks: its colours, and a picture of it once there is one. */
  look?: { swatch: readonly string[]; picture?: HTMLCanvasElement | undefined };
}

export type Control =
  | { kind: 'toggle'; get: () => boolean; set: (on: boolean) => void }
  | { kind: 'choice'; options: () => readonly Option[]; get: () => string; set: (value: string) => void }
  | { kind: 'number'; min: number; max: number; step: number; unit: string; get: () => number; set: (value: number) => void }
  /** `secret`: it can be set, and is never shown or told. */
  | { kind: 'text'; max: number; secret?: true; get: () => string; set: (value: string) => void }
  /** `button`: what the button that runs it says. */
  | { kind: 'action'; button: () => string; run: () => void; /** It takes something away for good. */ danger?: true }
  | { kind: 'info'; get: () => string };

export type Setting = Control & {
  /** `<area>.<name>`, the same from one build to the next: agents and scripts name a setting by it. */
  key: string;
  section: SectionId;
  group: string;
  label: string;
  help?: string;
  /** The service it is of (services/catalog.ts `ref`): shown on that service's page. */
  service?: string;
  /** The key of a setting of the same group that this action stands next to, in one row of the config menu. */
  beside?: string;
  /** Also on the quick page of the wrist menu. */
  quick?: true;
  /**
   * Why an agent's change to `value` waits for the player's own press: it opens up something of theirs
   * (screen, microphone, files, keys, control of the computer), or takes away their way to answer. Null or
   * absent: the agent's change is made at once.
   */
  confirm?: (value: string) => string | null;
};

/** A part of the map. Asked anew each time: screens, sources and agents come and go. */
export type SettingSource = () => readonly Setting[];

export interface Registry {
  list: () => Setting[];
  find: (key: string) => Setting | undefined;
  /** Changes a setting; the reason it did not, or null. */
  write: (key: string, value: string) => string | null;
}

export const ON = 'on';
export const OFF = 'off';

/** The value as text; what is secret says only whether there is one. */
export function readSetting(setting: Setting): string {
  switch (setting.kind) {
    case 'toggle':
      return setting.get() ? ON : OFF;
    case 'number':
      return String(setting.get());
    case 'text':
      return setting.secret ? (setting.get() ? '(set)' : '') : setting.get();
    case 'action':
      return '';
    default:
      return setting.get();
  }
}

/** Why `value` is not one the setting takes, or null. */
export function refusal(setting: Setting, value: string): string | null {
  switch (setting.kind) {
    case 'toggle':
      return value === ON || value === OFF ? null : 'it is a switch: "on" or "off"';
    case 'choice':
      return setting.options().some((o) => o.value === value) ? null : 'that is not one of its options';
    case 'number': {
      const n = Number(value);
      return value.trim() !== '' && Number.isFinite(n) && n >= setting.min && n <= setting.max ? null : `it is a number from ${setting.min} to ${setting.max}`;
    }
    case 'text':
      return value.length > setting.max || /\p{Cc}/u.test(value) ? `it is at most ${setting.max} characters on one line` : null;
    case 'action':
      return value === 'run' ? null : 'it is an action: "run"';
    default:
      return 'it can only be read';
  }
}

function apply(setting: Setting, value: string): void {
  switch (setting.kind) {
    case 'toggle':
      // Many switches are a press that flips, so one that already stands there is left alone.
      if (setting.get() !== (value === ON)) setting.set(value === ON);
      return;
    case 'number':
      return setting.set(Number(value));
    case 'choice':
    case 'text':
      return setting.set(value);
    case 'action':
      return setting.run();
    default:
      return;
  }
}

export function createRegistry(sources: readonly SettingSource[], changed: () => void = () => {}): Registry {
  const list = (): Setting[] => sources.flatMap((source) => source());
  const find = (key: string): Setting | undefined => list().find((s) => s.key === key);
  return {
    list,
    find,
    write(key, value) {
      const setting = find(key);
      if (!setting) return 'there is no such setting';
      const why = refusal(setting, value);
      if (why !== null) return why;
      apply(setting, value);
      changed();
      return null;
    },
  };
}
