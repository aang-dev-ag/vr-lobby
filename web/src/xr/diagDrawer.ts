/** The buttons of the wrist menu's Diagnostics drawer. What its tabs show is drawn by diagDraw.ts. */
import type { DiagTab, Level } from '../diag/diagnostics.ts';

/** Where the menu gives the drawer room, in pixels of its canvas. */
export interface DiagFrame {
  x: number;
  w: number;
  tabY: number;
  tabH: number;
  listTop: number;
  actionY: number;
  actionH: number;
  bottom: number;
}

export type DiagTarget = `diag_tab:${DiagTab}` | 'diag_audio' | 'diag_report' | 'diag_reset';

export const TABS: ReadonlyArray<{ id: DiagTab; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'network', label: 'Network' },
  { id: 'voice', label: 'Voice' },
  { id: 'history', label: 'History' },
  { id: 'fix', label: 'Fix' },
];
/** The buttons of the last tab. */
export const ACTIONS: ReadonlyArray<{ target: DiagTarget; label: string }> = [
  { target: 'diag_audio', label: 'Restart sound' },
  { target: 'diag_report', label: 'Copy report' },
  { target: 'diag_reset', label: 'Reset graphs' },
];
const GAP = 16;

/** One of `count` buttons side by side. */
const cell = (frame: DiagFrame, index: number, count: number, y: number, h: number): Area => {
  const w = (frame.w - (count - 1) * GAP) / count;
  return { x: frame.x + index * (w + GAP), y, w, h };
};
export const tabRect = (frame: DiagFrame, i: number): Area => cell(frame, i, TABS.length, frame.tabY, frame.tabH);
export const actionRect = (frame: DiagFrame, i: number): Area => cell(frame, i, ACTIONS.length, frame.actionY, frame.actionH);

export function diagTargets(frame: DiagFrame, tab: DiagTab): { target: DiagTarget; rect: Area }[] {
  const tabs = TABS.map((t, i) => ({ target: `diag_tab:${t.id}` as DiagTarget, rect: tabRect(frame, i) }));
  if (tab !== 'fix') return tabs;
  return [...tabs, ...ACTIONS.map((a, i) => ({ target: a.target, rect: actionRect(frame, i) }))];
}

export interface Area {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const LEVEL_COLORS: Record<Level, string> = { ok: '#34d399', warn: '#fbbf24', bad: '#f87171' };
