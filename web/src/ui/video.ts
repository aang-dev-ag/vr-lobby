import type { UiContent, UiElement } from './elements.ts';
import type { Pass } from './ops.ts';
import { fitTail, fitText, head, wrapText } from './text.ts';
import { PALETTE, SPACE, TYPE } from './theme.ts';

/**
 * A video in a window, as far as the layout goes: the place for its picture, its buttons and its
 * caption. The picture itself is not drawn onto the window's canvas. The layout names a slot there, and
 * videoPlayer.ts puts a mesh with the video over it.
 */

/**
 * The videos the room has by name, such as the shared screens. A source's element plays a stream
 * (`srcObject`); a window plays that stream in an element of its own, so pausing there stops nothing
 * elsewhere.
 */
export interface VideoSources {
  /** The names that can be used now. They are shown to agents, so they say nothing private. */
  videoNames(): readonly string[];
  videoNamed(name: string): HTMLVideoElement | null;
}

export interface VideoButton {
  label: string;
  /** Written after the label, and cut at its start where it does not fit: the end of a host names it. */
  host?: string;
  primary?: boolean;
  press: () => void;
}

/** What the player of one video wants laid out. */
export interface VideoView {
  /** Names the place where the picture goes; undefined where there is never one. */
  slot?: string;
  /** Width over height. */
  aspect: number;
  /** In the picture's place; the picture covers it. */
  message: string;
  buttons: readonly VideoButton[];
}

/** The videos of one window. */
export interface VideoSlots {
  /** The video of `source`, or null when the window shows as many as it can. */
  use(source: string): VideoView | null;
}

export const MAX_VIDEOS = 4;
/** A tall picture is made narrower rather than higher than this. */
const MAX_PICTURE_H = 720;

/** Anything that reads as an address rather than a name such as `my-screen:c1`. */
export const isAddress = (source: string): boolean => /^\s*(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|data:|blob:|javascript:|file:)/i.test(source);

/** The address to play, or null for anything but a plain https one. */
export function playableAddress(source: string): URL | null {
  try {
    const url = new URL(source.trim());
    return url.protocol === 'https:' && url.username === '' && url.password === '' ? url : null;
  } catch {
    return null;
  }
}

function videosIn(children: readonly UiElement[]): string[] {
  return children.flatMap((el) => {
    if (el.type === 'Video') return [el.source];
    return 'children' in el ? videosIn(el.children) : [];
  });
}

/**
 * The screens of this player's own computers that it shows. A window with any is shared only by its player's press;
 * one with any other video, the friend's screen included, is shared like the rest.
 */
export const ownScreensIn = (content: UiContent): string[] => videosIn(content.children).filter((name) => /^(my-screen|bridge:)/.test(name));

/** What an agent should know of the videos in its window. */
export function videoProblems(content: UiContent, sources: VideoSources | undefined): string[] {
  const used = videosIn(content.children);
  const names = sources?.videoNames() ?? [];
  const there = names.length > 0 ? `there are: ${names.join(', ')}` : 'there are none right now (a screen has a name once it is shared or shown)';
  const problems = used.flatMap((source) => {
    if (isAddress(source)) return playableAddress(source) ? [] : ['Video: only https:// addresses can be played'];
    return names.includes(source) ? [] : [`there is no video source "${head(source, 60)}"; ${there}; or give an https:// address`];
  });
  if (used.length > MAX_VIDEOS) problems.push(`a window shows at most ${MAX_VIDEOS} videos; the rest say so`);
  return [...new Set(problems)];
}

function lines(p: Pass, text: string, x: number, y: number, w: number, maxLines: number, align: 'left' | 'center'): number {
  const font = TYPE.label;
  const wrapped = wrapText(text, font, w, maxLines, p.measure);
  wrapped.forEach((line, i) => {
    p.ops.push({ op: 'text', x: align === 'center' ? x + w / 2 : x, y: y + font.line * (i + 0.5), text: line, size: font.size, weight: font.weight, color: PALETTE.muted, align });
  });
  return wrapped.length * font.line;
}

function buttonRow(p: Pass, buttons: readonly VideoButton[], x: number, y: number, w: number): void {
  const font = TYPE.button;
  const each = (w - SPACE.gap * (buttons.length - 1)) / buttons.length;
  buttons.forEach((b, i) => {
    const bx = x + i * (each + SPACE.gap);
    const room = each - 32;
    const label = b.host === undefined ? fitText(b.label, font, room, p.measure) : b.label + fitTail(b.host, font, room - p.measure(b.label, font), p.measure);
    p.hits.push({ x: bx, y, w: each, h: SPACE.button, press: b.press });
    p.ops.push({ op: 'box', x: bx, y, w: each, h: SPACE.button, r: SPACE.radius, fill: b.primary ? PALETTE.primary : PALETTE.button, stroke: '', hit: p.hits.length - 1 });
    p.ops.push({ op: 'text', x: bx + each / 2, y: y + SPACE.button / 2 + 1, text: label, size: font.size, weight: font.weight, color: PALETTE.ink, align: 'center' });
  });
}

/** Lays the element out in a column at `x`,`y`, `w` across, and returns its height. */
export function layoutVideo(p: Pass, el: Extract<UiElement, { type: 'Video' }>, x: number, y: number, w: number): number {
  const view = p.videos ? p.videos.use(el.source) : undefined;
  if (!view) return lines(p, view === null ? `A window shows at most ${MAX_VIDEOS} videos` : 'Video cannot be shown here', x, y, w, 3, 'left');

  let width = w;
  let height = w / view.aspect;
  if (height > MAX_PICTURE_H) {
    height = MAX_PICTURE_H;
    width = height * view.aspect;
  }
  const left = x + (w - width) / 2;
  p.ops.push({ op: 'box', x: left, y, w: width, h: height, r: 0, fill: PALETTE.modal, stroke: '', hit: -1 });
  const fits = Math.floor((height - SPACE.gap) / TYPE.label.line);
  if (view.message !== '' && fits > 0) {
    const inner = width - SPACE.cardPad * 2;
    const count = wrapText(view.message, TYPE.label, inner, fits, p.measure).length;
    lines(p, view.message, left + SPACE.cardPad, y + (height - count * TYPE.label.line) / 2, inner, fits, 'center');
  }
  if (view.slot !== undefined) p.ops.push({ op: 'live', x: left, y, w: width, h: height, slot: view.slot });

  let h = height;
  if (view.buttons.length > 0) {
    buttonRow(p, view.buttons, x, y + h + SPACE.gap, w);
    h += SPACE.gap + SPACE.button;
  }
  if (el.caption !== '') h += SPACE.gap / 2 + lines(p, el.caption, x, y + h + SPACE.gap / 2, w, 3, 'left');
  return h;
}
