import type { StatusIcon } from './status.ts';
import type { Tone, TYPE } from './theme.ts';

/**
 * What a window, a notice or a card is made of. Plain data with callbacks: a feature builds it with the
 * functions below, and `openui/` builds the same from what an agent wrote. Every string is drawn as
 * text and never read as anything else.
 *
 * The set only grows: nothing changes its meaning or goes away, because an agent's program written
 * against it has to keep working (docs/UI-COMPONENTS.md, "Rules of the library").
 */

export const LIBRARY_VERSION = 2;

export type ButtonStyle = 'normal' | 'primary' | 'danger';

export type TextAlign = 'left' | 'center' | 'right';
/** Where text that is too long is cut: at its `end`, at its `start` (the newest stays), or in the `middle` (both ends stay). */
export type Cut = 'end' | 'start' | 'middle';

/** What an element in a `Flex` asks of it, in canvas pixels. */
export interface Sizing {
  /** Its share of the spare room along the parent's direction. */
  grow?: number;
  width?: number;
  height?: number;
}

/**
 * `ownerOnly`: the friend who is shown the window may not press it (guest.ts). For the owner's say over their own
 * computer and secrets alone: approving commands and file changes, lending, stored keys. Never for a game or an agent.
 */
export type UiElement = ElementKind & { sizing?: Sizing; ownerOnly?: true };

type ElementKind =
  | { type: 'Column' | 'Row' | 'List'; children: readonly UiElement[] }
  /**
   * A flexible row or column (flex.ts): the lobby's own, for a layout that says where things stand
   * (the panel a player's agent writes). Lengths are canvas pixels.
   */
  | {
      type: 'Flex';
      direction: 'row' | 'column';
      children: readonly UiElement[];
      gap: number;
      padding: number;
      justify: 'start' | 'center' | 'between' | 'end';
      align: 'start' | 'center' | 'end' | 'stretch';
      /** A row whose children do not fit side by side goes on in further lines under it, as words do. */
      wrap?: boolean;
    }
  | { type: 'Card'; title: string; children: readonly UiElement[] }
  /** `font`: a size of the theme other than the element's own; `lines`: at most so many. */
  | { type: 'Title' | 'Text' | 'Label' | 'Badge'; text: string; tone: Tone; font?: keyof typeof TYPE; lines?: number; align?: TextAlign; cut?: Cut }
  | { type: 'Value'; value: string; caption: string; tone: Tone; font?: keyof typeof TYPE; align?: TextAlign }
  /** `value`: 0..1. */
  | { type: 'Progress'; value: number; caption: string; tone: Tone }
  | { type: 'Divider' }
  /** `size`: so much room in a `Flex`; without it, it takes the spare room there. */
  | { type: 'Spacer'; size?: number }
  | { type: 'Item'; title: string; detail: string; press?: () => void }
  /**
   * One of several to choose from by how it looks: a picture, or its colours from top to bottom while there
   * is none, over its name. The lobby's own: agents do not write it.
   */
  | { type: 'Tile'; label: string; selected: boolean; picture?: HTMLCanvasElement; swatch: readonly string[]; press?: () => void; key?: string }
  /**
   * `on`: what it starts or stops goes on now. `key`: the same control from one content to the next, so
   * that a press survives a change that left it where it is; without it every change drops the press.
   * `icon`: a square button with that sign in place of its label. The lobby's own: agents do not write it.
   */
  | { type: 'Button'; label: string; style: ButtonStyle; on?: boolean; press?: () => void; key?: string; cut?: Cut; icon?: StatusIcon }
  | { type: 'Toggle'; label: string; on: boolean; set?: (on: boolean) => void; key?: string }
  /**
   * `shown`: the value in words; `step`: it takes only `min` and whole steps from it. `done`: it was let
   * go (true), or what was held is gone (false).
   */
  | { type: 'Slider'; label: string; value: number; min: number; max: number; set?: (value: number) => void; key?: string; shown?: string; step?: number; done?: (kept: boolean) => void }
  /** `word` and `tone` in place of the activity's own; an empty `word` is a lamp. */
  | { type: 'Status'; activity: string; detail: string; word?: string; tone?: Tone }
  /** Text the player types or dictates: pressing it starts that. For the game's own windows only. */
  | {
      type: 'Field';
      label: string;
      value: string;
      active: boolean;
      press?: () => void;
      /** Caret or selected UTF-16 range `[start, end]` while active. */
      selection?: readonly [number, number];
      /** Tap or drag inside the field sets `[start, end]` (`start <= end`). */
      onSelect?: (start: number, end: number) => void;
      /** Inline Clear button while active. */
      onClear?: () => void;
      /** Inline Done button while active. */
      onDone?: () => void;
      /** Stable identity across re-layouts so drag selection survives re-renders. */
      key?: string;
    }
  /** A document in Markdown (markdown.ts). */
  | { type: 'Markdown'; source: string; baseUrl?: string; allowLocalLinks?: boolean }
  /**
   * HTML and CSS drawn as a still picture (html.ts). `height`: logical pixels, 0 to fit the content. `room`: what its
   * window has for it since the player pulled it to a size (htmlRoom.ts); it then counts in place of `height`.
   */
  | { type: 'Html'; source: string; height: number; room?: number }
  /** A film or a live picture, by the name the lobby knows it under or by its address (video.ts). */
  | { type: 'Video'; source: string; caption: string }
  /** A conversation or a log, a row to a line (transcript.ts). The lobby's own: agents do not write it. */
  | { type: 'Transcript'; lines: readonly TranscriptLine[]; empty: string; allowLocalLinks?: boolean };

export interface TranscriptLine {
  /** `who`: a name over what was said; `thought` and `log`: what an agent thought and did; `divider`: a section break. */
  kind: 'who' | 'text' | 'thought' | 'log' | 'divider';
  text: string;
  /** `agent`, `user`, and `friend` colour a name, `warn` marks what failed, `muted` what did not come through, `good`/`accent` log status. */
  tone?: 'agent' | 'user' | 'friend' | 'warn' | 'muted' | 'good' | 'accent';
  /** The message it is of, the same for all its lines: what a reader looks at stays put by it. */
  id?: number;
  /** Of a long one only this many of its last rows. */
  keep?: number;
  /** Lay `text` out as Markdown (markdown.ts) instead of plain text. */
  markdown?: boolean;
  /** Short timestamp (e.g. `01:12`) shown muted beside `who` or in a `thought` header. */
  at?: string;
  /** Compact right-aligned status text on a `log` row (e.g. `running`, `done`, `failed`). */
  badge?: string;
}

/** A small button of a window's bar, or of the row under it. */
export interface BarButton {
  /** The same from one content to the next for the same button, so that a press survives a change. */
  id: string;
  label: string;
  /** Switched on: what it stands for shows. */
  on?: boolean;
  /** As for an element (`UiElement`). */
  ownerOnly?: true;
  /** Draws the eye, as to what changed since it was last seen. */
  tone?: Tone;
  /** What it does is dangerous, or the thing to do; `tone` colours the word only. */
  style?: ButtonStyle;
  /** A line round it in its `tone`: a lasting sign. */
  edged?: boolean;
  /** It is not there, but its room stays, so that what is beside it does not move under a pointer. */
  gone?: boolean;
  /** In the row under the bar: it stands at the right end, whatever else comes or goes. */
  right?: boolean;
  /** In the row under the bar: it begins another row. */
  newRow?: boolean;
  /** In the row under the bar: it answers while a question is up. */
  overDialog?: boolean;
  /** Said at the right of the bar while it is pointed at. */
  hint?: string;
  /** Without it the button cannot be pressed. */
  press?: () => void;
}

/**
 * What a window shows. All but `title` and `children` is for the lobby's own windows: agents write
 * those two only.
 */
export interface UiContent {
  title: string;
  children: readonly UiElement[];
  /** A second line in the bar, under the title. */
  subtitle?: string;
  /** A few words at the right of the bar: what it is doing, whose it is, which page of how many. */
  tag?: { text: string; tone?: Tone | 'other' };
  /** Said in place of the tag while the window's background is pointed at. */
  hint?: string;
  /** Buttons in the bar, left of the close button. */
  bar?: readonly BarButton[];
  /** A row of buttons under the bar. */
  chips?: readonly BarButton[];
  /** Stays over the content, which scrolls under it: words to read, or a field that is always at hand. */
  header?: readonly UiElement[];
  /** Stays under the content, which scrolls above it. */
  footer?: readonly UiElement[];
  /** The close button is not there now; its room stays. */
  noClose?: boolean;
  /** A question over the content: until it goes, only it and the bar answer. */
  dialog?: readonly UiElement[];
  /** The line round the question's card. */
  dialogTone?: Tone;
  /** Its edge: `selected` for the one the player talks to, `other` for another player's. */
  edge?: 'selected' | 'other';
}

/** The same element, pressed by the window's owner alone (see `UiElement`). */
export const ownerOnly = (element: UiElement): UiElement => ({ ...element, ownerOnly: true });
export const Window = (title: string, children: readonly UiElement[]): UiContent => ({ title, children });

export const Column = (children: readonly UiElement[]): UiElement => ({ type: 'Column', children });
export const Row = (children: readonly UiElement[]): UiElement => ({ type: 'Row', children });
export const List = (children: readonly UiElement[]): UiElement => ({ type: 'List', children });
export const Card = (title: string, children: readonly UiElement[]): UiElement => ({ type: 'Card', title, children });
export const Title = (text: string, tone: Tone = 'plain'): UiElement => ({ type: 'Title', text, tone });
export const Text = (text: string, tone: Tone = 'plain'): UiElement => ({ type: 'Text', text, tone });
export const Label = (text: string, tone: Tone = 'muted'): UiElement => ({ type: 'Label', text, tone });
export const Badge = (text: string, tone: Tone = 'accent'): UiElement => ({ type: 'Badge', text, tone });
export const Value = (value: string, caption = '', tone: Tone = 'plain'): UiElement => ({ type: 'Value', value, caption, tone });
export const Progress = (value: number, caption = '', tone: Tone = 'accent'): UiElement => ({ type: 'Progress', value, caption, tone });
export const Divider = (): UiElement => ({ type: 'Divider' });
export const Spacer = (): UiElement => ({ type: 'Spacer' });
export const Item = (title: string, detail = '', press?: () => void): UiElement => ({ type: 'Item', title, detail, ...(press ? { press } : {}) });
export const Button = (label: string, press?: () => void, style: ButtonStyle = 'normal'): UiElement => ({ type: 'Button', label, style, ...(press ? { press } : {}) });
export const Toggle = (label: string, on: boolean, set?: (on: boolean) => void): UiElement => ({ type: 'Toggle', label, on, ...(set ? { set } : {}) });
export const Slider = (label: string, value: number, min: number, max: number, set?: (value: number) => void): UiElement => ({
  type: 'Slider',
  label,
  value,
  min,
  max,
  ...(set ? { set } : {}),
});
export const Status = (activity: string, detail = ''): UiElement => ({ type: 'Status', activity, detail });
export interface FieldOptions {
  selection?: readonly [number, number];
  onSelect?: (start: number, end: number) => void;
  onClear?: () => void;
  onDone?: () => void;
  key?: string;
}

export const Field = (label: string, value: string, active: boolean, press?: () => void, options?: FieldOptions): UiElement => ({
  type: 'Field',
  label,
  value,
  active,
  ...(press ? { press } : {}),
  ...options,
});
export const Markdown = (source: string, options?: { baseUrl?: string | undefined; allowLocalLinks?: boolean | undefined }): UiElement => ({
  type: 'Markdown',
  source,
  ...(options?.baseUrl ? { baseUrl: options.baseUrl } : {}),
  ...(options?.allowLocalLinks ? { allowLocalLinks: true } : {}),
});
export const Html = (source: string, height = 0): UiElement => ({ type: 'Html', source, height });
export const Video = (source: string, caption = ''): UiElement => ({ type: 'Video', source, caption });
export const Transcript = (lines: readonly TranscriptLine[], empty = '', allowLocalLinks = false): UiElement => ({
  type: 'Transcript',
  lines,
  empty,
  ...(allowLocalLinks ? { allowLocalLinks: true } : {}),
});
