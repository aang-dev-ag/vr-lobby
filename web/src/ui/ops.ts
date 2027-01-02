import type { UiElement } from './elements.ts';
import type { StatusIcon } from './status.ts';
import type { Measure } from './text.ts';
import type { VideoSlots } from './video.ts';

/** What a layout is made of. Apart from layout.ts, so that an element with a module of its own can add to it. */

export type Op =
  /** `hit`: the region this is the face of, lit while it is pointed at; -1 for none. */
  | { op: 'box'; x: number; y: number; w: number; h: number; r: number; fill: string; stroke: string; hit: number }
  /** Placed by the middle of its line. */
  | { op: 'text'; x: number; y: number; text: string; size: number; weight: number; color: string; align: 'left' | 'center' | 'right'; italic?: boolean; mono?: boolean }
  | { op: 'bar'; x: number; y: number; w: number; h: number; frac: number; color: string }
  | { op: 'switch'; x: number; y: number; w: number; h: number; on: boolean }
  | { op: 'slider'; x: number; y: number; w: number; frac: number }
  | { op: 'icon'; x: number; y: number; size: number; icon: StatusIcon; color: string }
  /** A picture that is ready to be drawn. `cut`: `w` by `h` of it from its top left, at its own size, in place of all of it. */
  | { op: 'image'; x: number; y: number; w: number; h: number; image: CanvasImageSource; cut?: true }
  /** A tile of controls.ts, lit like a box while it is pointed at. */
  | { op: 'tile'; x: number; y: number; w: number; h: number; label: string; selected: boolean; picture?: HTMLCanvasElement; swatch: readonly string[]; hit: number }
  /** A place the window lays something of its own over, such as a video; nothing is drawn for it. */
  | { op: 'live'; x: number; y: number; w: number; h: number; slot: string };

export interface Hit {
  x: number;
  y: number;
  w: number;
  h: number;
  press?: () => void;
  /** Only the panel's owner may press it (`UiElement` in elements.ts says when). */
  ownerOnly?: true;
  /** A slider: `min` at `trackX`, `max` at `trackX + trackW`. */
  slide?: { trackX: number; trackW: number; min: number; max: number; step?: number | undefined; set: (value: number) => void; done?: ((kept: boolean) => void) | undefined };
  /** A text field: tap to focus/place caret, drag to select a range. `dx`,`dy` are relative to `x`,`y`. */
  select?: {
    offsetAt(dx: number, dy: number): number;
    set(start: number, end: number): void;
    /** Tap (no drag) while inactive; omitted when already active so a tap places the caret. */
    tap?: () => void;
  };
  /** The element's `key`. */
  key?: string;
  /** Shown in the window bar while hovered, e.g. a link destination. */
  hint?: string;
}

export interface Size {
  w: number;
  h: number;
}

/** Where something with an identity starts, so that a reader can be kept looking at it. */
export interface Mark {
  id: number;
  y: number;
}

export interface Layout {
  width: number;
  height: number;
  ops: Op[];
  hits: Hit[];
  marks?: Mark[];
}

/** What an element that lays itself out in a module of its own adds to. */
export interface Pass {
  measure: Measure;
  ops: Op[];
  hits: Hit[];
  marks?: Mark[];
  /**
   * Call when something that was not there yet has arrived, such as a picture that was loading: the
   * elements are laid out again. Never during the layout itself, and only once for one arrival; what
   * was loaded is kept by the module that loaded it, so that the next layout finds it.
   */
  changed: () => void;
  /** The window's videos; none where elements are laid out without one. */
  videos?: VideoSlots | undefined;
  /** Called when the player activates a clickable link inside `Markdown` or `Transcript`. */
  onLink?: ((href: string, label: string) => void) | undefined;
  /** What `flex.ts` measured, by element and width, so that nothing is measured twice. */
  sizes?: Map<UiElement, Map<number, Readonly<Size>>>;
}
