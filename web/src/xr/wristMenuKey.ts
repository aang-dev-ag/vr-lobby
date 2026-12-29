import type { DiagTab, DiagView } from '../diag/diagnostics.ts';
import type { ComfortSettings } from './comfort.ts';
import type { ScreenMenu } from './screenDrawer.ts';
import type { SettingsTab } from './settingsDrawer.ts';

type KeyDrawer = 'games' | 'backgrounds' | 'agent' | 'screen' | 'diagnostics' | 'settings' | 'try';
type KeyView = 'menu' | KeyDrawer;
type KeyAgentConfig = {
  providers: ReadonlyArray<{ id: string; name: string; active: boolean }>;
  model?: { current: string; currentLabel: string; options: ReadonlyArray<{ value: string; name: string }> };
  effort?: { current: string; currentLabel: string; options: ReadonlyArray<{ value: string; name: string }> };
  busy: boolean;
};
type KeyMenuState = {
  gameTable: boolean; gamesLabel: string; gamesStatus: string; helperLabel: string; helperStatus: string;
  talkLabel: string; talkStatus: string; pictureLabel: string; pictureStatus: string;
  dictation?: { canUndo: boolean } | null; voices: boolean; agentTarget: string; chatLabel: string;
  panelLabel: string | null; panelUnread: boolean;
  savedGames: ReadonlyArray<{ title: string; running: boolean }>;
  agentConfig?: KeyAgentConfig;
  screen: ScreenMenu;
  diagnostics: Pick<DiagView, 'revision' | 'note'>;
  settings: Readonly<ComfortSettings>;
};

export interface WristMenuKeyInput {
  worn: boolean;
  onlyView: KeyView | null;
  hovered: string | null;
  drawer: KeyDrawer | null;
  drawerWanted: boolean;
  drawerOut: number;
  selectedId: string;
  thumbnailCount: number;
  agentTab: 'provider' | 'model' | 'effort';
  agentPage: number;
  screenPage: number;
  diagTab: DiagTab;
  settingsTab: SettingsTab;
  hasDiagDraw: boolean;
  hasAgentConfig: boolean;
  gameSlots: number;
  state: KeyMenuState;
}

function mainKey(state: KeyMenuState, hasAgentConfig: boolean): string {
  return [
    state.gameTable ? 1 : 0, state.gamesLabel, state.gamesStatus, state.helperLabel, state.helperStatus,
    state.talkLabel, state.talkStatus, state.pictureLabel, state.pictureStatus,
    state.dictation ? (state.dictation.canUndo ? 2 : 1) : 0,
    state.voices ? 1 : 0, state.agentTarget, state.chatLabel, state.panelLabel ?? '', state.panelUnread ? 1 : 0,
    state.screen.status, state.diagnostics.revision, hasAgentConfig ? 1 : 0,
  ].join('\0');
}

function drawerKey(input: WristMenuKeyInput, drawer: KeyDrawer): string {
  const s = input.state;
  if (drawer === 'backgrounds') return `${input.selectedId}\0${input.thumbnailCount}`;
  if (drawer === 'games') return s.savedGames.slice(0, input.gameSlots).map((g) => `${g.title}:${g.running ? 1 : 0}`).join('\0');
  if (drawer === 'agent') {
    const c = s.agentConfig;
    const opt = (m?: { current: string; currentLabel: string; options: ReadonlyArray<{ value: string; name: string }> }) =>
      m ? `${m.current}:${m.currentLabel}:${m.options.map((o) => `${o.value}=${o.name}`).join(',')}` : '';
    const provs = c ? c.providers.map((p) => `${p.id}:${p.name}:${p.active ? 1 : 0}`).join(',') : '';
    return `${input.agentTab}\0${input.agentPage}\0${c?.busy ? 1 : 0}\0${provs}\0${opt(c?.model)}\0${opt(c?.effort)}`;
  }
  if (drawer === 'screen') {
    return `${input.screenPage}\0${s.screen.status}\0${s.screen.mouse ? 1 : 0}\0${s.screen.mouseStatus}\0${s.screen.sources.map((src) => `${src.id}:${src.label}:${src.state}`).join(',')}`;
  }
  if (drawer === 'diagnostics') return `${input.diagTab}\0${s.diagnostics.revision}\0${s.diagnostics.note}\0${input.hasDiagDraw ? 1 : 0}`;
  if (drawer === 'settings') {
    const cfg = s.settings;
    return `${input.settingsTab}\0${cfg.turn}\0${cfg.snapDeg}\0${cfg.turnSpeed}\0${cfg.move}\0${cfg.moveSpeed}\0${cfg.direction}\0${cfg.sticks}\0${cfg.vignette}\0${cfg.blink}\0${cfg.space}\0${cfg.voice}\0${cfg.announce}\0${cfg.announceVolume}\0${cfg.heightCm}`;
  }
  return '';
}

/** Compact dirty-check key containing only the fields rendered for `onlyView` (or the full worn menu when null). */
export function wristMenuDrawKey(input: WristMenuKeyInput): string {
  const out = input.onlyView === null ? Math.round(input.drawerOut * 24) / 24 : input.onlyView === 'menu' ? 0 : 1;
  const parts: (string | number)[] = [
    input.worn ? 1 : 0, input.onlyView ?? '', input.hovered ?? '', input.drawer ?? '', input.drawerWanted ? 1 : 0, out,
  ];
  if (input.onlyView === null || input.onlyView === 'menu') parts.push(mainKey(input.state, input.hasAgentConfig));
  if (input.onlyView !== null && input.onlyView !== 'menu') parts.push(drawerKey(input, input.onlyView));
  else if (input.onlyView === null && input.drawer && out > 0) parts.push(drawerKey(input, input.drawer));
  return parts.join('|');
}
