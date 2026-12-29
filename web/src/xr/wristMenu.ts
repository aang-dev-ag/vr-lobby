import * as THREE from 'three';
import { EMPTY_VIEW, type DiagTab, type DiagView } from '../diag/diagnostics.ts';
import { BACKDROPS } from '../scene/backdrops.ts';
import { LEVEL_COLORS, diagTargets, type DiagFrame } from './diagDrawer.ts';
import { DEFAULT_COMFORT, type ComfortSettings } from './comfort.ts';
import { drawSettingsDrawer, settingsTargets, type SettingsFrame, type SettingsTab, type SettingsTarget } from './settingsDrawer.ts';
import { drawSavedGames } from './gamesDrawer.ts';
import { drawScreenDrawer, screenDrawerTargets, screenPageOf, type ScreenFrame, type ScreenMenu } from './screenDrawer.ts';
import { drawTryDrawer, tryTargets, type TryTarget } from './tryDrawer.ts';
import type { HandPose, Handedness } from './hands.ts';
import { wristMenuDrawKey } from './wristMenuKey.ts';
import { createCanvasMaterial, createCanvasTexture, setCanvasMaterialHover } from '../ui/canvasMaterial.ts';

/** Width of the menu itself in metres; a drawer adds to it on the right. */
const PANEL_W = 0.3;
const MAIN_W_PX = 960;
const MARGIN_PX = 24;
const GAP_PX = 16;
/** A drawer slides out of the menu's right edge, this wide, as high as the menu. */
const DRAWER_GAP_PX = 16;
const DRAWER_W_PX = 720;
const CANVAS_W = MAIN_W_PX + DRAWER_GAP_PX + DRAWER_W_PX;

/** The strip at the top of the menu that pulls it off the wrist. */
const HANDLE_H_PX = 64;
const CONTROL_TOP_PX = HANDLE_H_PX + 24;
const CONTROL_H_PX = 168;
const HELPER_H_PX = 96;
const TALK_H_PX = 96;
const AGENT_H_PX = 96;
const PICTURE_H_PX = 96;
const TABLE_W_PX = 330;
const DRAWER_BUTTON_H_PX = 104;
const SCREEN_H_PX = 96;
const DIAG_H_PX = 96;
const SETTINGS_H_PX = 96;
const CANVAS_H = CONTROL_TOP_PX + CONTROL_H_PX + HELPER_H_PX + TALK_H_PX + AGENT_H_PX + PICTURE_H_PX + DRAWER_BUTTON_H_PX + SCREEN_H_PX + DIAG_H_PX + SETTINGS_H_PX + 8 * GAP_PX + MARGIN_PX;
const METRES_PER_PX = PANEL_W / MAIN_W_PX;
const TOTAL_W = CANVAS_W * METRES_PER_PX;
const PANEL_H = CANVAS_H * METRES_PER_PX;

/** Inside a drawer: a title, then its buttons. */
const DRAWER_X_PX = MAIN_W_PX + DRAWER_GAP_PX;
const DRAWER_TITLE_PX = 76;
const DRAWER_INNER_W = DRAWER_W_PX - 2 * MARGIN_PX;
const DRAWER_INNER_H = CANVAS_H - DRAWER_TITLE_PX - MARGIN_PX;

const COLUMNS = 4;
const ROWS = 2;
const TILE_W = (DRAWER_INNER_W - (COLUMNS - 1) * GAP_PX) / COLUMNS;
const TILE_H = (DRAWER_INNER_H - (ROWS - 1) * GAP_PX) / ROWS;
const LABEL_PX = 64;

/** The saved games: this many buttons, in rows. */
export const GAME_SLOTS = 6;
const GAME_COLUMNS = 2;
const GAME_ROWS = GAME_SLOTS / GAME_COLUMNS;
const GAME_W = (DRAWER_INNER_W - (GAME_COLUMNS - 1) * GAP_PX) / GAME_COLUMNS;
const GAME_H = (DRAWER_INNER_H - (GAME_ROWS - 1) * GAP_PX) / GAME_ROWS;

/**
 * Cosine between "out of the back of the hand" and "towards the face" at which the menu opens /
 * closes. Where the player looks plays no part.
 */
const OPEN_FACING = 0.8;
const CLOSE_FACING = 0.65;
/**
 * How straight up (cosine) the back of the hand may point. Seen from above, a hand lying palm down on
 * a lap or pointing ahead also has its back to the face, but nobody turned it there.
 */
const OPEN_MAX_UP = 0.9;
const CLOSE_MAX_UP = 0.97;
/** The menu's lower edge floats this far above the hand. */
const PANEL_CLEARANCE = 0.07;
const PANEL_RISE = PANEL_CLEARANCE + PANEL_H / 2;
const OPEN_DWELL_SEC = 0.18;
const FOLLOW_RATE = 14;
/** A drawer takes this long to slide out or in. */
const DRAWER_SLIDE_SEC = 0.16;

/** The drawers of the menu: one at most is out. */
export type MenuDrawer = 'games' | 'backgrounds' | 'agent' | 'screen' | 'diagnostics' | 'settings' | 'try';

/** What can be pulled off the wrist and stood in the room: the menu itself, or one of its drawers. */
export type MenuView = 'menu' | MenuDrawer;

/** Something on the menu that can be pressed. The `drawer:`, `agent_tab:`, `agent_page:`, `screen_page:` `diag_tab:` and `settings_tab:` buttons stay inside the menu. */
export type MenuTarget =
  | 'game_table'
  | 'load_games'
  | 'update_helper'
  | 'talk_to_agent'
  | 'agent_picture'
  | 'dictation_undo'
  | 'dictation_clear'
  | 'agent_voices'
  | 'agent_target'
  | 'agent_chat'
  | 'agent_panel'
  | `drawer:${MenuDrawer}`
  | `pull:${MenuView}`
  | `agent_tab:${AgentConfigTab}`
  | 'agent_page:prev'
  | 'agent_page:next'
  | `provider:${string}`
  | `model:${string}`
  | `effort:${string}`
  | 'mouse_control'
  | 'screen_page:prev'
  | 'screen_page:next'
  | `screen_source:${string}`
  | `diag_tab:${DiagTab}`
  | 'diag_report'
  | 'diag_audio'
  | 'diag_reset'
  | SettingsTarget
  | TryTarget
  | `saved_game:${number}`
  | `background:${string}`;

export type AgentConfigTab = 'provider' | 'model' | 'effort';

export interface AgentMenuConfig {
  providers: ReadonlyArray<{ id: string; name: string; active: boolean }>;
  model?: { current: string; currentLabel: string; options: ReadonlyArray<{ value: string; name: string }> };
  effort?: { current: string; currentLabel: string; options: ReadonlyArray<{ value: string; name: string }> };
  /** Disables model/effort selection while the agent is busy or starting. */
  busy: boolean;
}

export type { ScreenMenu };

/** What the menu shows besides the backgrounds; the app keeps it up to date. */
export interface MenuState {
  gameTable: boolean;
  gamesLabel: string;
  gamesStatus: string;
  helperLabel: string;
  helperStatus: string;
  talkLabel: string;
  talkStatus: string;
  /** The button that shows the agent what the player sees. */
  pictureLabel: string;
  pictureStatus: string;
  /** Set once something was dictated: the talk row then has Undo and Clear. */
  dictation?: { canUndo: boolean } | null;
  /** Puppets' voices are heard. Off until the player turns them on. */
  voices: boolean;
  /** Which agent the player talks to; pressing it moves on to the next. */
  agentTarget: string;
  /** Opens and closes the conversation in the room. */
  chatLabel: string;
  /** Opens and closes the panel the hosted agent wrote; null, and then without a button, while there is no such agent. */
  panelLabel: string | null;
  /** The panel changed while it was closed: a dot on its button. */
  panelUnread: boolean;
  /** Games the player's agent saved in this browser, in the order of their buttons; at most `GAME_SLOTS` are shown. */
  savedGames: ReadonlyArray<{ title: string; running: boolean }>;
  /** Configured ACP provider, model, and effort options for the slide-out Agent drawer. */
  agentConfig?: AgentMenuConfig;
  screen: ScreenMenu;
  diagnostics: DiagView;
  settings: Readonly<ComfortSettings>;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Pixel rectangle of a background picture in its drawer, on the menu's canvas. */
export function tileRect(index: number): Rect {
  return {
    x: DRAWER_X_PX + MARGIN_PX + (index % COLUMNS) * (TILE_W + GAP_PX),
    y: DRAWER_TITLE_PX + Math.floor(index / COLUMNS) * (TILE_H + GAP_PX),
    w: TILE_W,
    h: TILE_H,
  };
}

/** Pixel rectangle of a saved game's button in its drawer, on the menu's canvas. */
export function gameRect(index: number): Rect {
  return {
    x: DRAWER_X_PX + MARGIN_PX + (index % GAME_COLUMNS) * (GAME_W + GAP_PX),
    y: DRAWER_TITLE_PX + Math.floor(index / GAME_COLUMNS) * (GAME_H + GAP_PX),
    w: GAME_W,
    h: GAME_H,
  };
}

const MAIN_INNER_W = MAIN_W_PX - 2 * MARGIN_PX;
const TABLE_RECT: Rect = { x: MARGIN_PX, y: CONTROL_TOP_PX, w: TABLE_W_PX, h: CONTROL_H_PX };
const LOAD_RECT: Rect = { x: MARGIN_PX + TABLE_W_PX + GAP_PX, y: CONTROL_TOP_PX, w: MAIN_INNER_W - TABLE_W_PX - GAP_PX, h: CONTROL_H_PX };
const HELPER_RECT: Rect = { x: MARGIN_PX, y: CONTROL_TOP_PX + CONTROL_H_PX + GAP_PX, w: MAIN_INNER_W, h: HELPER_H_PX };
/** The switch for puppets' voices, at the right of the talk button's row. */
const VOICES_W_PX = 250;
const TALK_RECT: Rect = { x: MARGIN_PX, y: HELPER_RECT.y + HELPER_H_PX + GAP_PX, w: MAIN_INNER_W - VOICES_W_PX - GAP_PX, h: TALK_H_PX };
const VOICES_RECT: Rect = { ...TALK_RECT, x: TALK_RECT.x + TALK_RECT.w + GAP_PX, w: VOICES_W_PX };
/** After a dictation the talk button makes room for Undo and Clear. */
const DICTATION_W_PX = 130;
const NARROW_TALK_RECT: Rect = { ...TALK_RECT, w: TALK_RECT.w - 2 * (DICTATION_W_PX + GAP_PX) };
const UNDO_RECT: Rect = { ...TALK_RECT, x: NARROW_TALK_RECT.x + NARROW_TALK_RECT.w + GAP_PX, w: DICTATION_W_PX };
const CLEAR_RECT: Rect = { ...UNDO_RECT, x: UNDO_RECT.x + DICTATION_W_PX + GAP_PX };
const DRAWER_BUTTON_W = (MAIN_INNER_W - GAP_PX) / 2;
const AGENT_W_PX = (MAIN_INNER_W - GAP_PX) * 0.6;
const PICTURE_RECT: Rect = { x: MARGIN_PX, y: TALK_RECT.y + TALK_H_PX + GAP_PX, w: MAIN_INNER_W, h: PICTURE_H_PX };
const AGENT_RECT: Rect = { x: MARGIN_PX, y: PICTURE_RECT.y + PICTURE_H_PX + GAP_PX, w: AGENT_W_PX, h: AGENT_H_PX };
const CHAT_RECT: Rect = { ...AGENT_RECT, x: MARGIN_PX + AGENT_W_PX + GAP_PX, w: MAIN_INNER_W - AGENT_W_PX - GAP_PX };
/** With a hosted agent its row makes room for a third button. */
const NARROW_W_PX = (MAIN_INNER_W - 2 * GAP_PX) * 0.3;
const NARROW_AGENT_RECT: Rect = { ...AGENT_RECT, w: MAIN_INNER_W - 2 * (NARROW_W_PX + GAP_PX) };
const NARROW_CHAT_RECT: Rect = { ...AGENT_RECT, x: NARROW_AGENT_RECT.x + NARROW_AGENT_RECT.w + GAP_PX, w: NARROW_W_PX };
const PANEL_RECT: Rect = { ...NARROW_CHAT_RECT, x: NARROW_CHAT_RECT.x + NARROW_W_PX + GAP_PX };
const DRAWER_BUTTON_Y = AGENT_RECT.y + AGENT_H_PX + GAP_PX;
const GAMES_BUTTON_RECT: Rect = { x: MARGIN_PX, y: DRAWER_BUTTON_Y, w: DRAWER_BUTTON_W, h: DRAWER_BUTTON_H_PX };
const BACKGROUNDS_BUTTON_RECT: Rect = { ...GAMES_BUTTON_RECT, x: MARGIN_PX + DRAWER_BUTTON_W + GAP_PX };
const SCREEN_RECT: Rect = { x: MARGIN_PX, y: DRAWER_BUTTON_Y + DRAWER_BUTTON_H_PX + GAP_PX, w: MAIN_INNER_W, h: SCREEN_H_PX };
const DIAG_RECT: Rect = { x: MARGIN_PX, y: SCREEN_RECT.y + SCREEN_H_PX + GAP_PX, w: MAIN_INNER_W, h: DIAG_H_PX };
/** Settings and the things to try share the last row. */
const TRY_W_PX = 290;
const SETTINGS_RECT: Rect = { x: MARGIN_PX, y: DIAG_RECT.y + DIAG_H_PX + GAP_PX, w: MAIN_INNER_W - TRY_W_PX - GAP_PX, h: SETTINGS_H_PX };
const TRY_RECT: Rect = { ...SETTINGS_RECT, x: SETTINGS_RECT.x + SETTINGS_RECT.w + GAP_PX, w: TRY_W_PX };
/** With an Agent config drawer available, the row of drawer buttons holds three drawer buttons. */
const TRIPLE_DRAWER_W = (MAIN_INNER_W - 2 * GAP_PX) / 3;
const AGENT_DRAWER_RECT: Rect = { x: MARGIN_PX, y: DRAWER_BUTTON_Y, w: TRIPLE_DRAWER_W, h: DRAWER_BUTTON_H_PX };
const GAMES_TRIPLE_RECT: Rect = { ...AGENT_DRAWER_RECT, x: MARGIN_PX + TRIPLE_DRAWER_W + GAP_PX };
const BACKGROUNDS_TRIPLE_RECT: Rect = { ...AGENT_DRAWER_RECT, x: MARGIN_PX + 2 * (TRIPLE_DRAWER_W + GAP_PX) };

/** Geometry for the slide-out Agent drawer: 3 tabs, paginated list of full-width rows, Prev/Next footer. */
const AGENT_TABS: readonly AgentConfigTab[] = ['provider', 'model', 'effort'];
const AGENT_TAB_Y = DRAWER_TITLE_PX;
const AGENT_TAB_H = 68;
const AGENT_TAB_W = (DRAWER_INNER_W - 2 * GAP_PX) / 3;
const AGENT_LIST_TOP = AGENT_TAB_Y + AGENT_TAB_H + 14;
const AGENT_PAGE_H = 64;
const AGENT_ROWS_PER_PAGE = 5;
const AGENT_ROW_GAP = 10;
const AGENT_ROW_H = Math.floor((CANVAS_H - AGENT_LIST_TOP - AGENT_PAGE_H - 2 * MARGIN_PX - (AGENT_ROWS_PER_PAGE - 1) * AGENT_ROW_GAP) / AGENT_ROWS_PER_PAGE);
const AGENT_PAGE_Y = CANVAS_H - MARGIN_PX - AGENT_PAGE_H;
const AGENT_PAGE_BTN_W = 190;

const agentTabRect = (index: number): Rect => ({
  x: DRAWER_X_PX + MARGIN_PX + index * (AGENT_TAB_W + GAP_PX),
  y: AGENT_TAB_Y,
  w: AGENT_TAB_W,
  h: AGENT_TAB_H,
});
const agentRowRect = (index: number): Rect => ({
  x: DRAWER_X_PX + MARGIN_PX,
  y: AGENT_LIST_TOP + index * (AGENT_ROW_H + AGENT_ROW_GAP),
  w: DRAWER_INNER_W,
  h: AGENT_ROW_H,
});
const AGENT_PREV_RECT: Rect = { x: DRAWER_X_PX + MARGIN_PX, y: AGENT_PAGE_Y, w: AGENT_PAGE_BTN_W, h: AGENT_PAGE_H };
const AGENT_NEXT_RECT: Rect = { x: DRAWER_X_PX + DRAWER_W_PX - MARGIN_PX - AGENT_PAGE_BTN_W, y: AGENT_PAGE_Y, w: AGENT_PAGE_BTN_W, h: AGENT_PAGE_H };

function hasAgentConfig(config: AgentMenuConfig | undefined): boolean {
  return Boolean(config && (config.providers.length > 0 || config.model || config.effort));
}

interface AgentDrawerItem {
  target: MenuTarget;
  label: string;
  selected: boolean;
  disabled: boolean;
}

function agentTabItems(config: AgentMenuConfig | undefined, tab: AgentConfigTab): AgentDrawerItem[] {
  if (!config) return [];
  if (tab === 'provider') {
    return config.providers.map((p) => ({
      target: `provider:${p.id}` as const,
      label: p.name,
      selected: p.active,
      disabled: false,
    }));
  }
  const sel = tab === 'model' ? config.model : config.effort;
  if (!sel) return [];
  return sel.options.map((o) => ({
    target: `${tab}:${o.value}` as const,
    label: o.name,
    selected: o.value === sel.current,
    disabled: config.busy,
  }));
}

function agentDrawerTargets(config: AgentMenuConfig | undefined, tab: AgentConfigTab, page: number): Target[] {
  const out: Target[] = AGENT_TABS.map((t, i) => ({ target: `agent_tab:${t}` as const, rect: agentTabRect(i) }));
  const items = agentTabItems(config, tab);
  const pages = Math.max(1, Math.ceil(items.length / AGENT_ROWS_PER_PAGE));
  const clamped = Math.min(pages - 1, Math.max(0, page));
  const slice = items.slice(clamped * AGENT_ROWS_PER_PAGE, (clamped + 1) * AGENT_ROWS_PER_PAGE);
  slice.forEach((item, i) => {
    if (!item.disabled) out.push({ target: item.target, rect: agentRowRect(i) });
  });
  if (pages > 1) {
    if (clamped > 0) out.push({ target: 'agent_page:prev', rect: AGENT_PREV_RECT });
    if (clamped < pages - 1) out.push({ target: 'agent_page:next', rect: AGENT_NEXT_RECT });
  }
  return out;
}

/** Where the Diagnostics drawer lays itself out. */
const DIAG_FRAME: DiagFrame = {
  x: DRAWER_X_PX + MARGIN_PX,
  w: DRAWER_INNER_W,
  tabY: AGENT_TAB_Y,
  tabH: AGENT_TAB_H,
  listTop: AGENT_LIST_TOP,
  actionY: AGENT_PAGE_Y,
  actionH: AGENT_PAGE_H,
  bottom: CANVAS_H - MARGIN_PX,
};

/** Where the Settings drawer lays itself out. */
const SETTINGS_FRAME: SettingsFrame = {
  x: DRAWER_X_PX + MARGIN_PX,
  w: DRAWER_INNER_W,
  tabY: AGENT_TAB_Y,
  tabH: AGENT_TAB_H,
  listTop: AGENT_LIST_TOP,
  bottom: CANVAS_H - MARGIN_PX,
};

/** Where the Screen drawer lays itself out. */
const SCREEN_FRAME: ScreenFrame = {
  x: DRAWER_X_PX + MARGIN_PX,
  w: DRAWER_INNER_W,
  top: DRAWER_TITLE_PX,
  pageY: AGENT_PAGE_Y,
  prev: AGENT_PREV_RECT,
  next: AGENT_NEXT_RECT,
};

type Target = { target: MenuTarget; rect: Rect };

const HANDLE_RECT: Rect = { x: MARGIN_PX, y: 12, w: MAIN_INNER_W, h: HANDLE_H_PX };
/** A drawer is pulled off by its title. */
const DRAWER_HANDLE_RECT: Rect = { x: DRAWER_X_PX, y: 0, w: DRAWER_W_PX, h: DRAWER_TITLE_PX - 4 };

const MAIN_TARGETS: readonly Target[] = [
  { target: 'pull:menu', rect: HANDLE_RECT },
  { target: 'game_table', rect: TABLE_RECT },
  { target: 'load_games', rect: LOAD_RECT },
  { target: 'update_helper', rect: HELPER_RECT },
  { target: 'talk_to_agent', rect: TALK_RECT },
  { target: 'agent_voices', rect: VOICES_RECT },
  { target: 'agent_picture', rect: PICTURE_RECT },
  { target: 'agent_target', rect: AGENT_RECT },
  { target: 'agent_chat', rect: CHAT_RECT },
  { target: 'drawer:games', rect: GAMES_BUTTON_RECT },
  { target: 'drawer:backgrounds', rect: BACKGROUNDS_BUTTON_RECT },
  { target: 'drawer:screen', rect: SCREEN_RECT },
  { target: 'drawer:diagnostics', rect: DIAG_RECT },
  { target: 'drawer:settings', rect: SETTINGS_RECT },
  { target: 'drawer:try', rect: TRY_RECT },
];
const STATIC_DRAWER_TARGETS: Readonly<Record<'games' | 'backgrounds' | 'try', readonly Target[]>> = {
  try: tryTargets(DRAWER_X_PX + MARGIN_PX, DRAWER_TITLE_PX, DRAWER_INNER_W),
  games: Array.from({ length: GAME_SLOTS }, (_, i) => ({ target: `saved_game:${i}` as const, rect: gameRect(i) })),
  backgrounds: BACKDROPS.map((b, i) => ({ target: `background:${b.id}` as const, rect: tileRect(i) })),
};

/** What can be pressed while `drawer` is out (or none is), with optional panel button and agent drawer config. */
function targets(
  drawer: MenuDrawer | null,
  withPanel: boolean,
  agentConfig?: AgentMenuConfig,
  agentTab: AgentConfigTab = 'provider',
  agentPage = 0,
  screens: ScreenMenu['sources'] = [],
  screenPage = 0,
  withDictation = false,
  diagTab: DiagTab = 'overview',
  settingsTab: SettingsTab = 'moving',
  settings: Readonly<ComfortSettings> = DEFAULT_COMFORT,
): readonly Target[] {
  const showAgentDrawer = hasAgentConfig(agentConfig);
  const main = MAIN_TARGETS.map((t) => {
    if (withPanel && t.target === 'agent_target') return { ...t, rect: NARROW_AGENT_RECT };
    if (withPanel && t.target === 'agent_chat') return { ...t, rect: NARROW_CHAT_RECT };
    if (showAgentDrawer && t.target === 'drawer:games') return { ...t, rect: GAMES_TRIPLE_RECT };
    if (showAgentDrawer && t.target === 'drawer:backgrounds') return { ...t, rect: BACKGROUNDS_TRIPLE_RECT };
    if (withDictation && t.target === 'talk_to_agent') return { ...t, rect: NARROW_TALK_RECT };
    return t;
  });
  if (withDictation) main.push({ target: 'dictation_undo', rect: UNDO_RECT }, { target: 'dictation_clear', rect: CLEAR_RECT });
  if (withPanel) main.push({ target: 'agent_panel', rect: PANEL_RECT });
  if (showAgentDrawer) main.push({ target: 'drawer:agent', rect: AGENT_DRAWER_RECT });
  if (!drawer) return main;
  main.push({ target: `pull:${drawer}`, rect: DRAWER_HANDLE_RECT });
  if (drawer === 'agent') return [...main, ...agentDrawerTargets(agentConfig, agentTab, agentPage)];
  if (drawer === 'screen') return [...main, ...screenDrawerTargets(SCREEN_FRAME, screens, screenPage)];
  if (drawer === 'settings') return [...main, ...settingsTargets(SETTINGS_FRAME, settingsTab, settings)];
  if (drawer === 'diagnostics') return [...main, ...diagTargets(DIAG_FRAME, diagTab)];
  return [...main, ...STATIC_DRAWER_TARGETS[drawer]];
}

/** Where a view lies on the menu's canvas: what a panel pulled off the wrist shows of it. */
export function viewRect(view: MenuView): Rect {
  return view === 'menu'
    ? { x: 0, y: HANDLE_H_PX + 12, w: MAIN_W_PX, h: CANVAS_H - HANDLE_H_PX - 12 }
    : { x: DRAWER_X_PX, y: 0, w: DRAWER_W_PX, h: CANVAS_H };
}

/** Where the menu itself ends, as `u`: right of it is the drawer. */
export const MENU_EDGE_U = MAIN_W_PX / CANVAS_W;

/** Target hit at `u`,`v` (0..1 from the top left of the menu with its drawer's space), or null. */
function targetHitAt(
  u: number, v: number, drawer: MenuDrawer | null = null, withPanel = false, agentConfig?: AgentMenuConfig,
  agentTab: AgentConfigTab = 'provider', agentPage = 0, screens: ScreenMenu['sources'] = [], screenPage = 0,
  withDictation = false, diagTab: DiagTab = 'overview', settingsTab: SettingsTab = 'moving', settings: Readonly<ComfortSettings> = DEFAULT_COMFORT,
): Target | null {
  const px = u * CANVAS_W; const py = v * CANVAS_H;
  return targets(drawer, withPanel, agentConfig, agentTab, agentPage, screens, screenPage, withDictation, diagTab, settingsTab, settings).find(
    ({ rect: r }) => px >= r.x && px < r.x + r.w && py >= r.y && py < r.y + r.h,
  ) ?? null;
}

/** What is at `u`,`v` (0..1 from the top left of the menu with its drawer's space), or null. */
export function targetAt(
  u: number, v: number, drawer: MenuDrawer | null = null, withPanel = false, agentConfig?: AgentMenuConfig,
  agentTab: AgentConfigTab = 'provider', agentPage = 0, screens: ScreenMenu['sources'] = [], screenPage = 0,
  withDictation = false, diagTab: DiagTab = 'overview', settingsTab: SettingsTab = 'moving', settings: Readonly<ComfortSettings> = DEFAULT_COMFORT,
): MenuTarget | null {
  return targetHitAt(u, v, drawer, withPanel, agentConfig, agentTab, agentPage, screens, screenPage, withDictation, diagTab, settingsTab, settings)?.target ?? null;
}

/** Centre of a target as `u`,`v`; null for one that is in a drawer other than `drawer`, or not there. */
export function targetCenter(
  target: MenuTarget, drawer: MenuDrawer | null = null, withPanel = false, agentConfig?: AgentMenuConfig,
  agentTab: AgentConfigTab = 'provider', agentPage = 0, screens: ScreenMenu['sources'] = [], screenPage = 0,
  withDictation = false, diagTab: DiagTab = 'overview', settingsTab: SettingsTab = 'moving', settings: Readonly<ComfortSettings> = DEFAULT_COMFORT,
): { u: number; v: number } | null {
  const r = targets(drawer, withPanel, agentConfig, agentTab, agentPage, screens, screenPage, withDictation, diagTab, settingsTab, settings).find((t) => t.target === target)?.rect;
  return r ? { u: (r.x + r.w / 2) / CANVAS_W, v: (r.y + r.h / 2) / CANVAS_H } : null;
}

/**
 * Direction the back of the hand faces, in the hand's own frame. A tracked wrist joint has +Y out of the
 * back of the hand; a controller grip has +X out of the left palm and into the right one.
 */
export function backOfHand(side: Handedness, hasJoints: boolean, out: THREE.Vector3): THREE.Vector3 {
  return hasJoints ? out.set(0, 1, 0) : out.set(side === 'left' ? -1 : 1, 0, 0);
}

/** Forearm direction (hand towards elbow) in the hand's own frame. */
function forearm(hasJoints: boolean, out: THREE.Vector3): THREE.Vector3 {
  return hasJoints ? out.set(0, 0, 1) : out.set(0, 0.82, 0.57);
}

/**
 * Whether the back of the hand is turned to the face, wherever the player is looking. An open menu
 * tolerates more, so it does not flicker at the edge. Poses are in the tracking frame (+Y up).
 */
export function backTurnedToFace(
  side: Handedness,
  hand: Readonly<HandPose>,
  headPos: Readonly<THREE.Vector3>,
  menuOpen = false,
): boolean {
  const toHead = new THREE.Vector3(
    headPos.x - hand.wristPos[0],
    headPos.y - hand.wristPos[1],
    headPos.z - hand.wristPos[2],
  ).normalize();
  const back = backOfHand(side, hand.joints !== null, new THREE.Vector3()).applyQuaternion(
    new THREE.Quaternion(hand.wristQuat[0], hand.wristQuat[1], hand.wristQuat[2], hand.wristQuat[3]),
  );
  return (
    back.dot(toHead) > (menuOpen ? CLOSE_FACING : OPEN_FACING) && back.y < (menuOpen ? CLOSE_MAX_UP : OPEN_MAX_UP)
  );
}

/**
 * The lobby menu worn on the player's wrists. Turning the back of either hand to the face
 * opens it above that hand, wherever the player is looking, and it stays until the hand turns
 * away again; the other hand points at something on it and pulls the trigger (or pinches).
 *
 * The menu is small: the saved games and the backgrounds are in drawers that slide out of its
 * right edge when their button is pressed, one at a time, and close with the menu.
 *
 * Everything here is in the play-space rig's frame (the raw WebXR tracking frame), so walking
 * and snap-turning carry the menu along.
 */
export class WristMenu {
  readonly object = new THREE.Group();

  private readonly onPress: (target: MenuTarget) => void;
  /** False for the copy that draws a panel standing in the room. */
  private readonly worn: boolean;
  private readonly thumbnails: ReadonlyMap<string, HTMLCanvasElement>;
  private readonly panel: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly canvas = document.createElement('canvas');
  private readonly texture: THREE.CanvasTexture;
  private readonly bands: Record<Handedness, THREE.Mesh>;
  private readonly bandMaterial = new THREE.MeshBasicMaterial({ color: 0x7dd3fc, toneMapped: false });
  private readonly dwell: Record<Handedness, number> = { left: 0, right: 0 };
  private openSide: Handedness | null = null;
  private hovered: MenuTarget | null = null;
  private hoveredRect: Rect | null = null;
  /** The drawer that is out, or sliding in or out. */
  private drawer: MenuDrawer | null = null;
  /** Whether it is wanted out; `drawerOut` follows, 0 (in) to 1 (out). */
  private drawerWanted = false;
  private drawerOut = 0;
  private agentTab: AgentConfigTab = 'provider';
  private agentPage = 0;
  private screenPage = 0;
  private diagTab: DiagTab = 'overview';
  private settingsTab: SettingsTab = 'moving';
  private state: MenuState = {
    gameTable: true,
    gamesLabel: 'Load my games',
    gamesStatus: '',
    helperLabel: 'Update helper',
    helperStatus: '',
    talkLabel: 'Talk to agent',
    talkStatus: '',
    pictureLabel: 'Show agent',
    pictureStatus: '',
    voices: false,
    agentTarget: 'To: any agent',
    chatLabel: 'Conversation',
    panelLabel: null,
    panelUnread: false,
    savedGames: [],
    screen: { status: '', sources: [], mouse: true, mouseStatus: '' },
    diagnostics: EMPTY_VIEW,
    settings: DEFAULT_COMFORT,
  };
  private selectedId: string;
  private drawnKey = '';
  private drawDiag: typeof import('./diagDraw.ts').drawDiagnosticsDrawer | null = null;

  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpMat = new THREE.Matrix4();

  constructor(
    selectedId: string,
    thumbnails: ReadonlyMap<string, HTMLCanvasElement>,
    onPress: (target: MenuTarget) => void,
    worn = true,
  ) {
    this.worn = worn;
    this.selectedId = selectedId;
    this.thumbnails = thumbnails;
    this.onPress = onPress;
    this.canvas.width = CANVAS_W;
    this.canvas.height = CANVAS_H;
    this.texture = createCanvasTexture(this.canvas, 4);
    // The menu itself is centred on the panel's origin; the drawer's space lies to its right.
    const geometry = new THREE.PlaneGeometry(TOTAL_W, PANEL_H);
    geometry.translate((TOTAL_W - PANEL_W) / 2, 0, 0);
    this.panel = new THREE.Mesh(geometry, createCanvasMaterial({ map: this.texture, hoverCanvasSize: [CANVAS_W, CANVAS_H] }));
    // After the agent's panels and captions (18 to 21), which are drawn through everything: the menu is
    // nearer to the eye and has to stay readable in front of them.
    this.panel.renderOrder = 22;
    this.panel.visible = false;

    const bandGeo = new THREE.TorusGeometry(0.031, 0.0035, 8, 32);
    this.bands = { left: new THREE.Mesh(bandGeo, this.bandMaterial), right: new THREE.Mesh(bandGeo, this.bandMaterial) };
    this.bands.left.visible = false;
    this.bands.right.visible = false;
    this.object.add(this.panel, this.bands.left, this.bands.right);
  }

  /** The hand the menu is open on, or null. */
  get side(): Handedness | null {
    return this.openSide;
  }

  setSelected(backdropId: string): void {
    this.selectedId = backdropId;
  }

  setState(state: MenuState): void {
    this.state = state;
  }

  /** The drawer that is out, or null. */
  get openDrawer(): MenuDrawer | null {
    return this.drawerWanted ? this.drawer : null;
  }

  /** Where the middle of the open menu is, in the rig's frame; null while it is closed. */
  get position(): THREE.Vector3 | null {
    return this.openSide ? this.panel.position : null;
  }

  /** What `renderView` paints. */
  get picture(): HTMLCanvasElement {
    return this.canvas;
  }

  /** Where a target is right now in the rig's frame, for automated tests; null while it cannot be pressed. */
  targetPosition(target: MenuTarget): number[] | null {
    const c = targetCenter(target, this.openDrawer, this.state.panelLabel !== null, this.state.agentConfig, this.agentTab, this.agentPage, this.state.screen.sources, this.screenPage, Boolean(this.state.dictation), this.diagTab, this.settingsTab, this.state.settings);
    if (!c || !this.openSide) return null;
    this.panel.updateMatrix();
    return new THREE.Vector3(c.u * TOTAL_W - PANEL_W / 2, (0.5 - c.v) * PANEL_H, 0).applyMatrix4(this.panel.matrix).toArray();
  }

  /** `busy` hands (holding a cartridge, dragging on a screen) never open the menu. */
  update(
    dtSec: number,
    hands: Readonly<Record<Handedness, HandPose | null>>,
    headPos: THREE.Vector3,
    busy: Readonly<Record<Handedness, boolean>>,
  ): void {
    for (const side of ['left', 'right'] as const) {
      const hand = hands[side];
      this.placeBand(side, hand);
      const turned = hand !== null && !busy[side] && backTurnedToFace(side, hand, headPos, this.openSide === side);
      if (this.openSide === side) {
        if (!turned) this.close();
      } else if (!this.openSide && turned) {
        this.dwell[side] += dtSec;
        if (this.dwell[side] >= OPEN_DWELL_SEC) {
          this.openSide = side;
          this.dwell.left = this.dwell.right = 0;
          this.follow(hand!, headPos, 1);
        }
      } else {
        this.dwell[side] = 0;
      }
    }

    const hand = this.openSide ? hands[this.openSide] : null;
    this.panel.visible = hand !== null;
    if (!hand) return;
    this.follow(hand, headPos, 1 - Math.exp(-FOLLOW_RATE * dtSec));
    const slide = dtSec / DRAWER_SLIDE_SEC;
    this.drawerOut = Math.min(1, Math.max(0, this.drawerOut + (this.drawerWanted ? slide : -slide)));
    if (this.drawerOut === 0 && !this.drawerWanted) this.drawer = null;
    this.syncHover();
    this.draw();
  }

  close(): void {
    this.openSide = null;
    this.hovered = null;
    this.hoveredRect = null;
    this.drawer = null;
    this.drawerWanted = false;
    this.drawerOut = 0;
    this.panel.visible = false;
    this.dwell.left = this.dwell.right = 0;
    this.syncHover();
  }

  /** Closes the menu and takes the wrist bands off (hands no longer tracked, VR ended). */
  hide(): void {
    this.close();
    this.bands.left.visible = false;
    this.bands.right.visible = false;
  }

  /** Points `side` at the menu; the distance along the ray when it is on the panel, else null. */
  aim(side: Handedness, origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    if (!this.openSide || side === this.openSide) return null;
    this.hovered = null; this.hoveredRect = null;
    this.panel.updateMatrix();
    this.tmpMat.copy(this.panel.matrix).invert();
    const o = this.tmpPos.copy(origin).applyMatrix4(this.tmpMat);
    const d = this.tmpDir.copy(direction).transformDirection(this.tmpMat);
    if (d.z > -1e-4 || o.z <= 0) { this.syncHover(); return null; }
    const dist = -o.z / d.z;
    const u = (o.x + d.x * dist + PANEL_W / 2) / TOTAL_W;
    const v = 0.5 - (o.y + d.y * dist) / PANEL_H;
    // Right of the menu there is nothing to point at unless a drawer is out.
    if (u < 0 || u > (this.openDrawer ? 1 : MENU_EDGE_U) || v < 0 || v > 1) { this.syncHover(); return null; }
    const hit = targetHitAt(u, v, this.openDrawer, this.state.panelLabel !== null, this.state.agentConfig, this.agentTab, this.agentPage, this.state.screen.sources, this.screenPage, Boolean(this.state.dictation), this.diagTab, this.settingsTab, this.state.settings);
    this.hovered = hit?.target ?? null; this.hoveredRect = hit?.rect ?? null;
    this.syncHover();
    return dist;
  }

  /** The pointing hand lost tracking. */
  clearAim(side: Handedness): void {
    if (side !== this.openSide) { this.hovered = null; this.hoveredRect = null; this.syncHover(); }
  }

  /**
   * For a menu that is not worn: draws `view` as it is now, its drawer all the way out. True when the
   * picture changed.
   */
  renderView(view: MenuView): boolean {
    if (view !== 'menu' && this.drawer !== view) {
      this.drawer = view;
      if (view === 'agent') this.centerAgentPage();
      if (view === 'diagnostics') void this.loadDiagDraw();
    }
    this.drawerWanted = view !== 'menu';
    this.drawerOut = view === 'menu' ? 0 : 1;
    return this.draw(view);
  }

  /** Points at `u`,`v` (0..1 from the top left) of a view that stands on its own; null: off it. */
  pointAtView(view: MenuView, at: { u: number; v: number } | null): void {
    if (!at) {
      this.hovered = null;
      return;
    }
    const r = viewRect(view);
    const u = (r.x + at.u * r.w) / CANVAS_W;
    const v = (r.y + at.v * r.h) / CANVAS_H;
    const hit = targetAt(u, v, view === 'menu' ? null : view, this.state.panelLabel !== null, this.state.agentConfig, this.agentTab, this.agentPage, this.state.screen.sources, this.screenPage, Boolean(this.state.dictation), this.diagTab, this.settingsTab, this.state.settings);
    // What stands in the room is moved by its bar.
    this.hovered = hit?.startsWith('pull:') ? null : hit;
  }

  /** Jumps the Agent drawer page so the currently selected item is visible. */
  private centerAgentPage(): void {
    const items = agentTabItems(this.state.agentConfig, this.agentTab);
    const idx = items.findIndex((item) => item.selected);
    this.agentPage = idx >= 0 ? Math.floor(idx / AGENT_ROWS_PER_PAGE) : 0;
  }

  /** Presses whatever is being pointed at. Drawer/tab/page buttons stay inside the menu. */
  press(): void {
    const target = this.hovered;
    if (!target) return;
    if (target.startsWith('agent_tab:')) {
      this.agentTab = target.slice('agent_tab:'.length) as AgentConfigTab;
      this.centerAgentPage();
      return;
    }
    if (target === 'agent_page:prev') {
      this.agentPage = Math.max(0, this.agentPage - 1);
      return;
    }
    if (target === 'agent_page:next') {
      const count = agentTabItems(this.state.agentConfig, this.agentTab).length;
      const maxPage = Math.max(0, Math.ceil(count / AGENT_ROWS_PER_PAGE) - 1);
      this.agentPage = Math.min(maxPage, this.agentPage + 1);
      return;
    }
    if (target.startsWith('diag_tab:')) {
      this.diagTab = target.slice('diag_tab:'.length) as DiagTab;
      return;
    }
    if (target.startsWith('settings_tab:')) {
      this.settingsTab = target.slice('settings_tab:'.length) as SettingsTab;
      return;
    }
    if (target === 'screen_page:prev' || target === 'screen_page:next') {
      const step = target === 'screen_page:next' ? 1 : -1;
      this.screenPage = screenPageOf(this.state.screen.sources, this.screenPage + step).page;
      return;
    }
    // A menu that stands in the room has no room to slide a drawer out: the app stands that one beside it.
    if (!target.startsWith('drawer:') || !this.worn) return this.onPress(target);
    const drawer = target.slice('drawer:'.length) as MenuDrawer;
    if (this.openDrawer === drawer) {
      this.drawerWanted = false;
    } else {
      // Another drawer that is out is swapped at once; only an opening from nothing slides.
      if (this.drawer !== drawer && this.drawer === null) this.drawerOut = 0;
      this.drawer = drawer;
      if (drawer === 'agent') this.centerAgentPage();
      this.drawerWanted = true;
      if (drawer === 'diagnostics') void this.loadDiagDraw();
    }
  }

  /** Until it is here the drawer shows its title only. */
  private async loadDiagDraw(): Promise<void> {
    try {
      this.drawDiag ??= (await import('./diagDraw.ts')).drawDiagnosticsDrawer;
      this.drawnKey = '';
    } catch (err) {
      console.warn('[vr-lobby] Could not load the diagnostics drawer:', err);
    }
  }

  dispose(): void {
    this.panel.geometry.dispose();
    this.panel.material.dispose();
    this.texture.dispose();
    this.bands.left.geometry.dispose();
    this.bandMaterial.dispose();
  }

  private placeBand(side: Handedness, hand: HandPose | null): void {
    const band = this.bands[side];
    band.visible = hand !== null;
    if (!hand) return;
    const skeleton = hand.joints !== null;
    this.tmpQuat.set(hand.wristQuat[0], hand.wristQuat[1], hand.wristQuat[2], hand.wristQuat[3]);
    forearm(skeleton, this.tmpDir).normalize().applyQuaternion(this.tmpQuat);
    // The torus lies in its own XY plane, so its axis (+Z) goes along the forearm.
    band.quaternion.setFromUnitVectors(this.tmpPos.set(0, 0, 1), this.tmpDir);
    band.position
      .set(hand.wristPos[0], hand.wristPos[1], hand.wristPos[2])
      .addScaledVector(this.tmpDir, skeleton ? 0.02 : 0.075);
  }

  /** Floats the panel above the hand, turned to the head; `t` = 1 snaps, less eases. */
  private follow(hand: HandPose, headPos: THREE.Vector3, t: number): void {
    this.tmpPos.set(hand.wristPos[0], hand.wristPos[1] + PANEL_RISE, hand.wristPos[2]);
    this.panel.position.lerp(this.tmpPos, t);
    // Object3D.lookAt works in world space; this frame is the rig's, so build the turn by hand.
    this.tmpMat.lookAt(headPos, this.panel.position, this.panel.up);
    this.panel.quaternion.setFromRotationMatrix(this.tmpMat);
  }

  private syncHover(): void {
    if (!this.worn) return;
    const r = this.hoveredRect, h = this.hovered;
    if (!h || !r || (h.startsWith('saved_game:') && Number(h.slice(11)) >= this.state.savedGames.length)) return setCanvasMaterialHover(this.panel.material, null);
    if (r.x < DRAWER_X_PX) return setCanvasMaterialHover(this.panel.material, r, 18, 7, 0);
    const out = Math.round(this.drawerOut * 24) / 24;
    if (out <= 0) return setCanvasMaterialHover(this.panel.material, null);
    const dx = -((1 - out) ** 2) * (DRAWER_W_PX + DRAWER_GAP_PX);
    if (h.startsWith('pull:')) return setCanvasMaterialHover(this.panel.material, { x: DRAWER_X_PX + 8 + dx, y: 8, w: DRAWER_W_PX - 16, h: DRAWER_TITLE_PX - 14 }, 0, 0, MAIN_W_PX);
    const tile = h.startsWith('saved_game:') || h.startsWith('background:') || h.startsWith('try:');
    setCanvasMaterialHover(this.panel.material, { x: r.x + dx, y: r.y, w: r.w, h: r.h }, tile ? 18 : 14, tile ? 7 : 6, MAIN_W_PX);
  }

  private drawDrawerContent(ctx: CanvasRenderingContext2D, drawer: MenuDrawer, hovered: MenuTarget | null): void {
    this.panelBackground(ctx, DRAWER_X_PX, DRAWER_W_PX);
    if (drawer === 'games') { const games = this.state.savedGames.slice(0, GAME_SLOTS); this.drawerTitle(ctx, 'Custom games', games.length ? 'press to start or stop' : '', hovered); drawSavedGames(ctx, games, Array.from({ length: GAME_SLOTS }, (_, i) => gameRect(i)), hovered); }
    else if (drawer === 'agent') this.drawAgentConfig(ctx, hovered);
    else if (drawer === 'screen') { this.drawerTitle(ctx, 'Screens', this.state.screen.sources.length ? 'press to show or hide' : '', hovered); drawScreenDrawer(ctx, SCREEN_FRAME, this.state.screen, this.screenPage, hovered); }
    else if (drawer === 'diagnostics') this.drawDiagnostics(ctx, hovered);
    else if (drawer === 'settings') this.drawSettings(ctx, hovered);
    else if (drawer === 'try') { this.drawerTitle(ctx, 'Try things', 'no agent needed', hovered); drawTryDrawer(ctx, STATIC_DRAWER_TARGETS.try, hovered); }
    else this.drawBackgrounds(ctx, hovered);
  }

  /** True when it painted. */
  private draw(onlyView: MenuView | null = null): boolean {
    const drawHovered = onlyView === null && this.worn ? null : this.hovered;
    const key = wristMenuDrawKey({
      worn: this.worn, onlyView, hovered: drawHovered, drawer: this.drawer, drawerWanted: this.drawerWanted, drawerOut: this.drawerOut,
      selectedId: this.selectedId, thumbnailCount: this.thumbnails.size, agentTab: this.agentTab, agentPage: this.agentPage,
      screenPage: this.screenPage, diagTab: this.diagTab, settingsTab: this.settingsTab, hasDiagDraw: this.drawDiag !== null,
      hasAgentConfig: hasAgentConfig(this.state.agentConfig), gameSlots: GAME_SLOTS, state: this.state,
    });
    if (key === this.drawnKey) return false;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return false;
    this.drawnKey = key;
    ctx.textBaseline = 'middle';
    if (onlyView !== null && onlyView !== 'menu') { ctx.clearRect(DRAWER_X_PX, 0, DRAWER_W_PX, CANVAS_H); this.drawDrawerContent(ctx, onlyView, drawHovered); return true; }
    if (onlyView === 'menu') { ctx.clearRect(0, 0, MAIN_W_PX, CANVAS_H); this.panelBackground(ctx, 0, MAIN_W_PX); this.drawControls(ctx, drawHovered); return true; }
    const out = Math.round(this.drawerOut * 24) / 24;
    ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
    if (this.drawer && out > 0) {
      const eased = 1 - (1 - out) * (1 - out);
      ctx.save(); ctx.beginPath(); ctx.rect(MAIN_W_PX - 2, 0, DRAWER_GAP_PX + DRAWER_W_PX + 2, CANVAS_H); ctx.clip();
      ctx.translate(-(1 - eased) * (DRAWER_W_PX + DRAWER_GAP_PX), 0); ctx.globalAlpha = eased;
      this.drawDrawerContent(ctx, this.drawer, drawHovered);
      ctx.restore();
    }
    this.panelBackground(ctx, 0, MAIN_W_PX);
    this.drawControls(ctx, drawHovered);
    this.texture.needsUpdate = true;
    return true;
  }

  private panelBackground(ctx: CanvasRenderingContext2D, x: number, w: number): void {
    ctx.fillStyle = 'rgba(10, 18, 30, 0.94)'; ctx.beginPath(); ctx.roundRect(x + 2, 2, w - 4, CANVAS_H - 4, 36); ctx.fill();
    ctx.strokeStyle = 'rgba(125, 211, 252, 0.55)'; ctx.lineWidth = 3; ctx.stroke();
  }

  private drawerTitle(ctx: CanvasRenderingContext2D, title: string, hint: string, hov: MenuTarget | null): void {
    const y = DRAWER_TITLE_PX / 2 + 4;
    ctx.textAlign = 'left';
    if (this.worn && this.drawer) {
      if (hov === `pull:${this.drawer}`) { ctx.fillStyle = '#24405c'; ctx.fillRect(DRAWER_X_PX + 8, 8, DRAWER_W_PX - 16, DRAWER_TITLE_PX - 14); }
      title = `⠿  ${title}`;
    }
    ctx.fillStyle = '#eaf3fc';
    ctx.font = '600 34px "Segoe UI", system-ui, sans-serif';
    ctx.fillText(title, DRAWER_X_PX + MARGIN_PX + 8, y);
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(186, 212, 238, 0.85)';
    ctx.font = '26px "Segoe UI", system-ui, sans-serif';
    ctx.fillText(hint, DRAWER_X_PX + DRAWER_W_PX - MARGIN_PX - 8, y);
  }

  /** The drawer of backgrounds: a picture each, the one in use outlined. */
  private drawBackgrounds(ctx: CanvasRenderingContext2D, hov: MenuTarget | null): void {
    this.drawerTitle(ctx, 'Background', 'changes for everyone', hov);
    BACKDROPS.forEach((def, i) => {
      const r = tileRect(i);
      const selected = def.id === this.selectedId;
      const hovered = hov === `background:${def.id}`;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(r.x, r.y, r.w, r.h, 18);
      ctx.clip();
      ctx.fillStyle = selected ? '#0c4a6e' : hovered ? '#24405c' : '#152438';
      ctx.fillRect(r.x, r.y, r.w, r.h);
      const picH = r.h - LABEL_PX;
      const thumb = this.thumbnails.get(def.id);
      if (thumb) {
        // Fill the tile without stretching the picture.
        const sw = Math.min(thumb.width, (thumb.height * r.w) / picH);
        ctx.drawImage(thumb, (thumb.width - sw) / 2, 0, sw, thumb.height, r.x, r.y, r.w, picH);
      } else {
        const g = ctx.createLinearGradient(0, r.y, 0, r.y + picH);
        def.swatch.forEach((c, s) => g.addColorStop(s / 2, c));
        ctx.fillStyle = g;
        ctx.fillRect(r.x, r.y, r.w, picH);
      }
      ctx.restore();

      ctx.fillStyle = '#eaf3fc';
      ctx.textAlign = 'center';
      ctx.font = '600 24px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(def.name, r.x + r.w / 2, r.y + r.h - LABEL_PX / 2, r.w - 12);

      if (selected || hovered) {
        ctx.strokeStyle = hovered ? '#ffffff' : '#34d399';
        ctx.lineWidth = 7;
        ctx.beginPath();
        ctx.roundRect(r.x, r.y, r.w, r.h, 18);
        ctx.stroke();
      }
    });
  }

  /** The drawer for switching ACP provider, model, and effort in VR. */
  private drawAgentConfig(ctx: CanvasRenderingContext2D, hov: MenuTarget | null): void {
    const config = this.state.agentConfig;
    const activeProvider = config?.providers.find((p) => p.active)?.name ?? '';
    this.drawerTitle(ctx, 'Agent', activeProvider, hov);
    const tabLabels: Record<AgentConfigTab, string> = { provider: 'Provider', model: 'Model', effort: 'Effort' };
    AGENT_TABS.forEach((tab, i) => {
      const r = agentTabRect(i);
      const selected = this.agentTab === tab;
      const hovered = hov === `agent_tab:${tab}`;
      ctx.beginPath();
      ctx.roundRect(r.x, r.y, r.w, r.h, 14);
      ctx.fillStyle = hovered ? '#24405c' : selected ? '#0c4a6e' : '#152438';
      ctx.fill();
      if (hovered || selected) {
        ctx.strokeStyle = hovered ? '#ffffff' : '#7dd3fc';
        ctx.lineWidth = hovered ? 6 : 3;
        ctx.stroke();
      }
      ctx.textAlign = 'center';
      ctx.fillStyle = '#eaf3fc';
      ctx.font = '600 28px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(tabLabels[tab], r.x + r.w / 2, r.y + r.h / 2, r.w - 16);
    });

    const items = agentTabItems(config, this.agentTab);
    if (items.length === 0) {
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(186, 212, 238, 0.85)';
      ctx.font = '28px "Segoe UI", system-ui, sans-serif';
      const empty = this.agentTab === 'provider'
        ? 'No ACP providers configured'
        : `No ${this.agentTab} options reported`;
      ctx.fillText(empty, DRAWER_X_PX + DRAWER_W_PX / 2, AGENT_LIST_TOP + 160, DRAWER_INNER_W);
      return;
    }

    const pages = Math.max(1, Math.ceil(items.length / AGENT_ROWS_PER_PAGE));
    const page = Math.min(pages - 1, Math.max(0, this.agentPage));
    const slice = items.slice(page * AGENT_ROWS_PER_PAGE, (page + 1) * AGENT_ROWS_PER_PAGE);
    slice.forEach((item, i) => {
      const r = agentRowRect(i);
      const hovered = !item.disabled && hov === item.target;
      ctx.beginPath();
      ctx.roundRect(r.x, r.y, r.w, r.h, 14);
      ctx.fillStyle = hovered ? '#24405c' : item.selected ? '#14532d' : '#152438';
      ctx.globalAlpha = item.disabled && !item.selected ? 0.55 : 1;
      ctx.fill();
      if (hovered || item.selected) {
        ctx.strokeStyle = hovered ? '#ffffff' : '#34d399';
        ctx.lineWidth = hovered ? 6 : 4;
        ctx.stroke();
      }
      ctx.textAlign = 'left';
      ctx.fillStyle = item.selected ? '#bbf7d0' : '#eaf3fc';
      ctx.font = `${item.selected ? '600' : '500'} 27px "Segoe UI", system-ui, sans-serif`;
      ctx.fillText(item.label, r.x + 22, r.y + r.h / 2, r.w - 44);
      ctx.globalAlpha = 1;
    });

    if (pages > 1) {
      const drawPager = (r: Rect, target: 'agent_page:prev' | 'agent_page:next', label: string, enabled: boolean): void => {
        const hovered = enabled && hov === target;
        ctx.beginPath();
        ctx.roundRect(r.x, r.y, r.w, r.h, 14);
        ctx.globalAlpha = enabled ? 1 : 0.35;
        ctx.fillStyle = hovered ? '#24405c' : '#152438';
        ctx.fill();
        if (hovered) {
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 6;
          ctx.stroke();
        }
        ctx.textAlign = 'center';
        ctx.fillStyle = '#eaf3fc';
        ctx.font = '600 26px "Segoe UI", system-ui, sans-serif';
        ctx.fillText(label, r.x + r.w / 2, r.y + r.h / 2, r.w - 16);
        ctx.globalAlpha = 1;
      };
      drawPager(AGENT_PREV_RECT, 'agent_page:prev', '◀ Prev', page > 0);
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(186, 212, 238, 0.9)';
      ctx.font = '600 26px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(`${page + 1} / ${pages}`, DRAWER_X_PX + DRAWER_W_PX / 2, AGENT_PAGE_Y + AGENT_PAGE_H / 2);
      drawPager(AGENT_NEXT_RECT, 'agent_page:next', 'Next ▶', page < pages - 1);
    }
  }

  private drawSettings(ctx: CanvasRenderingContext2D, hov: MenuTarget | null): void {
    this.drawerTitle(ctx, 'Settings', 'only for you, kept here', hov);
    drawSettingsDrawer(ctx, SETTINGS_FRAME, this.settingsTab, this.state.settings, hov);
  }

  private drawDiagnostics(ctx: CanvasRenderingContext2D, hov: MenuTarget | null): void {
    const view = this.state.diagnostics;
    this.drawerTitle(ctx, 'Diagnostics', view.level === 'ok' ? 'all good' : `${view.problems.length} to check`, hov);
    this.drawDiag?.(ctx, DIAG_FRAME, view, this.diagTab, hov);
  }

  /** The game table switch, the button that loads this player's games onto it, the helper's, the agent's, and the two that open the drawers. */
  private drawControls(ctx: CanvasRenderingContext2D, hov: MenuTarget | null): void {
    const { gameTable, gamesLabel, gamesStatus, helperLabel, helperStatus, talkLabel, talkStatus, pictureLabel, pictureStatus, voices, agentTarget, chatLabel, panelLabel, panelUnread, savedGames } = this.state;
    const box = (r: Rect, target: MenuTarget, fill: string): void => {
      const hovered = hov === target;
      ctx.beginPath(); ctx.roundRect(r.x, r.y, r.w, r.h, 18); ctx.fillStyle = hovered ? '#24405c' : fill; ctx.fill();
      if (hovered) { ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 7; ctx.stroke(); }
    };
    const text = (value: string, r: Rect, y: number, font: string, color: string): void => {
      ctx.font = `${font} "Segoe UI", system-ui, sans-serif`;
      ctx.fillStyle = color;
      ctx.fillText(value, r.x + 24, r.y + y, r.w - 48);
    };
    ctx.textAlign = 'left';

    if (this.worn) {
      box(HANDLE_RECT, 'pull:menu', '#0f1d30');
      ctx.textAlign = 'center';
      ctx.font = '600 28px "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = 'rgba(186, 212, 238, 0.95)';
      ctx.fillText('⠿  Pull off your wrist to keep it in the room', HANDLE_RECT.x + HANDLE_RECT.w / 2, HANDLE_RECT.y + HANDLE_RECT.h / 2, HANDLE_RECT.w - 24);
      ctx.textAlign = 'left';
    }

    box(TABLE_RECT, 'game_table', '#152438');
    text('Game table', TABLE_RECT, 50, '600 34px', '#eaf3fc');
    const pillY = TABLE_RECT.y + 92;
    ctx.beginPath();
    ctx.roundRect(TABLE_RECT.x + 24, pillY, 96, 48, 24);
    ctx.fillStyle = gameTable ? '#34d399' : '#475569';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(TABLE_RECT.x + 24 + (gameTable ? 72 : 24), pillY + 24, 19, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.font = '600 28px "Segoe UI", system-ui, sans-serif';
    ctx.fillStyle = 'rgba(186, 212, 238, 0.95)';
    ctx.fillText(gameTable ? 'On' : 'Off', TABLE_RECT.x + 138, pillY + 25);

    box(LOAD_RECT, 'load_games', '#0c4a6e');
    text(gamesLabel, LOAD_RECT, 50, '600 34px', '#eaf3fc');
    text(gamesStatus, LOAD_RECT, 116, '27px', 'rgba(206, 226, 246, 0.95)');

    box(HELPER_RECT, 'update_helper', '#152438');
    const half = HELPER_RECT.w * 0.36;
    text(helperLabel, { ...HELPER_RECT, w: half }, 50, '600 32px', '#eaf3fc');
    const rest = { ...HELPER_RECT, x: HELPER_RECT.x + half, w: HELPER_RECT.w - half };
    text(helperStatus, rest, 50, '27px', 'rgba(206, 226, 246, 0.95)');

    const { dictation } = this.state;
    if (dictation) {
      box(NARROW_TALK_RECT, 'talk_to_agent', '#152438');
      text(talkLabel, NARROW_TALK_RECT, 50, '600 32px', '#eaf3fc');
      box(UNDO_RECT, 'dictation_undo', '#0c4a6e');
      text('Undo', UNDO_RECT, 50, '600 30px', dictation.canUndo ? '#eaf3fc' : 'rgba(186, 212, 238, 0.5)');
      box(CLEAR_RECT, 'dictation_clear', '#0c4a6e');
      text('Clear', CLEAR_RECT, 50, '600 30px', '#eaf3fc');
    } else {
      box(TALK_RECT, 'talk_to_agent', '#152438');
      const talkHalf = TALK_RECT.w * 0.42;
      text(talkLabel, { ...TALK_RECT, w: talkHalf }, 50, '600 32px', '#eaf3fc');
      text(talkStatus, { ...TALK_RECT, x: TALK_RECT.x + talkHalf, w: TALK_RECT.w - talkHalf }, 50, '27px', 'rgba(206, 226, 246, 0.95)');
    }
    box(VOICES_RECT, 'agent_voices', voices ? '#0c4a6e' : '#152438');
    text(voices ? 'Voices: on' : 'Voices: muted', VOICES_RECT, 50, '600 30px', voices ? '#eaf3fc' : 'rgba(186, 212, 238, 0.95)');

    box(PICTURE_RECT, 'agent_picture', '#0c4a6e');
    const pictureHalf = PICTURE_RECT.w * 0.36;
    text(pictureLabel, { ...PICTURE_RECT, w: pictureHalf }, 50, '600 32px', '#eaf3fc');
    text(pictureStatus, { ...PICTURE_RECT, x: PICTURE_RECT.x + pictureHalf, w: PICTURE_RECT.w - pictureHalf }, 50, '27px', 'rgba(206, 226, 246, 0.95)');

    const agentRect = panelLabel === null ? AGENT_RECT : NARROW_AGENT_RECT;
    const chatRect = panelLabel === null ? CHAT_RECT : NARROW_CHAT_RECT;
    const { screen } = this.state;
    box(SCREEN_RECT, 'drawer:screen', this.openDrawer === 'screen' ? '#0c4a6e' : '#152438');
    const screenHalf = SCREEN_RECT.w * 0.36;
    text('Screen & mouse ▸', { ...SCREEN_RECT, w: screenHalf }, 50, '600 32px', '#eaf3fc');
    text(screen.status, { ...SCREEN_RECT, x: SCREEN_RECT.x + screenHalf, w: SCREEN_RECT.w - screenHalf }, 50, '27px', 'rgba(206, 226, 246, 0.95)');

    const { diagnostics } = this.state;
    box(DIAG_RECT, 'drawer:diagnostics', this.openDrawer === 'diagnostics' ? '#0c4a6e' : '#152438');
    ctx.beginPath();
    ctx.arc(DIAG_RECT.x + 36, DIAG_RECT.y + DIAG_H_PX / 2, 11, 0, Math.PI * 2);
    ctx.fillStyle = LEVEL_COLORS[diagnostics.level];
    ctx.fill();
    const diagHalf = DIAG_RECT.w * 0.36;
    text('Diagnostics ▸', { ...DIAG_RECT, x: DIAG_RECT.x + 36, w: diagHalf - 36 }, 50, '600 32px', '#eaf3fc');
    text(diagnostics.summary, { ...DIAG_RECT, x: DIAG_RECT.x + diagHalf, w: DIAG_RECT.w - diagHalf }, 50, '27px', 'rgba(206, 226, 246, 0.95)');

    const { turn, snapDeg, move } = this.state.settings;
    box(SETTINGS_RECT, 'drawer:settings', this.openDrawer === 'settings' ? '#0c4a6e' : '#152438');
    const settingsHalf = SETTINGS_RECT.w * 0.36;
    text('Settings ▸', { ...SETTINGS_RECT, w: settingsHalf }, 50, '600 32px', '#eaf3fc');
    const turning = turn === 'snap' ? `snap ${snapDeg}°` : turn;
    text(`Turn: ${turning} · walk: ${move}`, { ...SETTINGS_RECT, x: SETTINGS_RECT.x + settingsHalf, w: SETTINGS_RECT.w - settingsHalf }, 50, '27px', 'rgba(206, 226, 246, 0.95)');
    box(TRY_RECT, 'drawer:try', this.openDrawer === 'try' ? '#0c4a6e' : '#152438');
    text('Try things ▸', TRY_RECT, 50, '600 32px', '#eaf3fc');

    box(agentRect, 'agent_target', '#152438');
    text(agentTarget, agentRect, 50, '600 32px', '#eaf3fc');
    box(chatRect, 'agent_chat', '#0c4a6e');
    text(chatLabel, chatRect, 50, '600 32px', '#eaf3fc');
    if (panelLabel !== null) {
      box(PANEL_RECT, 'agent_panel', '#0c4a6e');
      text(panelLabel, PANEL_RECT, 50, '600 32px', '#eaf3fc');
      if (panelUnread) {
        ctx.beginPath();
        ctx.arc(PANEL_RECT.x + PANEL_RECT.w - 24, PANEL_RECT.y + 24, 11, 0, Math.PI * 2);
        ctx.fillStyle = '#fbbf24';
        ctx.fill();
      }
    }

    const running = savedGames.filter((g) => g.running).length;
    const showAgentDrawer = hasAgentConfig(this.state.agentConfig);
    const drawerButton = (r: Rect, drawer: MenuDrawer, label: string, status: string): void => {
      const isOut = this.openDrawer === drawer;
      box(r, `drawer:${drawer}`, isOut ? '#0c4a6e' : '#152438');
      const compact = showAgentDrawer;
      const words = { ...r, w: r.w - (compact ? 42 : 56) };
      text(label, words, 36, compact ? '600 26px' : '600 32px', '#eaf3fc');
      text(status, words, 74, compact ? '21px' : '24px', 'rgba(206, 226, 246, 0.95)');
      // An arrow towards the drawer: out when it is closed, back in when it is open.
      const cx = r.x + r.w - (compact ? 26 : 44);
      const cy = r.y + r.h / 2;
      const dir = isOut ? -1 : 1;
      ctx.beginPath();
      ctx.moveTo(cx - 8 * dir, cy - 15);
      ctx.lineTo(cx + 8 * dir, cy);
      ctx.lineTo(cx - 8 * dir, cy + 15);
      ctx.strokeStyle = '#7dd3fc';
      ctx.lineWidth = 5;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();
    };
    if (showAgentDrawer) {
      const activeName = this.state.agentConfig?.providers.find((p) => p.active)?.name ?? this.state.agentConfig?.model?.currentLabel ?? 'select';
      drawerButton(AGENT_DRAWER_RECT, 'agent', 'ACP', activeName);
      drawerButton(
        GAMES_TRIPLE_RECT,
        'games',
        'Games',
        savedGames.length === 0 ? 'none' : running ? `${running} on` : `${savedGames.length}`,
      );
      drawerButton(BACKGROUNDS_TRIPLE_RECT, 'backgrounds', 'Scene', BACKDROPS.find((b) => b.id === this.selectedId)?.name ?? '');
    } else {
      drawerButton(
        GAMES_BUTTON_RECT,
        'games',
        'Custom games',
        savedGames.length === 0 ? 'none saved' : running ? `${running} running` : `${savedGames.length} saved`,
      );
      drawerButton(BACKGROUNDS_BUTTON_RECT, 'backgrounds', 'Background', BACKDROPS.find((b) => b.id === this.selectedId)?.name ?? '');
    }
  }
}
