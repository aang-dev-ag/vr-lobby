/** The Screen drawer of the wrist menu: the mouse switch, then a button for each forwarded screen, in pages. */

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

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where the drawer lays itself out, on the menu's canvas. */
export interface ScreenFrame {
  x: number;
  w: number;
  top: number;
  pageY: number;
  prev: Rect;
  next: Rect;
}

type ScreenTarget = 'mouse_control' | 'screen_page:prev' | 'screen_page:next' | `screen_source:${string}`;

const PAD = 24;
const ROW_GAP = 10;
const ROWS_PER_PAGE = 5;
const MOUSE_H = 120;

const mouseRect = (frame: ScreenFrame): Rect => ({ x: frame.x, y: frame.top, w: frame.w, h: MOUSE_H });
const listTop = (frame: ScreenFrame): number => frame.top + MOUSE_H + 14;

function rowRect(frame: ScreenFrame, index: number): Rect {
  const h = Math.floor((frame.pageY - PAD - listTop(frame) - (ROWS_PER_PAGE - 1) * ROW_GAP) / ROWS_PER_PAGE);
  return { x: frame.x, y: listTop(frame) + index * (h + ROW_GAP), w: frame.w, h };
}

export function screenPageOf(sources: ScreenMenu['sources'], wanted: number): { page: number; pages: number; shown: ScreenMenu['sources'] } {
  const pages = Math.max(1, Math.ceil(sources.length / ROWS_PER_PAGE));
  const page = Math.min(pages - 1, Math.max(0, wanted));
  return { page, pages, shown: sources.slice(page * ROWS_PER_PAGE, (page + 1) * ROWS_PER_PAGE) };
}

export function screenDrawerTargets(frame: ScreenFrame, sources: ScreenMenu['sources'], wanted: number): Array<{ target: ScreenTarget; rect: Rect }> {
  const { page, pages, shown } = screenPageOf(sources, wanted);
  const out: Array<{ target: ScreenTarget; rect: Rect }> = [{ target: 'mouse_control', rect: mouseRect(frame) }];
  shown.forEach((s, i) => out.push({ target: `screen_source:${s.id}`, rect: rowRect(frame, i) }));
  if (page > 0) out.push({ target: 'screen_page:prev', rect: frame.prev });
  if (page < pages - 1) out.push({ target: 'screen_page:next', rect: frame.next });
  return out;
}

export function drawScreenDrawer(
  ctx: CanvasRenderingContext2D,
  frame: ScreenFrame,
  menu: ScreenMenu,
  wanted: number,
  hovered: string | null,
): void {
  const { sources, mouse, mouseStatus } = menu;
  const pagerY = frame.prev.y + frame.prev.h / 2;
  const button = (r: Rect, target: ScreenTarget, fill: string, lit: boolean): void => {
    const hot = hovered === target;
    ctx.beginPath();
    ctx.roundRect(r.x, r.y, r.w, r.h, 14);
    ctx.fillStyle = hot ? '#24405c' : fill;
    ctx.fill();
    if (!hot && !lit) return;
    ctx.strokeStyle = hot ? '#ffffff' : '#34d399';
    ctx.lineWidth = hot ? 6 : 4;
    ctx.stroke();
  };
  const text = (value: string, x: number, y: number, font: string, color: string, width: number): void => {
    ctx.font = `${font} "Segoe UI", system-ui, sans-serif`;
    ctx.fillStyle = color;
    ctx.fillText(value, x, y, width);
  };
  ctx.textAlign = 'left';

  const m = mouseRect(frame);
  button(m, 'mouse_control', '#152438', false);
  text(`Mouse control: ${mouse ? 'on' : 'off'}`, m.x + 150, m.y + 42, '600 32px', '#eaf3fc', m.w - 170);
  text(mouseStatus, m.x + 150, m.y + 86, '25px', 'rgba(206, 226, 246, 0.95)', m.w - 170);
  ctx.beginPath();
  ctx.roundRect(m.x + 24, m.y + 36, 96, 48, 24);
  ctx.fillStyle = mouse ? '#34d399' : '#475569';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(m.x + 24 + (mouse ? 72 : 24), m.y + 60, 19, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();

  if (sources.length === 0) {
    ctx.textAlign = 'center';
    text(menu.status, frame.x + frame.w / 2, listTop(frame) + 100, '28px', 'rgba(186, 212, 238, 0.85)', frame.w);
    return;
  }
  const { page, pages, shown } = screenPageOf(sources, wanted);
  shown.forEach((source, i) => {
    const r = rowRect(frame, i);
    const on = source.state !== 'off';
    button(r, `screen_source:${source.id}`, on ? '#14532d' : '#152438', on);
    text(source.label, r.x + 22, r.y + r.h / 2, '600 28px', '#eaf3fc', r.w - 200);
    ctx.textAlign = 'right';
    if (on) text(source.state === 'shown' ? 'shown' : 'starting…', r.x + r.w - 22, r.y + r.h / 2, '24px', '#86efac', 150);
    ctx.textAlign = 'left';
  });
  if (pages > 1) {
    ctx.textAlign = 'center';
    if (page > 0) {
      button(frame.prev, 'screen_page:prev', '#152438', false);
      text('◀ Prev', frame.prev.x + frame.prev.w / 2, pagerY, '600 26px', '#eaf3fc', frame.prev.w - 16);
    }
    text(`${page + 1} / ${pages}`, frame.x + frame.w / 2, pagerY, '600 26px', 'rgba(186, 212, 238, 0.9)', 100);
    if (page < pages - 1) {
      button(frame.next, 'screen_page:next', '#152438', false);
      text('Next ▶', frame.next.x + frame.next.w / 2, pagerY, '600 26px', '#eaf3fc', frame.next.w - 16);
    }
  }
}
