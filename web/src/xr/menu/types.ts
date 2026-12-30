/**
 * The wrist menu's vocabulary: its pages, what can be pressed on it, and what it is told about the lobby.
 *
 * The menu is organised by what the player is doing, one page at a time under a row of tabs: Play
 * (choose something to play together), Screens, Room (the place and the two people in it), Agent and
 * Settings. What is needed at any moment (the microphone, talking to the agent) stays at the bottom
 * of every page, and how the connection is doing stays at the top, where it opens the status page.
 */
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
export type TryExample = 'table' | 'bowling' | 'window' | 'clear';
export type AgentConfigKind = 'provider' | 'model' | 'effort';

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
  | `agent_pick:${AgentConfigKind}`
  | 'agent_back'
  | 'pick_page:prev'
  | 'pick_page:next'
  | 'screen_page:prev'
  | 'screen_page:next';

/** Something on the menu that can be pressed. */
export type MenuTarget =
  | MenuNavTarget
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
  | `try:${TryExample}`
  // Screens
  | 'mouse_control'
  | `screen_source:${string}`
  // Room
  | 'ideas'
  | `layout:${SeatLayout}`
  | `background:${string}`
  // Agent
  | 'agent_power'
  | 'agent_target'
  | 'agent_voices'
  | 'agent_voice'
  | 'agent_picture'
  | 'agent_call'
  | 'agent_new'
  | 'agent_personas'
  | 'agent_activity'
  | 'agent_cleanup'
  | 'agent_more'
  | `here_page:${'prev' | 'next'}`
  /** Talk to this one and stay with it, by its `Talkable` key. */
  | `talk_with:${string}`
  /** The window of the persona instance with this conversation key. */
  | `about:${string}`
  | `provider:${string}`
  | `model:${string}`
  | `effort:${string}`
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

export interface AgentMenuConfig {
  providers: ReadonlyArray<{ id: string; name: string; active: boolean }>;
  model?: { current: string; currentLabel: string; options: ReadonlyArray<{ value: string; name: string }> };
  effort?: { current: string; currentLabel: string; options: ReadonlyArray<{ value: string; name: string }> };
  /** Disables model/effort selection while the agent is busy or starting. */
  busy: boolean;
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
  /** Whom the player talks to; pressing it moves on to the next. */
  agentTarget: string;
  /** Calls the body of the agent that is talked to over, with its conversation. */
  callLabel: string;
  /** Starts a new agent, a body in front of the player; null, and then without a button, where none can be started. */
  newLabel: string | null;
  /** Games the player's agent saved in this browser, in the order of their buttons; at most `GAME_SLOTS` are shown. */
  savedGames: ReadonlyArray<{ title: string; running: boolean }>;
  /** Who is in the room, to be talked to; `about`: the conversation whose persona window can be opened. */
  here?: ReadonlyArray<{ key: string; name: string; status: string; talking: boolean; about?: string }>;
  /** Configured ACP provider, model, and effort options. */
  agentConfig?: AgentMenuConfig;
  clipboard: ClipboardMenu;
  screen: ScreenMenu;
  diagnostics: DiagView;
  settings: Readonly<ComfortSettings>;
}
