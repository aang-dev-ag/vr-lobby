/**
 * The wrist menu's vocabulary: its pages, what can be pressed on it, and what it is told about the lobby.
 *
 * The wrist is for what is changed in the middle of things: the Home page (`quick`), whom to talk to (Personas) and
 * what was dictated (Clipboard). Every setting is in the big menu the Home page opens, and found there by saying it (settings/). What is
 * needed at any moment (the microphone, talking to the agent) stays at the bottom of every page, and how the
 * connection is doing stays at the top, where it opens the status page.
 */
import type { QuickAction } from '../../quick/actions.ts';
import type { DiagTab, DiagView } from '../../diag/diagnostics.ts';

/** The pages with a tab, in the order of the tabs. */
export const TAB_PAGES = ['quick', 'agent', 'clipboard'] as const;
/** `status` (connection and performance) has no tab: it is opened from the line at the top. */
export type MenuPage = (typeof TAB_PAGES)[number] | 'status';

/** What can be pulled off the wrist and stood in the room: the menu itself, or one of its pages. */
export type MenuView = 'menu' | MenuPage;

export const VIEW_TITLES: Readonly<Record<MenuView, string>> = {
  menu: 'Wrist menu',
  quick: 'Home',
  agent: 'Personas',
  clipboard: 'Clipboard',
  status: 'Connection & performance',
};

/** Presses the menu answers itself: they only change what it shows. */
export type MenuNavTarget =
  | `tab:${MenuPage}`
  /** A tab of a menu of the player's own, by its place. */
  | `own_tab:${number}`
  /** A sub tab of the one that is open. */
  | `own_sub:${number}`
  /** All settings, on a page of the menu itself. */
  | 'own_settings'
  /** The options of a setting on a page of their own; with no key, back from it. */
  | `own_choose:${string}`
  /** The first of the two presses an action takes (`twice`). */
  | `arm:${string}`
  | `diag_tab:${DiagTab}`
  | `clipboard_tab:${ClipboardTab}`
  | `picture_view:${string}`
  | 'picture_back'
  | 'cfg_page:prev'
  | 'cfg_page:next'
  | 'picture_page:prev'
  | 'picture_page:next'
  | `clipboard_view:${string}`
  | 'clipboard_back'
  | 'clipboard_page:prev'
  | 'clipboard_page:next';

/** Something on the menu that can be pressed. */
export type MenuTarget =
  | MenuNavTarget
  /** On the right wrist (quickMenu.ts): the menu there handles them itself. */
  | `quick:${QuickAction | 'select'}`
  | `pull:${MenuView}`
  // At the bottom of every page.
  | 'mic'
  | 'talk_to_agent'
  | 'dictation_undo'
  | 'dictation_clear'
  // Home: the big menu, the same with its search listening, and a change of one of its settings (`<key>=<value>`).
  | 'config'
  | 'config_search'
  /** A tab of the settings, where all of them open. */
  | `open:${string}`
  | `set:${string}`
  /** A number of the config map, held and pulled along: the menu makes `set:` of it. */
  | `slide:${string}`
  /** The Settings page: `tab:<id>`, `back`, `edit:<key>`, `done`, passed on to the settings (settings/configDoor.ts). */
  | `cfg:${string}`
  // Personas
  | 'agent_picture'
  /** `<verb>:<ids>`, passed on to the personas (persona/roster.ts). */
  | `roster:${string}`
  /** What only the page itself shows: its tab, its ticks, its question. */
  | `roster_ui:${string}`
  /** In the menu editor (editorPage.ts), which handles them itself. */
  | `ed:${string}`
  // Clipboard
  | `clipboard_paste:${string}`
  | `clipboard_delete:${string}`
  | 'clipboard_clear'
  | `picture_attach:${string}`
  | `picture_delete:${string}`
  | `picture_seen:${string}`
  | 'picture_clear'
  // Status
  | 'diag_report'
  | 'diag_audio'
  | 'diag_reset';

/** A setting as the Home page shows it. */
export type QuickSetting = { key: string; label: string } & (
  | { kind: 'toggle'; on: boolean }
  | { kind: 'choice'; value: string; options: ReadonlyArray<{ value: string; name: string }> }
  | { kind: 'action' }
);

/** Where a number stands between its ends, for a slider. */
export interface NumberRange {
  value: number;
  min: number;
  max: number;
  step: number;
}

/** How much of a line a thing takes. */
export type PartWidth = 'full' | 'half' | 'third';

/** One thing on a menu of the player's own. `id`: for the menu editor. */
export type OwnPart = { id: string; width: PartWidth; tall?: true } & (
  | { kind: 'heading'; text: string }
  | { kind: 'space' }
  | { kind: 'mic' }
  | { kind: 'talk' }
  /** All settings, or the search over them. */
  | { kind: 'settings' | 'find'; label: string }
  /** A page of the room's menu: whole where it is alone on a tab, else a button that opens it. */
  | { kind: 'page'; page: Exclude<MenuPage, 'quick'>; label: string; about?: string }
  /** Opens a tab of the settings. `calls`: something there waits for the player. */
  | { kind: 'open'; section: string; label: string; about: string; calls: boolean }
  | { kind: 'setting'; row: SettingRow }
  | { kind: 'list'; label: string; rows: readonly SettingRow[] }
  /** What it stands for is not there now, such as a screen that is off. Only the editor shows it. */
  | { kind: 'missing'; label: string }
);

/** What is on a tab of the player's own menu, or on a sub tab of one. */
export interface OwnPlace {
  id: string;
  label: string;
  parts: readonly OwnPart[];
}

/** A menu of the player's own, as the wrist menu shows it in place of the room's (settings/profileView.ts). */
export interface OwnMenu {
  /** One that has sub tabs has everything on them. */
  tabs: ReadonlyArray<OwnPlace & { tabs?: readonly OwnPlace[] }>;
  /** The bar at the bottom of every tab. */
  dock: readonly OwnPart[];
  /** Why the last change was not made. */
  problem: string;
}

/** A setting as the Settings page shows it: every kind there is. `note`: where a found one is in the menu. */
export type SettingRow =
  | { kind: 'heading'; text: string }
  | ({ key: string; label: string; note?: string } & (
      /** `says`: how it stands, in place of On and Off. */
      | { kind: 'toggle'; on: boolean; says?: string }
      | { kind: 'choice'; value: string; options: ReadonlyArray<{ value: string; name: string }> }
      /** `down`, `up`: what it becomes a step further; null where it ends. */
      | { kind: 'number'; shown: string; down: string | null; up: string | null; range: NumberRange }
      /** `typing`: it is being typed or dictated into. */
      | { kind: 'text'; value: string; typing: boolean }
      /** `twice`: it takes a second press. */
      | { kind: 'action'; button: string; twice?: true }
    ))
  /** `side`: short buttons at its right, each run by its key, as the arrows and the cross of a thing in a list. */
  | { kind: 'info'; label: string; value: string; side?: ReadonlyArray<{ key: string; label: string }> };

/** The whole config menu as the wrist menu shows it (settings/wristSettings.ts). */
export interface SettingsMenu {
  tabs: ReadonlyArray<{ id: string; label: string }>;
  /** The tab whose page is shown; null: the first page, or what a search found. */
  tab: { id: string; label: string } | null;
  /** The sub-tabs of that tab, where it has them, and the one whose settings are shown. */
  subs?: readonly string[];
  sub?: string;
  query: string;
  /** The search is being typed or dictated into. */
  searching: boolean;
  /** Of the page shown: the settings at hand, a tab's, or those found. */
  rows: readonly SettingRow[];
  /** Why the last change was not made, or what a changed setting waits for. */
  problem: string;
}

/** One instance of a persona, or a program that connected by itself and is shown as one. */
export interface RosterInstance {
  id: string;
  name: string;
  /** The persona it is made from: its name, and its id. */
  persona: string;
  of: string;
  state: 'room' | 'away' | 'theirs' | 'visitor';
  /** It stayed in another room than the players are in. */
  elsewhere?: true;
  /** What pressing its name talks to, where this player can choose it. */
  talk?: string;
  talking?: boolean;
  /** What one in the room is doing, and what one put away was about. */
  status?: string;
  about?: string;
  older?: boolean;
  /** Live window state filled in by `personasPage`. */
  paused?: boolean;
  chatOpen?: boolean;
  hasPanel?: boolean;
  /** Why the room did not bring it back by itself. */
  why?: string;
  /** A guest, or the friend's, that is the puppet of a T3 Code thread. */
  thread?: true;
}

/** What can be changed of a persona, each on a tab of its window (persona/view/model.ts `Tab`). */
export const PERSONA_PARTS = ['voice', 'character', 'brain', 'tools', 'allowed', 'room'] as const;
export type PersonaPart = (typeof PERSONA_PARTS)[number];

export interface RosterPersona {
  id: string;
  name: string;
  /** The other player's, which runs on their computer. */
  shared: boolean;
  /** This player can add an instance of it. */
  add: boolean;
  /** Not to be deleted, and only what it runs on and may do is chosen. */
  fixed: boolean;
  /** Number of running instances whose persona was edited since they started. */
  outdatedCount?: number;
  /** What it is set to, in a few words each. */
  set: Readonly<Record<PersonaPart, string>>;
}

export interface Roster {
  instances: readonly RosterInstance[];
  personas: readonly RosterPersona[];
  friend: string | null;
  /** Instances are kept, so they can be deleted. */
  keeps: boolean;
}

/** The screens the player's lobby bridge forwards, and the switch for the mouse on them. */
export interface ScreenMenu {
  /** In words: what is shown, or what is missing. */
  status: string;
  sources: ReadonlyArray<{ id: string; label: string; state: 'off' | 'starting' | 'shown' }>;
  /** The player lets their pointer move the mouse of a forwarded computer. */
  mouse: boolean;
  /** In words: what that switch does for the screen that is shown. */
  mouseStatus: string;
}

/** Where the player's agent stands; the words for it are the menu's. */
export interface AgentState {
  on: boolean;
  /** A pairing is kept, or the helper can fetch one: it can be turned on from here. */
  paired: boolean;
  link: 'off' | 'connecting' | 'connected' | 'unauthorized' | 'unreachable';
  /** Agents that have joined the bridge. */
  count: number;
}

/** One saved dictation shown in the wrist menu's Clipboard page. */
export interface ClipboardEntry {
  readonly id: string;
  readonly text: string;
  readonly where: string;
  readonly at: string;
}

export type ClipboardTab = 'text' | 'pictures';

/** One picture the player took for their agent. */
export interface PictureEntry {
  readonly id: string;
  readonly at: string;
  /** Decoded, to draw; absent until it is. */
  readonly image?: { readonly width: number; readonly height: number } | undefined;
  /** It goes with what the player says or types next. */
  readonly attached: boolean;
  /** Who sent it, for a photo an agent shared; with what it wrote. */
  readonly from?: string;
  readonly note?: string;
  /** Not looked at yet. */
  readonly unseen?: boolean;
}

/** What the Clipboard page knows about the active paste destination and saved history. */
export interface ClipboardMenu {
  target: string | null;
  note: string;
  items: readonly ClipboardEntry[];
}

/** What the menu shows; the app keeps it up to date. */
export interface MenuState {
  /** `paused`: a game on this PC has taken the microphone over. */
  mic: { muted: boolean; paused: boolean };
  friend: { connected: boolean; name: string };
  /** The settings on the Home page, in order. */
  quick: readonly QuickSetting[];
  /**
   * Every setting, for a player who has them in one place (settings/menuLayout.ts): the first page is then
   * Settings, with all of them in its own pages, and there is no other window for them.
   */
  settings?: SettingsMenu | null;
  /** The menu the player made themselves, where that is the one on their wrist. */
  own?: OwnMenu | null;
  talkLabel: string;
  talkStatus: string;
  /** The talk control is held: the player is being listened to. */
  talking: boolean;
  /** The button that shows the agent what the player sees. */
  pictureLabel: string;
  pictureStatus: string;
  /** Every picture taken, the newest first. */
  pictures: readonly PictureEntry[];
  /** Set once something was dictated: the talk row then has Undo and Clear. */
  dictation?: { canUndo: boolean } | null;
  agent: AgentState;
  /** The lists of the Personas page. */
  roster?: Roster;
  clipboard: ClipboardMenu;
  diagnostics: DiagView;
}
