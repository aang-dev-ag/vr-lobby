/** Where everything of the wrist menu is: each page as a list of widgets (widgets.ts). Pure functions. */
import type { DiagTab } from '../../diag/diagnostics.ts';
import { BACKDROPS } from '../../scene/backdrops.ts';
import type { ComfortSettings } from '../comfort.ts';
import { bridgePage, type BridgeUi } from './bridgePage.ts';
import { BODY_BOTTOM, BODY_Y, GAP, INNER_W, MENU_H, MENU_W, PAD, PAGE_H, PAGE_Y, TITLE_H, button, cell, clampPage, heading, note, pageCount, pager, row } from './cells.ts';
import { ROSTER_UI, rosterPage, type RosterUi } from './rosterPage.ts';
import { clipboardHint, clipboardPage, type ClipboardUi } from './clipboardPage.ts';
import {
  TAB_PAGES,
  VIEW_TITLES,
  type MenuPage,
  type MenuState,
  type MenuTarget,
  type MenuView,
  type SettingsTab,
} from './types.ts';
import type { IconName, Rect, Widget } from './widgets.ts';


const HEADER_Y = 16;
const HEADER_H = 72;
const TABS_Y = 100;
const TABS_H = 104;
const DOCK_Y = 1056;
const DOCK_H = 112;

/** Buttons for games the agent saved. */
export const GAME_SLOTS = 6;
export const SCREENS_PER_PAGE = 5;

export { MENU_H, MENU_W, pageCount };

const TAB_ICONS: Readonly<Record<(typeof TAB_PAGES)[number], IconName>> = { play: 'play', screens: 'screens', room: 'room', agent: 'agent', clipboard: 'clipboard', bridge: 'bridge', settings: 'settings' };

const DIAG_TABS: ReadonlyArray<{ id: DiagTab; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'network', label: 'Network' },
  { id: 'voice', label: 'Voice' },
  { id: 'history', label: 'History' },
  { id: 'fix', label: 'Fix' },
];
/** The buttons of the status page's last tab. */
const DIAG_ACTIONS: ReadonlyArray<{ target: MenuTarget; label: string }> = [
  { target: 'diag_audio', label: 'Restart sound' },
  { target: 'diag_report', label: 'Copy report' },
  { target: 'diag_reset', label: 'Reset graphs' },
];

/** What the menu itself keeps: which page it shows and where it is within it. */
export interface MenuUi extends BridgeUi, ClipboardUi {
  page: MenuPage;
  settingsTab: SettingsTab;
  diagTab: DiagTab;
  screenPage: number;
  roster: RosterUi;
}

export const INITIAL_UI: Readonly<MenuUi> = { page: 'play', settingsTab: 'moving', diagTab: 'overview', screenPage: 0, roster: ROSTER_UI, clipboardTab: 'text', clipboardPage: 0, clipboardView: null, picturePage: 0, pictureView: null, bridgeTab: 'status', bridgePick: null, bridgePage: 0 };

export interface LayoutOptions {
  /** Worn on the wrist: what can be pulled off has a grip. */
  worn: boolean;
  /** The drawing of the status page has arrived. */
  diagReady: boolean;
}

/** Where a view lies on the menu's canvas: what a panel pulled off the wrist shows of it. */
export function viewRect(view: MenuView): Rect {
  return view === 'menu' ? { x: 0, y: 0, w: MENU_W, h: MENU_H } : { x: 0, y: PAGE_Y - 8, w: MENU_W, h: PAGE_H + 16 };
}

function playPage(state: MenuState): Widget[] {
  const y = BODY_Y;
  const out: Widget[] = [
    { kind: 'toggle', rect: row(y, 88), target: 'game_table', label: 'Game table', status: state.gameTable ? 'In the room for both of you' : 'Put away for both of you', on: state.gameTable },
    button(row(y + 100, 96), 'load_games', state.gamesLabel, { status: state.gamesStatus, tone: 'main' }),
    heading(y + 208, 'Games your personas saved'),
  ];
  const saved = state.savedGames.slice(0, GAME_SLOTS);
  if (saved.length === 0) out.push(note(y + 316, 'None yet: ask a persona to save one'));
  saved.forEach((game, i) => {
    const r = cell(i % 3, 3, y + 246 + Math.floor(i / 3) * 90, 80);
    out.push(button(r, `saved_game:${i}`, game.title, { status: game.running ? 'Running: press to stop' : 'Press to start', tone: game.running ? 'on' : 'plain', center: true }));
  });
  out.push(heading(y + 432, 'Try without a persona'));
  const tries = [['table', 'Table, ball & tower'], ['bowling', 'Bowling'], ['window', 'Example window'], ['clear', 'Remove the examples']] as const;
  tries.forEach(([id, label], i) => out.push(button(cell(i % 2, 2, y + 470 + Math.floor(i / 2) * 94, 84), `try:${id}`, label, { center: true })));
  return out;
}

function screensPage(state: MenuState, ui: MenuUi): Widget[] {
  const { screen } = state;
  const y = BODY_Y;
  const out: Widget[] = [{ kind: 'toggle', rect: row(y, 100), target: 'mouse_control', label: 'Mouse control', status: screen.mouseStatus, on: screen.mouse }];
  const listY = y + 116;
  if (screen.sources.length === 0) out.push(note(listY + 180, screen.status));
  const page = clampPage(ui.screenPage, screen.sources.length, SCREENS_PER_PAGE);
  screen.sources.slice(page * SCREENS_PER_PAGE, (page + 1) * SCREENS_PER_PAGE).forEach((source, i) => {
    const status = source.state === 'off' ? 'Press to show' : source.state === 'shown' ? 'Shown: press to hide' : 'Starting…';
    out.push(button(row(listY + i * 90, 80), `screen_source:${source.id}`, source.label, { status, tone: source.state === 'off' ? 'plain' : 'on' }));
  });
  pager(out, listY + SCREENS_PER_PAGE * 90, page, pageCount(screen.sources.length, SCREENS_PER_PAGE), 'screen_page:prev', 'screen_page:next');
  out.push(note(BODY_BOTTOM - 76, 'To share a window of this PC, press Share Steam Window'));
  out.push(note(BODY_BOTTOM - 40, 'on the web page, or in SteamVR’s Desktop View.'));
  return out;
}

function roomPage(state: MenuState, selectedBackdrop: string): Widget[] {
  const y = BODY_Y;
  const out: Widget[] = [
    heading(y, 'Where you sit'),
    ...([['co-watch', 'Side by side'], ['conversational', 'Face to face']] as const).map(
      ([id, label], i): Widget => ({ kind: 'choice', rect: cell(i, 2, y + 38, 76), target: `layout:${id}`, label, selected: state.layout === id }),
    ),
    heading(y + 132, 'Background (changes for both of you)'),
  ];
  BACKDROPS.forEach((def, i) => {
    const r = cell(i % 4, 4, y + 170 + Math.floor(i / 4) * 162, 150);
    out.push({ kind: 'tile', rect: r, target: `background:${def.id}`, label: def.name, selected: def.id === selectedBackdrop, picture: def.id, swatch: def.swatch });
  });
  out.push(heading(y + 502, `${state.friend.connected ? `${state.friend.name}’s` : 'Your friend’s'} voice`));
  (['50', '100', '150'] as const).forEach((v, i) => {
    out.push({ kind: 'choice', rect: cell(i, 3, y + 540, 76), target: `setting:voice:${v}`, label: `${v}%`, selected: state.settings.voice === v });
  });
  const last = state.ideas ? 3 : 2;
  out.push(button(cell(0, last, y + 634, 92), 'comfort_recenter', 'Recentre me', { status: 'Back to your seat', center: true }));
  out.push({ kind: 'toggle', rect: cell(1, last, y + 634, 92), target: 'agent_voices', label: 'Persona voices', status: state.voices ? 'You hear them' : 'Muted', on: state.voices });
  if (state.ideas) out.push(button(cell(2, 3, y + 634, 92), 'ideas', 'Ideas', { status: 'Read them together', center: true }));
  return out;
}

interface SettingRow {
  label: string;
  choices: ReadonlyArray<{ target: MenuTarget; label: string; selected: boolean }>;
}

function settingRows(tab: SettingsTab, s: Readonly<ComfortSettings>): SettingRow[] {
  const choice = (key: keyof ComfortSettings, label: string, options: ReadonlyArray<readonly [string, string]>): SettingRow => ({
    label,
    choices: options.map(([value, text]) => ({ target: `setting:${key}:${value}`, label: text, selected: s[key] === value })),
  });
  if (tab === 'moving') {
    return [
      choice('turn', 'Turning', [['snap', 'Snap'], ['smooth', 'Smooth'], ['off', 'Off']]),
      s.turn === 'smooth'
        ? choice('turnSpeed', 'Turning speed', [['slow', 'Slow'], ['medium', 'Medium'], ['fast', 'Fast']])
        : choice('snapDeg', 'Snap angle', [['15', '15°'], ['30', '30°'], ['45', '45°'], ['90', '90°']]),
      choice('move', 'Walking', [['smooth', 'Smooth'], ['teleport', 'Teleport'], ['off', 'Off']]),
      choice('moveSpeed', 'Walking speed', [['slow', 'Slow'], ['normal', 'Normal'], ['fast', 'Fast']]),
      choice('direction', 'Forward is where you', [['head', 'Look'], ['hand', 'Point']]),
      choice('sticks', 'Walking stick', [['left', 'Left'], ['right', 'Right']]),
      choice('wristTurn', 'Wrist rotation', [['normal', 'Normal'], ['reversed', 'Reversed']]),
    ];
  }
  if (tab === 'sound') {
    return [
      choice('announce', 'Announce lobby updates aloud', [['on', 'On'], ['off', 'Off']]),
      choice('announceVolume', 'Announcement volume', ['25', '50', '75', '100', '125', '150'].map((v) => [v, `${v}%`] as const)),
    ];
  }
  const height = s.heightCm === 0 ? 'Seat height' : `${s.heightCm > 0 ? '+' : ''}${s.heightCm} cm`;
  return [
    choice('vignette', 'Vignette while moving', [['off', 'Off'], ['light', 'Light'], ['strong', 'Strong']]),
    choice('blink', 'Blink on snap turn and teleport', [['off', 'Off'], ['on', 'On']]),
    {
      label: 'Your height',
      choices: [
        { target: 'setting:height:down', label: 'Lower', selected: false },
        { target: 'setting:height:zero', label: height, selected: s.heightCm === 0 },
        { target: 'setting:height:up', label: 'Higher', selected: false },
      ],
    },
    choice('space', 'Personal space (hides a close friend)', [['off', 'Off'], ['on', 'On']]),
    { label: '', choices: [{ target: 'comfort_reset', label: 'Reset all settings', selected: false }] },
  ];
}

function settingsPage(state: MenuState, ui: MenuUi): Widget[] {
  const y = BODY_Y;
  const tabs = [['moving', 'Moving'], ['comfort', 'Comfort'], ['sound', 'Sound']] as const;
  const out: Widget[] = tabs.map(([id, label], i): Widget => ({ kind: 'choice', rect: cell(i, 3, y, 72), target: `settings_tab:${id}`, label, selected: ui.settingsTab === id }));
  const rows = settingRows(ui.settingsTab, state.settings);
  const compact = rows.length > 6;
  const start = y + (compact ? 84 : 86);
  const step = compact ? 96 : 112;
  const labelH = compact ? 32 : 34;
  const choiceOffset = compact ? 34 : 36;
  const choiceH = compact ? 56 : 68;
  rows.forEach((setting, i) => {
    const top = start + i * step;
    if (setting.label) out.push({ kind: 'text', style: 'label', text: setting.label, rect: row(top, labelH) });
    setting.choices.forEach((c, j) => out.push({ kind: 'choice', rect: cell(j, setting.choices.length, top + choiceOffset, choiceH), ...c }));
  });
  if (ui.settingsTab === 'sound') out.push(note(y + 340, 'Your friend’s voice is under Room, personas’ voices under Room.'));
  return out;
}

function statusPage(state: MenuState, ui: MenuUi, options: LayoutOptions): Widget[] {
  const y = BODY_Y;
  const fix = ui.diagTab === 'fix';
  const out: Widget[] = DIAG_TABS.map((t, i): Widget => ({ kind: 'choice', rect: cell(i, DIAG_TABS.length, y, 72), target: `diag_tab:${t.id}`, label: t.label, selected: ui.diagTab === t.id }));
  const actionY = BODY_BOTTOM - 68;
  const bottom = fix ? actionY - 48 : BODY_BOTTOM;
  out.push({ kind: 'diag', rect: { x: PAD, y: y + 86, w: INNER_W, h: bottom - y - 86 }, tab: ui.diagTab, view: state.diagnostics, ready: options.diagReady });
  if (fix) {
    out.push(note(actionY - 40, state.diagnostics.note));
    DIAG_ACTIONS.forEach((a, i) => out.push(button(cell(i, DIAG_ACTIONS.length, actionY, 64), a.target, a.label, { center: true })));
  }
  return out;
}

/** The hint beside a page's title. */
function pageHint(page: MenuPage, state: MenuState, ui: MenuUi): string {
  if (page === 'play') return 'something to do together';
  if (page === 'screens') return state.screen.sources.length ? 'from your lobby bridge' : '';
  if (page === 'room') return 'the place and the two of you';
  if (page === 'agent') return 'yours and those shared with you';
  if (page === 'clipboard') return clipboardHint(state, ui);
  if (page === 'bridge') return 'the program on your PC';
  if (page === 'settings') return 'only for you, kept here';
  const { level, problems } = state.diagnostics;
  return level === 'ok' ? 'all good' : `${problems.length} to check`;
}

function pageBody(page: MenuPage, ui: MenuUi, state: MenuState, backdrop: string, options: LayoutOptions): Widget[] {
  if (page === 'play') return playPage(state);
  if (page === 'screens') return screensPage(state, ui);
  if (page === 'room') return roomPage(state, backdrop);
  if (page === 'agent') return rosterPage(state, ui.roster);
  if (page === 'clipboard') return clipboardPage(state, ui);
  if (page === 'bridge') return bridgePage(state, ui);
  if (page === 'settings') return settingsPage(state, ui);
  return statusPage(state, ui, options);
}

function header(state: MenuState, ui: MenuUi, worn: boolean): Widget[] {
  const out: Widget[] = [];
  const gripW = worn ? 220 : 0;
  if (worn) out.push({ kind: 'grip', rect: { x: PAD, y: HEADER_Y, w: gripW, h: HEADER_H }, target: 'pull:menu', label: 'Pull off' });
  const { friend, diagnostics } = state;
  const who = friend.connected ? `${friend.name} is here` : 'Waiting for your friend';
  const x = PAD + (worn ? gripW + GAP : 0);
  out.push({
    kind: 'chip',
    rect: { x, y: HEADER_Y + 2, w: MENU_W - PAD - x, h: HEADER_H - 4 },
    target: 'tab:status',
    label: `${who}  ›`,
    // Frame rate and round trip, or what is wrong, without opening the status page.
    detail: diagnostics.summary,
    level: diagnostics.level !== 'ok' ? diagnostics.level : friend.connected ? 'ok' : 'warn',
  });
  TAB_PAGES.forEach((page, i) =>
    out.push({
      kind: 'tab',
      rect: cell(i, TAB_PAGES.length, TABS_Y, TABS_H),
      target: `tab:${page}`,
      label: VIEW_TITLES[page],
      icon: TAB_ICONS[page],
      active: ui.page === page,
    }),
  );
  return out;
}

/** The microphone and the talk control: at hand on every page. */
function dock(state: MenuState): Widget[] {
  const { mic, dictation } = state;
  const at = (x: number, w: number): Rect => ({ x, y: DOCK_Y, w, h: DOCK_H });
  const micW = 290;
  const out: Widget[] = [
    button(at(PAD, micW), 'mic', mic.paused ? 'Voice paused' : mic.muted ? 'Mic muted' : 'Mic on', {
      status: mic.paused ? 'A game has your mic' : mic.muted ? 'Press to unmute' : 'Press to mute',
      tone: mic.paused || mic.muted ? 'off' : 'plain',
      center: true,
    }),
  ];
  const talkX = PAD + micW + GAP;
  const side = dictation ? 130 : 0;
  const talkW = MENU_W - PAD - talkX - (dictation ? 2 * (side + GAP) : 0);
  out.push(button(at(talkX, talkW), 'talk_to_agent', state.talkLabel, { status: state.talkStatus, tone: state.talking ? 'on' : state.agent.on ? 'main' : 'plain', dim: !state.agent.on, center: true }));
  if (dictation) {
    out.push(
      button(at(talkX + talkW + GAP, side), 'dictation_undo', 'Undo', { dim: !dictation.canUndo, center: true }),
      button(at(MENU_W - PAD - side, side), 'dictation_clear', 'Clear', { center: true }),
    );
  }
  return out;
}

/**
 * The widgets of a view: the whole menu with the page it is on, or one page by itself (pulled off the
 * wrist), which `ui` then describes the inside of.
 */
export function layoutMenu(view: MenuView, ui: MenuUi, state: MenuState, backdrop: string, options: LayoutOptions): Widget[] {
  const page = view === 'menu' ? ui.page : view;
  const title: Widget = {
    kind: 'grip',
    rect: row(PAGE_Y, TITLE_H),
    label: VIEW_TITLES[page],
    hint: pageHint(page, state, ui),
    ...(options.worn ? { target: `pull:${page}` as const } : {}),
  };
  const body = [title, ...pageBody(page, ui, state, backdrop, options)];
  return view === 'menu' ? [...header(state, ui, options.worn), ...body, ...dock(state)] : body;
}

/** The widget to be pressed at `u`,`v` (0..1 from the top left of the menu's canvas), or null. */
export function widgetAt(widgets: readonly Widget[], u: number, v: number): Widget | null {
  const x = u * MENU_W;
  const y = v * MENU_H;
  return widgets.find(({ target, rect: r }) => target !== undefined && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) ?? null;
}
