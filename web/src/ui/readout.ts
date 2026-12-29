/** Numbers that are read off a panel: rows of names and values, small graphs, and what is wrong. */
import { paintLabel, roundRect, type Ctx2D, type Rect } from './paint.ts';
import { DENSE_TYPE, PALETTE, SPACE, type Font } from './theme.ts';

export type Severity = 'ok' | 'warn' | 'bad';

export const SEVERITY_COLOR: Record<Severity, string> = { ok: PALETTE.good, warn: PALETTE.warn, bad: PALETTE.bad };

/** A line of text whose middle is at the height `y`, squeezed into `w`. */
function line(ctx: Ctx2D, text: string, font: Font, color: string, x: number, y: number, w: number, align: 'left' | 'center' | 'right' = 'left'): void {
  paintLabel(ctx, text, font, color, { x, y: y - font.line / 2, w, h: font.line }, align);
}

/** Said in the upper part of an area that has nothing to show. */
export function paintEmpty(ctx: Ctx2D, area: Rect, text: string, color: string = PALETTE.muted): void {
  line(ctx, text, DENSE_TYPE.label, color, area.x, area.y + 90, area.w, 'center');
}

/** The most one row of values takes. */
export const VALUE_ROW_PX = 46;

/** Names at the left, their values at the right; a name that starts with two spaces belongs to the one above. */
export function paintValueRows(ctx: Ctx2D, rows: ReadonlyArray<{ label: string; value: string; level?: Severity | undefined }>, area: Rect): void {
  const step = Math.min(VALUE_ROW_PX, area.h / Math.max(1, rows.length));
  rows.forEach((row, i) => {
    const y = area.y + (i + 0.5) * step;
    const indent = row.label.startsWith('  ') ? 28 : 0;
    line(ctx, row.label.trim(), DENSE_TYPE.small, PALETTE.muted, area.x + indent, y, area.w * 0.44 - indent);
    const color = row.level && row.level !== 'ok' ? SEVERITY_COLOR[row.level] : PALETTE.ink;
    line(ctx, row.value, DENSE_TYPE.strong, color, area.x + area.w * 0.46, y, area.w * 0.54, 'right');
  });
}

export interface Graph {
  label: string;
  value: string;
  /** Oldest first; null where nothing was measured. */
  points: ReadonlyArray<number | null>;
}

/** Lines over time, two to a row, each scaled to its highest value. `span`: the points a full line has. */
export function paintGraphs(ctx: Ctx2D, graphs: readonly Graph[], area: Rect, span: number): void {
  const gap = 14;
  const w = (area.w - gap) / 2;
  const h = (area.h - gap) / 2;
  graphs.forEach((graph, i) => {
    const x = area.x + (i % 2) * (w + gap);
    const y = area.y + Math.floor(i / 2) * (h + gap);
    roundRect(ctx, x, y, w, h, SPACE.radius);
    ctx.fillStyle = PALETTE.card;
    ctx.fill();
    line(ctx, graph.label, DENSE_TYPE.tiny, PALETTE.muted, x + 14, y + 26, w - 28);
    line(ctx, graph.value, DENSE_TYPE.label, PALETTE.ink, x + 14, y + 62, w - 28);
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
      const px = x + 14 + ((span - graph.points.length + n) / (span - 1)) * (w - 28);
      const py = bottom - (p / max) * (bottom - top);
      if (drawing) ctx.lineTo(px, py);
      else ctx.moveTo(px, py);
      drawing = true;
    });
    ctx.strokeStyle = PALETTE.accent;
    ctx.lineWidth = 3;
    ctx.stroke();
  });
}

const FINDING_PX = 100;

/** What is wrong and what to do about it, a card each; those that do not fit are left out. */
export function paintFindings(ctx: Ctx2D, findings: ReadonlyArray<{ level: Severity; title: string; advice: string }>, area: Rect): void {
  findings.slice(0, Math.max(0, Math.floor(area.h / FINDING_PX))).forEach((finding, i) => {
    const y = area.y + i * FINDING_PX;
    roundRect(ctx, area.x, y, area.w, FINDING_PX - 10, SPACE.radius);
    ctx.fillStyle = PALETTE.card;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(area.x + 28, y + 30, 10, 0, Math.PI * 2);
    ctx.fillStyle = SEVERITY_COLOR[finding.level];
    ctx.fill();
    line(ctx, finding.title, DENSE_TYPE.strong, PALETTE.ink, area.x + 52, y + 30, area.w - 68);
    line(ctx, finding.advice, DENSE_TYPE.tiny, PALETTE.muted, area.x + 52, y + 66, area.w - 68);
  });
}
