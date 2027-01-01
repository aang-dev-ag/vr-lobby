/**
 * The config map: every setting of this player, described once. The config menu (configContent.ts), the
 * quick page of the wrist menu and the agents' `settings_get` / `settings_set` (agentAccess.ts) are all made
 * from this list, so a setting added here is in all three. What there is: docs/CONFIG.md.
 *
 * Every value is text: `on` / `off` for a switch, a number in digits, `run` for an action.
 */

/**
 * The sections of the config menu, in the order of its tabs: what is reached for most often comes first, and
 * what is set once comes last. One word each, and each answers one question. `words`: what else a player
 * may call what is in it, for the search.
 */
export const SECTIONS = [
  { id: 'sound', label: 'Sound', words: 'audio volume hear' },
  { id: 'screens', label: 'Screens', words: 'screen monitor display' },
  { id: 'personas', label: 'Personas', words: 'AI agent agents bot character assistant' },
  { id: 'games', label: 'Assets', words: 'games game play art artwork experiments folders saved kept things we made' },
  { id: 'moving', label: 'Moving', words: 'movement comfort move' },
  { id: 'graphics', label: 'Graphics', words: 'display picture visual quality look' },
  { id: 'room', label: 'Room', words: 'lobby friend' },
  { id: 'setup', label: 'Setup', words: 'advanced technical computer' },
  { id: 'network', label: 'Network', words: 'protocol connection bandwidth speed limits low level fine tuning' },
  { id: 'layout', label: 'Layout', words: 'menu builder arrange customize customise organize organise pages tabs build my own' },
] as const;

export type SectionId = (typeof SECTIONS)[number]['id'];

/**
 * The groups of each section, in the order they stand in. A group that is not named here comes after
 * these, so that nothing new is lost.
 */
export const GROUPS: Readonly<Record<SectionId, readonly string[]>> = {
  sound: ['Your voice', 'What you hear', 'Sound of your screens', 'Announcements', 'Volume of each thing', 'When sound goes wrong'],
  screens: ['Show in the room', 'Who sees them', 'Use them', 'Picture'],
  personas: ['Talking to them', 'Your personas', 'The persona you face', 'Ask first'],
  games: ['Games', 'Art', 'Experiments', 'Table and shelf', 'Folders'],
  moving: ['Where you are', 'Turning', 'Walking', 'Comfort', 'Hands', 'Start over'],
  graphics: ['Overall', 'Sharpness', 'Screens in the room', 'Room detail', 'Slower headsets', 'Start over'],
  room: ['You', 'Look', 'Faces', 'Shared with your friend', 'Ideas', 'Leaving'],
  setup: ['Bridge', 'Helper', 'Advanced'],
  network: ['Large sends to your friend', 'Other traffic to your friend', 'Start over'],
  layout: ['Look', 'Pages', 'On this page', 'Change pages', 'Add to this page', 'Start over'],
};

/** A section's tab and what else it is called, for the search. */
export const sectionWords = (id: SectionId): string => {
  const { label, words } = SECTIONS.find((section) => section.id === id)!;
  return `${label} ${words}`;
};

/** The name of a section's tab. */
export const sectionLabel = (id: SectionId): string => SECTIONS.find((section) => section.id === id)!.label;

/** As the menu has them: by tab, and within a tab by group. What a search finds as well comes in this order. */
export function inMenuOrder(settings: readonly Setting[]): Setting[] {
  const tab = (s: Setting): number => SECTIONS.findIndex((section) => section.id === s.section);
  const group = (s: Setting): number => {
    const at = GROUPS[s.section].indexOf(s.group);
    return at < 0 || s.service !== undefined ? GROUPS[s.section].length : at;
  };
  return settings.map((setting, order) => ({ setting, order })).sort((a, b) => tab(a.setting) - tab(b.setting) || group(a.setting) - group(b.setting) || a.order - b.order).map(({ setting }) => setting);
}

/** The settings of a section by group, the groups in their order. Those that stand beside another are left out. */
export function grouped(settings: readonly Setting[], section: SectionId): Array<[group: string, settings: Setting[]]> {
  const groups = new Map<string, Setting[]>(GROUPS[section].map((group) => [group, []]));
  for (const setting of settings) {
    if (setting.section !== section || setting.hidden || setting.beside !== undefined) continue;
    const group = groups.get(setting.group);
    if (group) group.push(setting);
    else groups.set(setting.group, [setting]);
  }
  return [...groups].filter(([, rows]) => rows.length > 0);
}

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
  /** `secret`: it can be set, and is never shown or told. `check`: why a text is not one it takes, or null. */
  | { kind: 'text'; max: number; secret?: true; check?: (value: string) => string | null; get: () => string; set: (value: string) => void }
  /** `button`: what the button that runs it says. */
  | { kind: 'action'; button: () => string; run: () => void; /** It takes something away for good. */ danger?: true }
  | { kind: 'info'; get: () => string };

export type Setting = Control & {
  /** `<area>.<name>`, the same from one build to the next: agents and scripts name a setting by it. */
  key: string;
  section: SectionId;
  group: string;
  /** Says what it is also where it stands alone, as among what a search found. */
  label: string;
  help?: string;
  /** Other words a player may ask for it by, for the search (search.ts). */
  keywords?: string;
  /** Not in the menu or its search: another setting there does the same. Agents have it by its key. */
  hidden?: true;
  /** In the menu, but not among what a search finds: a line of a list the menu shows, as the things on a page in the menu builder. */
  listed?: true;
  /** The service it is of (services/catalog.ts `ref`), or `speech.<kind>` for the one in use: shown on that service's page. */
  service?: string;
  /**
   * The sub-tab of its tab that it is on. A tab whose settings name more than one has a row of them, and shows
   * those of the one picked with what names none.
   */
  sub?: string;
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
      return value.length > setting.max || /\p{Cc}/u.test(value) ? `it is at most ${setting.max} characters on one line` : (setting.check?.(value) ?? null);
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
