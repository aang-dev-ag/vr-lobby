import type { Tone } from './theme.ts';

/**
 * What a window, a notice or a card is made of. Plain data with callbacks: a feature builds it with the
 * functions below, and `openui/` builds the same from what an agent wrote. Every string is drawn as
 * text and never read as anything else.
 *
 * The set only grows: nothing changes its meaning or goes away, because an agent's program written
 * against it has to keep working (docs/COMMON-UI.md §5.2).
 */

export const LIBRARY_VERSION = 2;

export type ButtonStyle = 'normal' | 'primary' | 'danger';

export type UiElement =
  | { type: 'Column' | 'Row' | 'List'; children: readonly UiElement[] }
  | { type: 'Card'; title: string; children: readonly UiElement[] }
  | { type: 'Title' | 'Text' | 'Label' | 'Badge'; text: string; tone: Tone }
  | { type: 'Value'; value: string; caption: string; tone: Tone }
  /** `value`: 0..1. */
  | { type: 'Progress'; value: number; caption: string; tone: Tone }
  | { type: 'Divider' | 'Spacer' }
  | { type: 'Item'; title: string; detail: string; press?: () => void }
  /** `on`: what it starts or stops goes on now. */
  | { type: 'Button'; label: string; style: ButtonStyle; on?: boolean; press?: () => void }
  | { type: 'Toggle'; label: string; on: boolean; set?: (on: boolean) => void }
  | { type: 'Slider'; label: string; value: number; min: number; max: number; set?: (value: number) => void }
  | { type: 'Status'; activity: string; detail: string }
  /** A document in Markdown (markdown.ts). */
  | { type: 'Markdown'; source: string }
  /** HTML and CSS drawn as a still picture (html.ts). `height`: logical pixels, 0 to fit the content. */
  | { type: 'Html'; source: string; height: number }
  /** A film or a live picture, by the name the lobby knows it under or by its address (video.ts). */
  | { type: 'Video'; source: string; caption: string }
  /** A conversation or a log, a row to a line (transcript.ts). The lobby's own: agents do not write it. */
  | { type: 'Transcript'; lines: readonly TranscriptLine[]; empty: string };

export interface TranscriptLine {
  /** `who`: a name over what was said; `thought` and `log`: what an agent thought and did. */
  kind: 'who' | 'text' | 'thought' | 'log';
  text: string;
  /** `agent` and `user` colour a name, `warn` marks what failed, `muted` what did not come through. */
  tone?: 'agent' | 'user' | 'warn' | 'muted';
  /** The message it is of, the same for all its lines: what a reader looks at stays put by it. */
  id?: number;
  /** Of a long one only this many of its last rows. */
  keep?: number;
}

/** A small button of a window's bar, or of the row under it. */
export interface BarButton {
  /** The same from one content to the next for the same button, so that a press survives a change. */
  id: string;
  label: string;
  /** Switched on: what it stands for shows. */
  on?: boolean;
  /** Draws the eye, as to what changed since it was last seen. */
  tone?: Tone;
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
  /** Buttons in the bar, left of the share switch. */
  bar?: readonly BarButton[];
  /** A row of buttons under the bar. */
  chips?: readonly BarButton[];
  /** Stays under the content, which scrolls above it. */
  footer?: readonly UiElement[];
  /** A question over the content: until it goes, only it and the bar answer. */
  dialog?: readonly UiElement[];
  /** Its edge: `selected` for the one the player talks to, `other` for another player's. */
  edge?: 'selected' | 'other';
}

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
export const Markdown = (source: string): UiElement => ({ type: 'Markdown', source });
export const Html = (source: string, height = 0): UiElement => ({ type: 'Html', source, height });
export const Video = (source: string, caption = ''): UiElement => ({ type: 'Video', source, caption });
export const Transcript = (lines: readonly TranscriptLine[], empty = ''): UiElement => ({ type: 'Transcript', lines, empty });
