/**
 * The parts the wrist menu is built from. A page of the menu is a list of them: plain data with a
 * rectangle on the menu's canvas. What is drawn, what can be pressed and when to redraw all come from
 * that one list, so the three cannot disagree. Each kind is painted by a control of ui/.
 */
import type { DiagTab, DiagView, Level } from '../../diag/diagnostics.ts';
import { paintLine, paintPicture, paintStatusPill, paintSwitchRow, paintTile, paintTitleStrip } from '../../ui/controls.ts';
import { paintIcon, type IconName } from '../../ui/icons.ts';
import { paintButton, paintTab, type ControlStyle, type Rect } from '../../ui/paint.ts';
import { SEVERITY_COLOR } from '../../ui/readout.ts';
import { DENSE_TYPE, PALETTE, SPACE } from '../../ui/theme.ts';
import type { MenuTarget, PictureEntry } from './types.ts';

export type { IconName, Rect };

/** `plain`: a thing to do; `main`: the thing this page is for; `on`: it is happening; `off`: it is cut off. */
export type Tone = 'plain' | 'main' | 'on' | 'off';

export type Widget = { rect: Rect; target?: MenuTarget } & (
  | { kind: 'button'; label: string; status?: string; tone?: Tone; dim?: boolean; arrow?: boolean; center?: boolean }
  | { kind: 'toggle'; label: string; status?: string; on: boolean }
  | { kind: 'choice'; label: string; selected: boolean }
  | { kind: 'tile'; label: string; selected: boolean; picture: string; swatch: readonly string[] }
  | { kind: 'tab'; label: string; icon: IconName; active: boolean; }
  /** A picture the player took: a tile to open it by, or (`whole`) all of it. */
  | { kind: 'shot'; label: string; shot: PictureEntry; whole?: boolean }
  | { kind: 'chip'; label: string; detail: string; level: Level }
  /** The strip that a page, or the whole menu, is pulled off the wrist by. */
  | { kind: 'grip'; label: string; hint?: string }
  | { kind: 'text'; text: string; style: 'heading' | 'note' | 'label' | 'body' }
  /** What the status page shows under its tabs; drawn by diagDraw.ts. */
  | { kind: 'diag'; tab: DiagTab; view: DiagView; ready: boolean }
);

export type ButtonWidget = Extract<Widget, { kind: 'button' }>;

export interface Painters {
  thumbnail: (id: string) => HTMLCanvasElement | undefined;
  diag: ((ctx: CanvasRenderingContext2D, area: Rect, view: DiagView, tab: DiagTab) => void) | null;
}

const TONE_STYLE: Record<Tone, ControlStyle> = { plain: 'plain', main: 'primary', on: 'on', off: 'danger' };

/** How round a widget's corners are; the light on what is pointed at follows them. */
export const radiusOf = (w: Widget): number => (w.kind === 'chip' ? w.rect.h / 2 : SPACE.radius);

/** Everything a widget shows, for telling whether the picture has to be painted again. */
export function widgetKey(w: Widget): string {
  const at = `${w.kind},${w.rect.x},${w.rect.y},${w.rect.w},${w.rect.h}`;
  switch (w.kind) {
    case 'button':
      return `${at},${w.label},${w.status ?? ''},${w.tone ?? ''},${w.dim ? 1 : 0}${w.arrow ? 1 : 0}`;
    case 'toggle':
      return `${at},${w.label},${w.status ?? ''},${w.on ? 1 : 0}`;
    case 'choice':
      return `${at},${w.label},${w.selected ? 1 : 0}`;
    case 'tile':
      return `${at},${w.label},${w.selected ? 1 : 0},${w.picture}`;
    case 'tab':
      return `${at},${w.active ? 1 : 0}`;
    case 'chip':
      return `${at},${w.label},${w.detail},${w.level}`;
    case 'shot':
      return `${at},${w.label},${w.shot.id},${w.shot.image ? 1 : 0},${w.shot.attached ? 1 : 0}`;
    case 'grip':
      return `${at},${w.label},${w.hint ?? ''},${w.target ?? ''}`;
    case 'text':
      return `${at},${w.style},${w.text}`;
    case 'diag':
      return `${at},${w.tab},${w.view.revision},${w.view.note},${w.ready ? 1 : 0}`;
  }
}

/** How the pointer is on a widget. On the wrist the GPU shows that, so there it is never set. */
export interface Pointed {
  hover: MenuTarget | null;
  pressed: MenuTarget | null;
}

function paintOne(ctx: CanvasRenderingContext2D, w: Widget, painters: Painters, at: Pointed): void {
  const r = w.rect;
  const look = { hover: at.hover !== null && w.target === at.hover, pressed: at.pressed !== null && w.target === at.pressed };
  switch (w.kind) {
    case 'button':
      return paintButton(ctx, r, w.label, {
        ...look,
        style: TONE_STYLE[w.tone ?? 'plain'],
        status: w.status || undefined,
        dim: w.dim,
        arrow: w.arrow,
        align: w.center ? 'center' : 'left',
        pad: w.center ? 20 : 24,
        font: DENSE_TYPE.label,
        statusFont: DENSE_TYPE.small,
      });
    case 'toggle':
      return paintSwitchRow(ctx, r, w.label, w.on, { ...look, status: w.status });
    case 'choice':
      return paintTab(ctx, r, w.label, { ...look, active: w.selected, font: DENSE_TYPE.choice, edge: PALETTE.accent });
    case 'tile':
      return paintTile(ctx, r, w.label, { ...look, selected: w.selected, picture: painters.thumbnail(w.picture), swatch: w.swatch });
    case 'tab':
      return paintTab(ctx, r, w.label, { ...look, active: w.active, font: DENSE_TYPE.strong, icon: (c, x, y, color) => paintIcon(c, w.icon, x, y, color) });
    case 'shot':
      return w.whole
        ? paintPicture(ctx, r, w.shot.image)
        : paintTile(ctx, r, w.label, { ...look, selected: w.shot.attached, picture: w.shot.image, swatch: [PALETTE.card, PALETTE.card] });
    case 'chip':
      return paintStatusPill(ctx, r, w.label, SEVERITY_COLOR[w.level], { ...look, detail: w.detail });
    case 'grip':
      // The dots mark what can be taken hold of; a page already standing in the room cannot.
      return paintTitleStrip(ctx, r, w.label, { hint: w.hint, grip: w.target !== undefined });
    case 'text':
      return paintLine(ctx, r, w.text, w.style);
    case 'diag':
      return painters.diag?.(ctx, r, w.view, w.tab);
  }
}

export function paintWidgets(ctx: CanvasRenderingContext2D, widgets: readonly Widget[], painters: Painters, at: Pointed): void {
  for (const w of widgets) paintOne(ctx, w, painters, at);
}
