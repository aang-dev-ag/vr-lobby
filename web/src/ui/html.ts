import type { UiElement } from './elements.ts';
import { cleanCss, cleanDocument, escapeXml, xmlSafe } from './htmlClean.ts';
import type { Pass } from './ops.ts';
import { FONT_FAMILY, PALETTE, TYPE } from './theme.ts';

/**
 * HTML and CSS drawn as a still picture. The document is never part of the page: it is parsed where
 * nothing runs or loads, copied without what is active (htmlClean.ts), and put in an SVG that is loaded
 * as a picture, which the browser gives no script and no network. The address is a `data:` one, as a
 * `blob:` one taints the canvas, which then cannot become a texture.
 */

/** Canvas pixels to one CSS px: a document written for a small screen comes out as large as the window's own text. */
export const HTML_ZOOM = 2;
/** The tallest there is, in logical pixels. */
export const HTML_MAX_HEIGHT = 4000;
/** More than this in one window are not drawn. */
export const MAX_PER_WINDOW = 4;
/** What is kept drawn: enough for all of one window, about 64 MB. */
const CACHE_PIXELS = 16_000_000;
const CACHE_ENTRIES = 32;
/** `vh` in a document whose height is not given is of a screen this many CSS px high. */
const SCREEN_CSS = 600;

export interface Picture {
  image: CanvasImageSource;
  width: number;
  height: number;
}

/**
 * Draws a document `width` logical px across; `height` 0 to fit it. `grows`: it has `height` to lay itself out in,
 * and is taller if that is not enough for it. Null when it shows nothing.
 */
export type Render = (source: string, width: number, height: number, grows: boolean) => Promise<Picture | null>;

const css = (font: { size: number; line: number }): string => `font-size:${font.size / HTML_ZOOM}px;line-height:${font.line / HTML_ZOOM}px`;

/** The look of the window, for what the document does not say itself. */
const DEFAULT_CSS = `
html{display:block;font-family:${FONT_FAMILY};font-weight:${TYPE.body.weight};${css(TYPE.body)};color:${PALETTE.ink};color-scheme:dark}
body{display:block;position:relative;margin:0;overflow-wrap:anywhere}
h1,h2,h3,h4,h5,h6{margin:0 0 9px;font-weight:${TYPE.title.weight};line-height:1.25}
h1{font-size:30px}h2{${css(TYPE.title)}}h3{font-size:21px}h4,h5,h6{font-size:${TYPE.body.size / HTML_ZOOM}px}
p,ul,ol,dl,pre,table,blockquote,figure{margin:0 0 9px}
body>:last-child{margin-bottom:0}
ul,ol{padding-left:26px}
small,sub,sup{font-size:${TYPE.small.size / HTML_ZOOM}px}
a{color:${PALETTE.accent};text-decoration:underline}
code,kbd,samp,pre{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:${TYPE.label.size / HTML_ZOOM}px}
code,kbd,samp,pre{background:${PALETTE.card};border-radius:6px}
code,kbd,samp{padding:0 4px}
pre{padding:9px 13px;white-space:pre-wrap}
pre code{background:none;padding:0}
table{border-collapse:collapse;max-width:100%}
th,td{padding:4px 9px;border-bottom:1.5px solid ${PALETTE.line};text-align:left;vertical-align:top}
th{color:${PALETTE.muted};font-weight:${TYPE.label.weight}}
hr{border:0;border-top:1.5px solid ${PALETTE.line};margin:9px 0}
blockquote{padding-left:13px;border-left:3px solid ${PALETTE.accent};color:${PALETTE.muted}}
mark{background:${PALETTE.primary};color:${PALETTE.ink};border-radius:4px}
img,svg{max-width:100%}
button{font:inherit;color:${PALETTE.ink};background:${PALETTE.button};border:0;border-radius:11px;padding:6px 16px}
.ui-missing{display:inline-block;padding:2px 8px;border:1.5px dashed ${PALETTE.line};border-radius:6px;color:${PALETTE.muted}}
`;

/** After the document's own, as these are not for it to change. */
const FORCED_CSS = '*,*::before,*::after{animation:none!important;transition:none!important}';
/** Where the height is measured, the page is as tall as what is in it and no more. */
const FIT_CSS = 'html,body{height:auto!important;min-height:0!important}';
/** Where it is given, `height:100%` fills it. The document's own styles come after and may say otherwise. */
const GIVEN_CSS = 'html,body{height:100%}body{box-sizing:border-box}';
/** In a window that was pulled to a size, a page written for the width windows open with is as wide as the window is now. */
const ROOM_WIDTH_CSS = 'html,body{width:auto!important;min-width:0!important}';

/**
 * The picture's source: `cssWidth` by `cssHeight` CSS px. `parse` reads HTML where nothing runs. `room`: the height
 * of the window it is laid out for, where the picture is taller so that what does not fit can be seen: with `fit` the
 * page grows with it, without it is as tall as the window.
 */
export function svgOf(source: string, cssWidth: number, cssHeight: number, fit: boolean, parse: (html: string) => Parameters<typeof cleanDocument>[0], room?: number): string {
  const vh = (room ?? (fit ? SCREEN_CSS : cssHeight)) / 100;
  const doc = cleanDocument(parse(xmlSafe(source)), vh);
  let forced = fit ? FIT_CSS : '';
  if (room !== undefined) forced = `${ROOM_WIDTH_CSS}${fit ? `html,body{height:auto!important}html{min-height:${room}px!important}` : `html{height:${room}px!important}`}`;
  const style = `${DEFAULT_CSS}${fit ? '' : GIVEN_CSS}\n${doc.css}\n${FORCED_CSS}${forced}`;
  const size = `width="${cssWidth}" height="${cssHeight}"`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" ${size}><style>${escapeXml(cleanCss(style, vh))}</style>` +
    `<foreignObject x="0" y="0" ${size}>${doc.body}</foreignObject></svg>`
  );
}

function load(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('the HTML could not be made into a picture'));
    image.src = url;
  });
}

function canvas(width: number, height: number): CanvasRenderingContext2D {
  const element = document.createElement('canvas');
  element.width = width;
  element.height = height;
  const ctx = element.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('no canvas');
  return ctx;
}

/** How far down anything was painted, in rows of `alpha` (RGBA, `width` across). */
export function paintedHeight(alpha: Uint8ClampedArray, width: number): number {
  for (let i = alpha.length - 1; i >= 3; i -= 4) if (alpha[i]! > 0) return Math.floor(i / 4 / width) + 1;
  return 0;
}

const renderInBrowser: Render = async (source, width, height, grows) => {
  const cssWidth = Math.max(1, Math.round(width / HTML_ZOOM));
  const cssTallest = Math.round(HTML_MAX_HEIGHT / HTML_ZOOM);
  const cssGiven = Math.round(height / HTML_ZOOM);
  const picture = (fit: boolean, cssHeight: number, room?: number): Promise<HTMLImageElement> => {
    const svg = svgOf(source, cssWidth, cssHeight, fit, (html) => new DOMParser().parseFromString(html, 'text/html').documentElement, room);
    return load(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
  };
  /** At one canvas pixel to the CSS px: enough to see where it ends. */
  const endOf = (image: HTMLImageElement): number => {
    const probe = canvas(cssWidth, cssTallest);
    probe.drawImage(image, 0, 0);
    return paintedHeight(probe.getImageData(0, 0, cssWidth, cssTallest).data, cssWidth);
  };

  let image: HTMLImageElement;
  let cssHeight = cssGiven;
  if (grows) {
    image = await picture(false, cssTallest, cssGiven);
    const end = endOf(image);
    if (end === 0) return null;
    if (end > cssGiven) {
      image = await picture(true, cssTallest, cssGiven);
      cssHeight = Math.max(cssGiven, endOf(image));
    }
  } else if (height > 0) {
    image = await picture(false, cssGiven);
  } else {
    image = await picture(true, cssTallest);
    cssHeight = endOf(image);
    if (cssHeight === 0) return null;
  }
  const w = Math.round(width);
  const h = height > 0 && cssHeight === cssGiven ? Math.round(height) : Math.round(cssHeight * HTML_ZOOM);
  const ctx = canvas(w, h);
  ctx.drawImage(image, 0, 0, cssWidth, cssHeight, 0, 0, w, h);
  // Throws where the browser holds the picture to be from elsewhere: such a canvas cannot be shown.
  ctx.getImageData(0, 0, 1, 1);
  return { image: ctx.canvas, width: w, height: h };
};

type Drawn = Picture | 'empty' | 'failed';

/** The place of a document in a window: `changed` is its window's own, `index` counts the documents in it. */
interface Slot {
  changed: () => void;
  index: number;
}

export function createHtmlLayout(render: Render) {
  const done = new Map<string, Drawn>();
  const waiting = new Map<string, Slot[]>();
  /** How many HTML elements this layout has come to. */
  const counted = new WeakMap<Pass, number>();
  /** What each window last showed in each place, shown on while what replaces it is being drawn. */
  const last = new WeakMap<() => void, Picture[]>();
  let pixels = 0;

  const shownIn = (changed: () => void): Picture[] => {
    const shown = last.get(changed) ?? [];
    last.set(changed, shown);
    return shown;
  };

  const size = (d: Drawn): number => (typeof d === 'string' ? 0 : d.width * d.height);

  const keep = (key: string, drawn: Drawn): void => {
    done.set(key, drawn);
    pixels += size(drawn);
    for (const [old, d] of done) {
      if (old === key || (pixels <= CACHE_PIXELS && done.size <= CACHE_ENTRIES)) break;
      done.delete(old);
      pixels -= size(d);
    }
  };

  const waits = (slot: Slot): boolean => {
    for (const slots of waiting.values()) if (slots.some((s) => s.changed === slot.changed && s.index === slot.index)) return true;
    return false;
  };

  /**
   * One at a time for each place: while a window is pulled, or its text changes faster than it can be drawn, what came
   * in between is left out. The window is laid out again when the one being drawn is there, and then asks for what it
   * needs by then.
   */
  const request = (key: string, source: string, width: number, height: number, grows: boolean, slot: Slot): void => {
    if (waits(slot)) return;
    const already = waiting.get(key);
    if (already) {
      already.push(slot);
      return;
    }
    const slots = [slot];
    waiting.set(key, slots);
    void render(source, width, height, grows)
      .then(
        (picture): Drawn => picture ?? 'empty',
        (err: unknown): Drawn => {
          console.warn('[vr-lobby] HTML could not be drawn:', err);
          return 'failed';
        },
      )
      .then((drawn) => {
        waiting.delete(key);
        keep(key, drawn);
        if (typeof drawn !== 'string') for (const s of slots) shownIn(s.changed)[s.index] = drawn;
        for (const tell of new Set(slots.map((s) => s.changed))) tell();
      });
  };

  return function layoutHtml(p: Pass, el: Extract<UiElement, { type: 'Html' }>, x: number, y: number, w: number): number {
    const index = counted.get(p) ?? 0;
    counted.set(p, index + 1);
    const grows = el.room !== undefined;
    const height = el.room ?? el.height;
    const given = height > 0 ? Math.round(Math.min(HTML_MAX_HEIGHT, height)) : 0;
    const width = Math.floor(w);
    const font = TYPE.label;
    const say = (message: string, color: string): number => {
      p.ops.push({ op: 'text', x, y: y + font.line / 2, text: message, size: font.size, weight: font.weight, color, align: 'left' });
      return Math.max(given, font.line);
    };
    const picture = (drawn: Picture): number => {
      p.ops.push({ op: 'image', x, y, w: drawn.width, h: drawn.height, image: drawn.image });
      return drawn.height;
    };

    if (el.source.trim() === '' || width < HTML_ZOOM) return 0;
    if (index >= MAX_PER_WINDOW) return say(`A window shows ${MAX_PER_WINDOW} HTML parts at most`, PALETTE.muted);
    const key = `${width} ${given}${grows ? '+' : ''} ${el.source}`;
    const drawn = done.get(key);
    if (drawn === undefined) {
      request(key, el.source, width, given, grows, { changed: p.changed, index });
      const before = last.get(p.changed)?.[index];
      if (!before) return say('Drawing…', PALETTE.muted);
      // At its own size and cut off where the room ends, so that it does not lie over what is beside or under it.
      const h = given > 0 && !grows ? Math.min(given, before.height) : before.height;
      p.ops.push({ op: 'image', x, y, w: Math.min(width, before.width), h, image: before.image, cut: true });
      return Math.max(given, h);
    }
    // The newest last: what was used longest ago is dropped first.
    done.delete(key);
    done.set(key, drawn);
    if (drawn === 'failed') return say('This HTML cannot be drawn', PALETTE.warn);
    if (drawn === 'empty') return say('This HTML shows nothing', PALETTE.muted);
    shownIn(p.changed)[index] = drawn;
    return picture(drawn);
  };
}

/** Lays the element out in a column at `x`,`y`, `w` across, and returns its height. */
export const layoutHtml = createHtmlLayout(renderInBrowser);
