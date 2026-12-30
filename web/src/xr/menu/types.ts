/**
 * The wrist menu's vocabulary: its pages, what can be pressed on it, and what it is told about the lobby.
 *
 * The menu is organised by what the player is doing, one page at a time under a row of tabs: Play
 * (choose something to play together), Screens, Room (the place and the two people in it), Agent and
 * Settings. What is needed at any moment (the microphone, talking to the agent) stays at the bottom
 * of every page, and how the connection is doing stays at the top, where it opens the status page.
 */
import type { QuickAction } from '../../quick/actions.ts';
import type { DiagTab, DiagView } from '../../diag/diagnostics.ts';
import type { ComfortSettings } from '../comfort.ts';

/** The pages with a tab, in the order of the tabs. */
export const TAB_PAGES = ['play', 'screens', 'room', 'agent', 'clipboard', 'bridge', 'settings'] as const;
/** `status` (connection and performance) has no tab: it is opened from the line at the top. */
export type MenuPage = (typeof TAB_PAGES)[number] | 'status';

/** What can be pulled off the wrist and stood in the room: the menu itself, or one of its pages. */
export type MenuView = 'menu' | MenuPage;

export const VIEW_TITLES: Readonly<Record<MenuView, string>> = {
  menu: 'Wrist menu',
  play: 'Play',
  screens: 'Screens',
  room: 'Room',
  agent: 'Personas',
  clipboard: 'Clipboard',
  bridge: 'Bridge',
  settings: 'Settings',
  status: 'Connection & performance',
};

export type SettingsTab = 'moving' | 'comfort' | 'sound';
export type BridgeTab = 'status' | 'configure';
export type SettingsTarget = `setting:${string}:${string}` | 'comfort_recenter' | 'comfort_reset';

/** Presses the menu answers itself: they only change what it shows. */
export type MenuNavTarget =
  | `tab:${MenuPage}`
  | `settings_tab:${SettingsTab}`
  | `diag_tab:${DiagTab}`
  | `bridge_tab:${BridgeTab}`
  | `bridge_pick:${string}`
  | 'bridge_back'
  | 'bridge_page:prev'
  | 'bridge_page:next'
  | `clipboard_tab:${ClipboardTab}`
  | `picture_view:${string}`
  | 'picture_back'
  | 'picture_page:prev'
  | 'picture_page:next'
  | `clipboard_view:${string}`
  | 'clipboard_back'
  | 'clipboard_page:prev'
  | 'clipboard_page:next'
  | 'pick_page:prev'
  | 'pick_page:next'
  | 'screen_page:prev'
  | 'screen_page:next';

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
  // Play
  | 'game_table'
  | 'load_games'
  | `saved_game:${number}`
  // Screens
  | 'mouse_control'
  | `screen_source:${string}`
  // Room
  | 'ideas'
  | `layout:${SeatLayout}`
  | `background:${string}`
  // Personas
  | 'agent_power'
  | 'agent_voices'
  | 'agent_picture'
  /** `<verb>:<ids>`, passed on to the personas (persona/roster.ts). */
  | `roster:${string}`
  /** What only the page itself shows: its tab, its ticks, its question. */
  | `roster_ui:${string}`
  // Bridge
  | 'update_helper'
  | 'bridge_reload'
  | 'assistant_call'
  /** `<key>=<value>`, as the bridge offered them. */
  | `bridge_set:${string}`
  // Clipboard
  | `clipboard_paste:${string}`
  | `clipboard_delete:${string}`
  | 'clipboard_clear'
  | `picture_attach:${string}`
  | `picture_delete:${string}`
  | 'picture_clear'
  // Status
  | 'diag_report'
  | 'diag_audio'
  | 'diag_reset'
  | SettingsTarget;

export type SeatLayout = 'co-watch' | 'conversational';

/** One instance of a persona, or a program that connected by itself and is shown as one. */
export interface RosterInstance {
  id: string;
  name: string;
  /** The persona it is made from. */
  persona: string;
  state: 'room' | 'away' | 'theirs' | 'visitor';
  /** What pressing its name talks to, where this player can choose it. */
  talk?: string;
  talking?: boolean;
  /** What one in the room is doing, and what one put away was about. */
  status?: string;
  about?: string;
  older?: boolean;
  /** Why the room did not bring it back by itself. */
  why?: string;
  /** A guest, or the friend's, that is the puppet of a T3 Code thread. */
  thread?: true;
}

export interface RosterPersona {
  id: string;
  name: string;
  about: string;
  /** The other player's, which runs on their computer. */
  shared: boolean;
  /** This player can add an instance of it. */
  add: boolean;
  /** Not to be edited or deleted. */
  fixed: boolean;
}

export interface Roster {
  instances: readonly RosterInstance[];
  personas: readonly RosterPersona[];
  friend: string | null;
  /** Instances are kept, so they can be deleted; a legacy bridge runs each persona once. */
  keeps: boolean;
  /** This player's default assistant while none of its instances is in the room, to add it from. */
  missing?: RosterPersona;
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

/** A setting of the lobby bridge, and the options it may be changed to. */
export interface BridgeChoice {
  key: string;
  label: string;
  value: string;
  options: ReadonlyArray<{ value: string; name: string }>;
}

/** What the menu has of the player's lobby bridge: its configuration, or (`note`) why there is none. */
export interface BridgeMenu {
  note: string;
  /** The player's default assistant; absent or null where there is none. */
  assistant?: { running: boolean } | null;
  config: { facts: ReadonlyArray<{ label: string; value: string }>; settings: readonly BridgeChoice[]; problem: string } | null;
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
  layout: SeatLayout;
  gameTable: boolean;
  /** A connected bridge can read the players' ideas repository. */
  ideas?: boolean;
  gamesLabel: string;
  gamesStatus: string;
  helperLabel: string;
  helperStatus: string;
  bridge: BridgeMenu;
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
  /** Puppets' voices are heard. Off until the player turns them on. */
  voices: boolean;
  /** Games the player's agent saved in this browser, in the order of their buttons; at most `GAME_SLOTS` are shown. */
  savedGames: ReadonlyArray<{ title: string; running: boolean }>;
  /** The lists of the Personas page. */
  roster?: Roster;
  clipboard: ClipboardMenu;
  screen: ScreenMenu;
  diagnostics: DiagView;
  settings: Readonly<ComfortSettings>;
}
