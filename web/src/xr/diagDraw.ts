/** What the tabs of the wrist menu's status page show. Fetched when the page is first opened. */
import { HISTORY, type DiagTab, type DiagView } from '../diag/diagnostics.ts';
import type { Rect } from '../ui/paint.ts';
import { paintEmpty, paintFindings, paintGraphs, paintValueRows, SEVERITY_COLOR, VALUE_ROW_PX } from '../ui/readout.ts';

/** What the chosen tab shows, within `area`. The tabs and the last one's buttons are widgets of the menu. */
export function drawDiagnosticsBody(ctx: CanvasRenderingContext2D, area: Rect, view: DiagView, tab: DiagTab): void {
  if (tab === 'network') paintValueRows(ctx, view.network, area);
  else if (tab === 'voice') paintValueRows(ctx, view.voice, area);
  else if (tab === 'history') {
    if (view.history.length === 0) paintEmpty(ctx, area, 'Nobody has joined yet.');
    // Older entries than fit are still in the copied report.
    else paintValueRows(ctx, view.history.slice(0, Math.floor(area.h / VALUE_ROW_PX)), area);
  } else if (tab === 'fix') {
    if (view.problems.length === 0) paintEmpty(ctx, area, 'Nothing looks wrong.', SEVERITY_COLOR.ok);
    paintFindings(ctx, view.problems, area);
  } else {
    const graphsH = Math.round(area.h * 0.58);
    paintGraphs(ctx, view.graphs, { ...area, h: graphsH }, HISTORY);
    paintValueRows(ctx, view.overview, { ...area, y: area.y + graphsH + 10, h: area.h - graphsH - 10 });
  }
}
