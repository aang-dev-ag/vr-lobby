/** The inside of the wrist menu's Diagnostics drawer: its buttons and what its tabs show. */
import { HISTORY, type DiagRow, type DiagTab, type DiagView, type Level } from '../diag/diagnostics.ts';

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

const TABS: ReadonlyArray<{ id: DiagTab; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'network', label: 'Network' },
  { id: 'voice', label: 'Voice' },
  { id: 'history', label: 'History' },
  { id: 'fix', label: 'Fix' },
];
/** The buttons of the last tab. */
const ACTIONS: ReadonlyArray<{ target: DiagTarget; label: string }> = [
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
const tabRect = (frame: DiagFrame, i: number): Area => cell(frame, i, TABS.length, frame.tabY, frame.tabH);
const actionRect = (frame: DiagFrame, i: number): Area => cell(frame, i, ACTIONS.length, frame.actionY, frame.actionH);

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
const BRIGHT = '#eaf3fc';
const DIM = 'rgba(186, 212, 238, 0.9)';
const FONT = '"Segoe UI", system-ui, sans-serif';
const ROW_H = 46;

function text(
  ctx: CanvasRenderingContext2D,
  value: string,
  x: number,
  y: number,
  font: string,
  color: string,
  width: number,
  align: CanvasTextAlign = 'left',
): void {
  ctx.font = `${font} ${FONT}`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.fillText(value, x, y, width);
}

function rows(ctx: CanvasRenderingContext2D, list: readonly DiagRow[], area: Area): void {
  const step = Math.min(ROW_H, area.h / Math.max(1, list.length));
  list.forEach((row, i) => {
    const y = area.y + (i + 0.5) * step;
    const indent = row.label.startsWith('  ') ? 28 : 0;
    text(ctx, row.label.trim(), area.x + indent, y, '25px', DIM, area.w * 0.44 - indent);
    const color = row.level && row.level !== 'ok' ? LEVEL_COLORS[row.level] : BRIGHT;
    text(ctx, row.value, area.x + area.w, y, '600 25px', color, area.w * 0.54, 'right');
  });
}

/** A line over the last minute, scaled to its highest value. */
function graphs(ctx: CanvasRenderingContext2D, view: DiagView, area: Area): void {
  const gap = 14;
  const w = (area.w - gap) / 2;
  const h = (area.h - gap) / 2;
  view.graphs.forEach((graph, i) => {
    const x = area.x + (i % 2) * (w + gap);
    const y = area.y + Math.floor(i / 2) * (h + gap);
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 14);
    ctx.fillStyle = '#152438';
    ctx.fill();
    text(ctx, graph.label, x + 14, y + 26, '23px', DIM, w - 28);
    text(ctx, graph.value, x + 14, y + 62, '600 32px', BRIGHT, w - 28);
    const max = Math.max(1, ...graph.points.map((p) => p ?? 0)) * 1.15;
    const top = y + 86;
    const bottom = y + h - 12;
    ctx.beginPath();
    let drawing = false;
    graph.points.forEach((p, n) => {
      if (p === null) {
        drawing = false;
        return;
      }
      const px = x + 14 + ((HISTORY - graph.points.length + n) / (HISTORY - 1)) * (w - 28);
      const py = bottom - (p / max) * (bottom - top);
      if (drawing) ctx.lineTo(px, py);
      else ctx.moveTo(px, py);
      drawing = true;
    });
    ctx.strokeStyle = '#7dd3fc';
    ctx.lineWidth = 3;
    ctx.stroke();
  });
}

function problems(ctx: CanvasRenderingContext2D, view: DiagView, area: Area): void {
  if (view.problems.length === 0) {
    text(ctx, 'Nothing looks wrong.', area.x + area.w / 2, area.y + 90, '600 32px', LEVEL_COLORS.ok, area.w, 'center');
  }
  const each = 100;
  const fits = Math.max(0, Math.floor(area.h / each));
  view.problems.slice(0, fits).forEach((p, i) => {
    const y = area.y + i * each;
    ctx.beginPath();
    ctx.roundRect(area.x, y, area.w, each - 10, 14);
    ctx.fillStyle = '#152438';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(area.x + 28, y + 30, 10, 0, Math.PI * 2);
    ctx.fillStyle = LEVEL_COLORS[p.level];
    ctx.fill();
    text(ctx, p.title, area.x + 52, y + 30, '600 27px', BRIGHT, area.w - 68);
    text(ctx, p.advice, area.x + 52, y + 66, '23px', DIM, area.w - 68);
  });
}

function button(ctx: CanvasRenderingContext2D, r: Area, label: string, hovered: boolean, selected: boolean): void {
  ctx.beginPath();
  ctx.roundRect(r.x, r.y, r.w, r.h, 14);
  ctx.fillStyle = hovered ? '#24405c' : selected ? '#0c4a6e' : '#152438';
  ctx.fill();
  if (hovered || selected) {
    ctx.strokeStyle = hovered ? '#ffffff' : '#7dd3fc';
    ctx.lineWidth = hovered ? 6 : 3;
    ctx.stroke();
  }
  text(ctx, label, r.x + r.w / 2, r.y + r.h / 2, '600 26px', BRIGHT, r.w - 16, 'center');
}

/** The tabs, what the chosen one shows, and on the last one the buttons that do something. */
export function drawDiagnosticsDrawer(
  ctx: CanvasRenderingContext2D,
  frame: DiagFrame,
  view: DiagView,
  tab: DiagTab,
  hovered: string | null,
): void {
  TABS.forEach((t, i) => button(ctx, tabRect(frame, i), t.label, hovered === `diag_tab:${t.id}`, tab === t.id));
  const fix = tab === 'fix';
  const bottom = fix ? frame.actionY - 56 : frame.bottom;
  const area = { x: frame.x, y: frame.listTop, w: frame.w, h: bottom - frame.listTop };
  if (tab === 'network') rows(ctx, view.network, area);
  else if (tab === 'voice') rows(ctx, view.voice, area);
  else if (tab === 'history') {
    if (view.history.length === 0) text(ctx, 'Nobody has joined yet.', frame.x + frame.w / 2, area.y + 90, '600 32px', DIM, frame.w, 'center');
    // Older entries than fit are still in the copied report.
    else rows(ctx, view.history.slice(0, Math.floor(area.h / ROW_H)), area);
  } else if (fix) {
    problems(ctx, view, area);
    text(ctx, view.note, frame.x + frame.w / 2, frame.actionY - 28, '24px', DIM, frame.w, 'center');
    ACTIONS.forEach((a, i) => button(ctx, actionRect(frame, i), a.label, hovered === a.target, false));
  } else {
    const graphsH = Math.round(area.h * 0.58);
    graphs(ctx, view, { ...area, h: graphsH });
    rows(ctx, view.overview, { ...area, y: area.y + graphsH + 10, h: area.h - graphsH - 10 });
  }
}
