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
  | { type: 'Button'; label: string; style: ButtonStyle; press?: () => void }
  | { type: 'Toggle'; label: string; on: boolean; set?: (on: boolean) => void }
  | { type: 'Slider'; label: string; value: number; min: number; max: number; set?: (value: number) => void }
  | { type: 'Status'; activity: string; detail: string }
  /** A document in Markdown (markdown.ts). */
  | { type: 'Markdown'; source: string }
  /** HTML and CSS drawn as a still picture (html.ts). `height`: logical pixels, 0 to fit the content. */
  | { type: 'Html'; source: string; height: number }
  /** A film or a live picture, by the name the lobby knows it under or by its address (video.ts). */
  | { type: 'Video'; source: string; caption: string };

export interface UiContent {
  title: string;
  children: readonly UiElement[];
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
