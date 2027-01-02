import type { SoundLevel } from './soundOptions.ts';
import * as THREE from 'three';
import type { Placement } from '../protocol/controlMessages.ts';
import { openSpot } from '../scene/openSpot.ts';
import { drawOps, type Ctx2D } from './draw.ts';
import { asGuest, guestActing, type GuestInput } from './guest.ts';
import type { BarButton, UiContent } from './elements.ts';
import { FlatPanel, type Aim, type Grip } from './flatPanel.ts';
import { defaultMeasure } from './fonts.ts';
import { CHIPS_PX, frameOf, framePartAt, GRIP_PX, HEADER_PX, inside, paintFrame, type Frame } from './frame.ts';
import { LAYERS } from './layers.ts';
import { hitAt, layoutElements, slideTo, type Hit, type Layout } from './layout.ts';
import { giveRoom, hasHtml } from './htmlRoom.ts';
import type { Mark } from './ops.ts';
import type { Picture } from './mirror.ts';
import { paintGrip, paintPanel, paintScrollbar, roundRect, thumbLength, type Rect } from './paint.ts';
import type { Shareable } from './share.ts';
import { makeStand, type Stand } from './stand.ts';
import type { Measure } from './text.ts';
import { PALETTE, SPACE, toneColor, TYPE, WINDOW_M, WINDOW_PX } from './theme.ts';
import { VideoSet, type LiveOp, type VideoFrame, type VideoOptions } from './videoPlayer.ts';

/**
 * A window in the room. The host's frame is its bar with the title and its buttons, and the grip in its
 * corner (frame.ts); what is inside is a list of elements. It is made larger or smaller by the grip, and
 * scrolled with the stick while pointing at it, or by its scrollbar. It is moved and shown to the friend by
 * its gizmo (movable.ts, share.ts), and its bar says when the friend sees it. How it answers the pointer:
 * flatPanel.ts.
 */

export { HEADER_PX, CHIPS_PX };
/** At most this much of the content shows; the rest scrolls. */
export const VIEW_PX = 960;
const MIN_BODY_PX = 90;
export const MIN_SCALE = 0.5;
export const MAX_SCALE = 1.8;
/** Between the top of a thing and the window that belongs to it. */
const ANCHOR_GAP_M = 0.08;
/** A window that reflows is as wide and tall as these allow, unless it says otherwise. */
const LIMITS = { width: [560, 1600], view: [200, 1400] } as const;
/** And one with HTML in it, which may be a low strip or a wide board. */
const HTML_LIMITS = { width: [560, 2048], view: [120, 1400] } as const;

/**
 * A number is the content's; `head:`, `foot:` and `ask:` are the header's, the footer's and the dialog's; `key:` is an element
 * that says which it is, wherever it stands; `scroll` is the scrollbar.
 */
export type WindowPart = 'close' | 'bar' | 'resize' | 'body' | 'scroll' | `bar:${string}` | `chip:${string}` | `head:${number}` | `foot:${number}` | `ask:${number}` | `key:${string}` | number;

/**
 * Where a thing is, for a window that stands above it: writes its top into `out`, and returns
 * `false` when it is gone. Returning a finite number sets the window's horizontal facing (yaw
 * in radians about +Y) unless billboarding is enabled; `true` keeps the facing it opened with.
 */
export type Anchor = (out: THREE.Vector3) => boolean | number;

/**
 * Whether it turns to whoever looks at it, every frame: `true` about the vertical only, so that it stays upright;
 * `tilt` also leans down to them, for one that hangs over their eyes.
 */
export type Billboard = boolean | 'tilt';
/** It leans no further than this (the tangent of the angle), also for somebody right under it. */
const MAX_LEAN = 1;

export interface UiWindowOptions {
  /** Whether the friend can scroll this window together with its owner (default false). */
  sharedScroll?: boolean;
  onSharedScroll?: (on: boolean) => void;
  /** The player pressed the close button. Without it there is none. */
  onClose?: () => void;
  /** Without a canvas (a test in Node) text is measured roughly. */
  measure?: Measure;
  /** What a `Video` element can show. */
  videos?: VideoOptions;
  /**
   * `approval`: the frame of a question only the player may answer, seen through whatever stands before it.
   * Nothing an agent writes can ask for it.
   */
  frame?: 'approval';
  /**
   * Who keeps whether it is shared, where that is not the window itself. Such a window has no picture, so
   * that it is never also mirrored as video (share.ts): what it sends is its owner's to choose.
   */
  sharing?: { shared(): boolean };
  /**
   * What the grip does: `scale` makes all of it larger, `reflow` gives the content more room. `false`:
   * there is no grip. A window with HTML in it always reflows.
   */
  resizable?: 'scale' | 'reflow' | false;
  /** How wide its canvas is, and how much of the content shows at most. */
  widthPx?: number;
  viewPx?: number;
  /** The content always has `viewPx` of room. */
  fixedHeight?: boolean;
  /** For a transcript: it opens at the end, goes with what is added while there, and else stays at what is read. */
  stickToEnd?: boolean;
  /** The content is also scrolled by pulling it. */
  dragScroll?: boolean;
  /** The canvas to paint on, for an owner that shows it flat before there is a window. */
  canvas?: HTMLCanvasElement | null;
  /** Asked when a press begins; false and it does nothing, as for a question that has only just come up. */
  pressable?: () => boolean;
  /** Metres to a canvas pixel at its ordinary size. */
  metresPerPx?: number;
  limits?: { width: readonly [number, number]; view: readonly [number, number] };
  /** True while the friend must wait, as when the owner is typing in one of its fields. */
  guestWaits?: () => boolean;
  /** It was pressed where there is no control. */
  onSelect?: () => void;
  /** The player scrolled it. */
  onScroll?: () => void;
  /** The player pulled it to another size. */
  onResize?: () => void;
  /** The player activated a clickable link in `Markdown` or `Transcript`. */
  onLink?: (href: string, label: string) => void;
}

const EMPTY: Layout = { width: 0, height: 0, ops: [], hits: [] };

const named = (hit: Hit, otherwise: WindowPart): WindowPart => (hit.key === undefined ? otherwise : `key:${hit.key}`);

const sameSlide = (a: Hit['slide'], b: Hit['slide']): boolean => a?.min === b?.min && a?.max === b?.max && a?.step === b?.step && a?.trackW === b?.trackW && a?.trackX === b?.trackX;

export class UiWindow extends FlatPanel<WindowPart> implements Shareable {
  private readonly measure: Measure;
  private content: UiContent = { title: '', children: [] };
  private layout: Layout = EMPTY;
  private head: Layout = EMPTY;
  /** The `done` of the slider that is held. */
  private slid: ((kept: boolean) => void) | undefined;
  /** Called when an in-progress drag is dropped by a relayout or dialog. */
  private onDrop: (() => void) | undefined;
  private foot: Layout = EMPTY;
  private ask: Layout | null = null;
  private frame!: Frame;
  /** Changes with the content, so that a press that began on another content does nothing. */
  private version = 0;
  private pressedVersion = 0;
  /** Changes when the same content is laid out again, because something of it has arrived. */
  private revision = 0;
  private disposed = false;
  private scale = 1;
  private widthPx: number;
  private viewPx: number;
  /** There is HTML in it. */
  private html = false;
  /** It was given a size: with HTML in it, it is as tall as that, also where the content is not. */
  private sized = false;
  private scrollY = 0;
  private sizing = false;
  private carried = false;
  private anchor: Anchor | null = null;
  private billboard: Billboard = false;
  /** What it followed as it was taken, for a press of its gizmo that does not move it. */
  private taken: { anchor: Anchor | null; billboard: Billboard } | null = null;
  private anchorFaced = false;
  /** Where it was put, it hangs no lower than this when it grows, as when a picture has arrived. */
  private floor = -Infinity;
  private standing = false;
  private stand: Stand | null = null;
  private standSize = '';
  private readonly videos: VideoSet;
  /** Where the layout left room for videos. */
  private slots: LiveOp[] = [];
  /** What its player chose, if they did; else `byDefault` counts. */
  private chosenShared: boolean | null = null;
  private sharedScrollOn = false;
  private byDefault = false;
  /** Whether the bar as laid out says it is shared. */
  private drawnShared = false;
  /** Both are only for reading a pose out. */
  private readonly tmpTurn = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler();
  private readonly at = new THREE.Vector3();
  private readonly right = new THREE.Vector3();

  constructor(private readonly options: UiWindowOptions) {
    super({ ...(options.canvas === undefined ? {} : { canvas: options.canvas }), ...(options.frame === 'approval' ? { overlay: LAYERS.approval } : {}) });
    this.measure = options.measure ?? defaultMeasure();
    this.widthPx = options.widthPx ?? WINDOW_PX;
    this.viewPx = options.viewPx ?? VIEW_PX;
    this.sharedScrollOn = options.sharedScroll === true;
    this.videos = new VideoSet(options.videos ?? {}, () => this.relayout());
    this.group.add(this.videos.group);
    this.setContent({ title: '', children: [] });
  }

  /** Height of the whole window in canvas pixels. */
  get heightPx(): number {
    return this.frame.height;
  }

  get title(): string {
    return this.content.title;
  }

  /** The mute and volume of the videos it shows, for its gizmo's menu; null when it shows none with sound. */
  get videoSound(): SoundLevel | null {
    return this.videos.sound;
  }

  setVideoSound(patch: Partial<SoundLevel>): void {
    this.videos.setSound(patch);
  }

  get shared(): boolean {
    return this.options.sharing ? this.options.sharing.shared() : (this.chosenShared ?? this.byDefault);
  }

  /** Its player shows it to the friend, or no longer does. That stays, whatever `shareByDefault` says later. */
  share(on: boolean): void {
    this.chosenShared = on;
  }

  /** Forgets that its player shared it: it now shows something of theirs they did not share with it. */
  askAgain(): void {
    if (this.chosenShared) this.chosenShared = null;
  }

  /** Whether the friend sees it while its player has said nothing about it. */
  shareByDefault(on: boolean): void {
    this.byDefault = on;
  }

  /** Whether scrolling is shared with the friend on this panel (off by default). */
  get sharedScroll(): boolean {
    return this.sharedScrollOn;
  }

  setSharedScroll(on: boolean): void {
    if (this.sharedScrollOn === on) return;
    this.sharedScrollOn = on;
    this.options.onSharedScroll?.(on);
    this.dirty = true;
  }

  /** How wide its canvas is, and how much room its content has, as the player pulled it. */
  get size(): { widthPx: number; viewPx: number } {
    return { widthPx: this.widthPx, viewPx: this.viewPx };
  }

  /** The grip gives its content more room, and does not make it larger. */
  private get reflows(): boolean {
    return this.options.resizable === 'reflow' || (this.options.resizable !== false && this.html);
  }

  /** The size the player gave a window with HTML in it; null while it is as it opened. */
  get pulledSize(): { widthPx: number; viewPx: number } | null {
    return this.sized && this.html ? this.size : null;
  }

  picture(): Picture | null {
    if (this.options.sharing) return null;
    const canvas = this.surface.picture;
    // The canvas has no videos on it; a copy of the window gets them drawn over.
    return canvas && { canvas, over: (ctx) => this.drawVideos(ctx), moving: this.videos.playing };
  }

  placement(): Placement {
    this.group.updateWorldMatrix(true, false);
    const at = this.group.getWorldPosition(this.at);
    const turn = this.tmpEuler.setFromQuaternion(this.group.getWorldQuaternion(this.tmpTurn), 'YXZ');
    return { pos: [at.x, at.y, at.z], yaw: turn.y, pitch: turn.x, size: this.widthM };
  }

  // --- Scrolling.

  private get maxScroll(): number {
    return Math.max(0, this.layout.height - this.frame.body.h);
  }

  /** How far down the content the top of what shows is, in canvas pixels. */
  get scrollTop(): number {
    return this.scrollY;
  }

  set scrollTop(y: number) {
    const next = Math.min(this.maxScroll, Math.max(0, y));
    if (next === this.scrollY) return;
    this.scrollY = next;
    this.dirty = true;
  }

  /** How far the end of the content is below what shows. */
  get scrollFromEnd(): number {
    return this.maxScroll - this.scrollY;
  }

  set scrollFromEnd(y: number) {
    this.scrollTop = this.maxScroll - y;
  }

  /** The `id` of the transcript's message at the top of what shows. */
  get topMark(): number | null {
    return (this.readMark() ?? this.layout.marks?.[0])?.id ?? null;
  }

  /** The last mark at or above the top of what shows. */
  private readMark(): Mark | undefined {
    let found: Mark | undefined;
    for (const mark of this.layout.marks ?? []) {
      if (mark.y > this.scrollY) break;
      found = mark;
    }
    return found;
  }

  private scrollBy(y: number): void {
    const before = this.scrollY;
    this.scrollTop = y;
    if (this.scrollY !== before) this.options.onScroll?.();
  }

  override scroll(dy: number): void {
    if (Number.isNaN(dy)) return;
    this.scrollBy(this.scrollY + dy);
    // The content moved under a pointer that did not.
    this.repoint();
  }

  /** There is more content than shows. */
  get canScroll(): boolean {
    return this.maxScroll > 0;
  }

  /** The plane it is drawn on, centred in `group`. */
  get mesh(): THREE.Mesh {
    return this.surface.mesh;
  }

  /** A short transcript stands at the bottom of its room. */
  private get lead(): number {
    return this.options.stickToEnd && this.layout.marks?.length ? Math.max(0, this.frame.body.h - this.layout.height) : 0;
  }

  // --- The content.

  /**
   * Its top edge stays where it is when it grows or shrinks. Call only when something changed: each call
   * paints it again.
   */
  setContent(content: UiContent): void {
    this.content = content;
    this.html = hasHtml(content.children);
    this.version++;
    this.relayout();
  }

  private readonly relayout = (keep: 'top' | 'middle' = 'top'): void => {
    if (this.disposed) return;
    const before = this.surface.size.h;
    const pressed = this.pressed;
    const region = pressed === null ? undefined : this.regionOf(pressed);
    const was = region && { ...region };
    // What a reader looks at: the end, or the message at the top and how far into it.
    const atEnd = this.options.stickToEnd === true && (this.revision === 0 || this.scrollY >= this.maxScroll - 1);
    const read = this.readMark();

    const inner = this.widthPx - SPACE.pad * 2;
    this.videos.begin();
    this.layout = layoutElements(this.roomyChildren(inner), inner, this.measure, this.arrived, this.videos, this.options.onLink);
    this.videos.end();
    this.slots = this.layout.ops.filter((op): op is LiveOp => op.op === 'live');
    this.foot = this.content.footer ? layoutElements(this.content.footer, inner, this.measure, this.arrived, undefined, this.options.onLink) : EMPTY;
    this.ask = this.content.dialog ? layoutElements(this.content.dialog, inner - SPACE.cardPad * 2, this.measure, this.arrived, undefined, this.options.onLink) : null;
    this.head = this.content.header ? layoutElements(this.content.header, inner, this.measure, this.arrived) : EMPTY;

    let viewH = this.contentRoom();
    // A question is there whole, whatever the content under it takes.
    if (this.ask) viewH = Math.max(viewH, this.ask.height + SPACE.cardPad * 2 - (this.foot.height > 0 ? this.foot.height + SPACE.gap : 0));
    this.frame = frameOf({
      width: this.widthPx,
      viewH,
      footerH: this.foot.height,
      headerH: this.head.height,
      closable: this.options.onClose !== undefined,
      closeGone: this.content.noClose === true,
      shared: (this.drawnShared = this.shared),
      resizable: this.options.resizable !== false,
      // What gives its content more room has its chips find theirs too.
      wrapChips: this.reflows,
      bar: this.content.bar ?? [],
      chips: this.content.chips ?? [],
      measure: this.measure,
    });

    // A press is dropped when something else has come under it, so that it never does what was not aimed at.
    if (pressed !== null) {
      const is = was && this.regionOf(pressed);
      const moved = was && (!is || is.x !== was.x || is.y !== was.y || is.w !== was.w || is.h !== was.h || !sameSlide(was.slide, is.slide));
      if (moved || (this.ask && !this.answersUnderDialog(pressed))) this.letGo();
    }
    this.revision++;
    const same = read && this.layout.marks?.find((m) => m.id === read.id);
    if (atEnd) this.scrollY = this.maxScroll;
    else if (this.options.stickToEnd && read && same) this.scrollY = same.y + (this.scrollY - read.y);
    this.scrollY = Math.min(Math.max(0, this.scrollY), this.maxScroll);
    this.fit();
    if (this.revision > 1 && keep === 'top') this.group.position.y = Math.max(this.group.position.y + (before - this.surface.size.h) / 2, this.floor + this.surface.size.h / 2);
    this.standUp();
    this.repoint();
    this.dirty = true;
  };

  /** The content, where HTML in a window that was pulled to a size has the room that size gives it. */
  private roomyChildren(inner: number): UiContent['children'] {
    const { children } = this.content;
    return this.pulledSize ? giveRoom(children, inner, this.viewPx, this.measure) : children;
  }

  /** How much of the content as laid out shows, before a question over it asks for more. */
  private contentRoom(): number {
    if (this.options.fixedHeight || this.pulledSize) return this.viewPx;
    return Math.min(this.viewPx, Math.max(MIN_BODY_PX, this.layout.height));
  }

  /** What is held does nothing when it is let go; a slider is told that. */
  private letGo(): void {
    this.dropPress();
    const onDrop = this.onDrop;
    this.onDrop = undefined;
    onDrop?.();
    const slid = this.slid;
    this.slid = undefined;
    slid?.(false);
  }

  private answersUnderDialog(part: WindowPart): boolean {
    if (typeof part === 'number' || part.startsWith('head:') || part.startsWith('foot:') || part === 'body' || part === 'scroll') return false;
    if (part.startsWith('chip:')) return this.buttonOf(part)?.overDialog === true;
    if (part.startsWith('key:')) return this.ask!.hits.some((h) => h.key === part.slice(4));
    return true;
  }

  private readonly arrived = (): void => this.relayout();

  /** Where on the canvas, or in its own list, a thing of the content is. */
  private regionOf(part: WindowPart): Hit | undefined {
    if (typeof part === 'number') return this.layout.hits[part];
    if (part.startsWith('head:')) return this.head.hits[Number(part.slice(5))];
    if (part.startsWith('foot:')) return this.foot.hits[Number(part.slice(5))];
    if (part.startsWith('ask:')) return this.ask?.hits[Number(part.slice(4))];
    if (!part.startsWith('key:')) return undefined;
    const key = part.slice(4);
    const is = (h: Hit): boolean => h.key === key;
    return this.layout.hits.find(is) ?? this.head.hits.find(is) ?? this.foot.hits.find(is) ?? this.ask?.hits.find(is);
  }

  /** Where on the canvas the list a region is in begins. */
  private originOf(part: WindowPart): { x: number; y: number } {
    const region = this.regionOf(part);
    const { body, footer, header } = this.frame;
    if (region && this.ask?.hits.includes(region)) {
      const card = this.card(this.ask);
      return { x: card.x + SPACE.cardPad, y: card.y + SPACE.cardPad };
    }
    if (region && this.foot.hits.includes(region)) return { x: footer.x, y: footer.y };
    if (region && this.head.hits.includes(region)) return { x: header.x, y: header.y };
    return { x: body.x, y: body.y + this.lead - this.scrollY };
  }

  /** Where on its canvas a button or an element that answers is, or null when it is not there. */
  rectOf(part: WindowPart): Rect | null {
    const { frame } = this;
    if (part === 'close') return frame.close && { ...frame.close.hit };
    if (typeof part === 'string' && (part.startsWith('bar:') || part.startsWith('chip:'))) {
      const list = part.startsWith('bar:') ? frame.bar : frame.chips;
      const found = list.find((b) => !b.button.gone && b.button.id === part.slice(part.indexOf(':') + 1));
      return found ? { ...found.hit } : null;
    }
    const region = this.regionOf(part);
    if (!region) return null;
    const at = this.originOf(part);
    return { x: at.x + region.x, y: at.y + region.y, w: region.w, h: region.h };
  }

  /** What a press at `x`,`y` of the canvas would be on. */
  partUnder(x: number, y: number): WindowPart {
    return this.partAt(x, y);
  }

  private buttonOf(part: WindowPart): BarButton | undefined {
    if (typeof part !== 'string') return undefined;
    if (part.startsWith('bar:')) return this.content.bar?.find((b) => b.id === part.slice(4));
    if (part.startsWith('chip:')) return this.content.chips?.find((b) => b.id === part.slice(5));
    return undefined;
  }

  private get mpp(): number {
    return (this.options.metresPerPx ?? WINDOW_M / WINDOW_PX) * this.scale;
  }

  private fit(): void {
    this.surface.resize(this.frame.width * this.mpp, this.frame.height * this.mpp);
  }

  /** Pulled to another size: its canvas `widthPx` across with `viewPx` of room for the content. Its middle stays. */
  resize(widthPx: number, viewPx: number): boolean {
    const limits = this.options.limits ?? (this.html ? HTML_LIMITS : LIMITS);
    const [minW, maxW] = limits.width;
    const [minV, maxV] = limits.view;
    const within = (n: number, lo: number, hi: number, or: number): number => (Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : or);
    const w = within(widthPx, minW, maxW, this.widthPx);
    const v = within(viewPx, minV, maxV, this.viewPx);
    if (w === this.widthPx && v === this.viewPx && (this.sized || !this.html)) return false;
    this.sized = true;
    this.widthPx = w;
    this.viewPx = v;
    this.relayout('middle');
    return true;
  }

  // --- Where it stands.

  /** Taken by its gizmo: it no longer follows a thing, and stays in the hand while its body moves. */
  take(): void {
    this.taken = { anchor: this.anchor, billboard: this.billboard };
    this.anchor = null;
    this.billboard = false;
    this.anchorFaced = false;
    this.floor = -Infinity;
    this.carried = true;
    this.dirty = true;
  }

  /** Let go of. Where it was not `moved`, it goes on following and turning as before. */
  putDown(moved = true): void {
    this.carried = false;
    if (!moved && this.taken) {
      this.anchor = this.taken.anchor;
      this.billboard = this.taken.billboard;
    }
    this.taken = null;
    this.dirty = true;
  }

  /** Puts its middle at `at`, facing `head`; it stands upright. It no longer follows a thing. */
  placeAt(at: THREE.Vector3, head: THREE.Vector3, floor = -Infinity, billboard: Billboard = false): void {
    this.anchor = null;
    this.billboard = billboard;
    this.anchorFaced = false;
    this.floor = floor;
    this.group.position.copy(at);
    this.group.lookAt(head.x, at.y, head.z);
  }

  /**
   * Opens it in front of the player, `turn` radians to their right of `forward`, where nothing else
   * stands: its middle `below` the eyes, and no part of it lower than `lowest` below them.
   */
  openIn(head: THREE.Vector3, forward: THREE.Vector3, turn: number, { distance = 1.15, below = 0.1, lowest = 0.4, dodge = true, billboard = false as Billboard } = {}): void {
    const flat = Math.hypot(forward.x, forward.z);
    const x = flat > 1e-3 ? forward.x / flat : 0;
    const z = flat > 1e-3 ? forward.z / flat : -1;
    const floor = head.y - lowest;
    const y = Math.max(head.y - below, floor + this.heightM / 2);
    const spot = dodge ? openSpot(this.group, { head, forward, turn, distance, y, width: this.widthM, height: this.heightM }) : { turn, distance };
    const cos = Math.cos(spot.turn);
    const sin = Math.sin(spot.turn);
    this.at.set(head.x + (x * cos - z * sin) * spot.distance, y, head.z + (x * sin + z * cos) * spot.distance);
    this.placeAt(this.at, head, floor, billboard);
  }

  setPose(pos: readonly [number, number, number], yaw: number): void {
    this.anchor = null;
    this.billboard = false;
    this.anchorFaced = false;
    this.floor = -Infinity;
    this.group.position.set(pos[0], pos[1], pos[2]);
    this.group.rotation.set(0, yaw, 0);
  }

  /** Turns the window to face the viewer every frame when `on`, or leaves it fixed where it is. */
  setBillboard(on: Billboard, head?: THREE.Vector3): void {
    this.billboard = on;
    if (on && head) this.turnTo(head);
  }

  /** It belongs to a thing and goes with it: the player has not put it elsewhere. */
  get follows(): boolean {
    return (this.taken ? this.taken.anchor : this.anchor) !== null;
  }

  /** It turns to each viewer, so that the friend's copy has to turn to them. */
  get turns(): boolean {
    return this.billboard !== false;
  }

  private turnTo(head: THREE.Vector3): void {
    const { position } = this.group;
    const away = Math.hypot(head.x - position.x, head.z - position.z);
    if (away < 1e-3) return;
    const lean = this.billboard === 'tilt' ? Math.min(MAX_LEAN * away, Math.max(-MAX_LEAN * away, head.y - position.y)) : 0;
    this.group.lookAt(head.x, position.y + lean, head.z);
  }

  /** Stands above a thing and goes with it, until the player moves it. */
  follow(anchor: Anchor, head: THREE.Vector3, billboard: Billboard = false): void {
    this.anchor = anchor;
    this.billboard = billboard;
    this.anchorFaced = false;
    this.track(head);
  }

  private track(head: THREE.Vector3): void {
    if (!this.anchor) return;
    const found = this.anchor(this.at);
    if (found === false) {
      // Its thing is gone: it stays where it is, and still turns.
      if (this.billboard) this.turnTo(head);
      return;
    }
    this.group.position.set(this.at.x, this.at.y + ANCHOR_GAP_M + this.surface.size.h / 2, this.at.z);
    if (this.billboard) {
      this.turnTo(head);
    } else if (typeof found === 'number' && Number.isFinite(found)) {
      this.group.rotation.set(0, found, 0);
      this.anchorFaced = true;
    } else if (!this.anchorFaced) {
      this.group.lookAt(head.x, this.group.position.y, head.z);
      this.anchorFaced = true;
    }
  }

  /**
   * Stands it on the floor on two posts, its middle at `position` above the floor, turned by `yaw`. The
   * group's parent has its origin on the floor.
   */
  standAt(position: readonly [number, number, number], yaw: number): void {
    this.setPose(position, yaw);
    this.standing = true;
    this.standUp();
    this.dirty = true;
  }

  /** The posts and the back are made anew when the size or the height they are for has changed. */
  private standUp(): void {
    if (!this.standing) return;
    const size = `${this.widthM} ${this.heightM} ${this.group.position.y}`;
    if (size === this.standSize) return;
    this.standSize = size;
    this.stand?.dispose();
    this.stand = makeStand(this.widthM, this.heightM, this.group.position.y, SPACE.panelRadius * this.mpp);
    this.group.add(this.stand.group);
  }

  /** The players went to another room, or came back: it is not seen meanwhile, and its videos wait. */
  setAway(away: boolean): void {
    this.group.visible = !away;
    this.videos.setWaiting(away);
  }

  // --- Once a frame.

  /** Call once a frame: follows its thing and paints what changed. */
  update(head: THREE.Vector3): void {
    if (!this.carried && !this.sizing) {
      if (this.anchor) this.track(head);
      else if (this.billboard) this.turnTo(head);
    }
    this.videos.tick();
    this.videos.group.visible = !this.ask;
    this.placeVideos();
    if (this.shared !== this.drawnShared) this.relayout();
    if (!this.dirty) return;
    this.dirty = false;
    const { width, height } = this.frame;
    const key = `${this.version} ${this.revision} ${width} ${height} ${this.scrollY} ${String(this.over)} ${String(this.pressed)} ${this.drawnShared} ${this.carried} ${this.sizing}`;
    this.surface.paint(key, width, height, (ctx) => this.draw(ctx));
  }

  /** How far down the canvas the content may show: a little into the space under it. */
  private get clipBottom(): number {
    const { body } = this.frame;
    return body.y + body.h + (this.foot.height > 0 ? 0 : SPACE.pad / 2);
  }

  /** Where the content is on the canvas now, for the videos over it. */
  private videoFrame(): VideoFrame {
    const { width, height, body } = this.frame;
    return { width, height, left: body.x, top: body.y + this.lead - this.scrollY, clipTop: body.y, clipBottom: this.clipBottom, metres: this.mpp };
  }

  private placeVideos(): void {
    if (this.slots.length > 0) this.videos.place(this.slots, this.videoFrame());
  }

  /**
   * For a picture of this window made from its canvas, which has no videos on it: draws their current
   * frames into `ctx`, in the canvas's pixels and cut off as they are in the room. Screens are never
   * drawn, so that passing a window on can not pass on a screen.
   */
  drawVideos(ctx: Ctx2D): void {
    if (!this.ask) this.videos.draw(ctx, this.slots, this.videoFrame());
  }

  /** Which of a list is lit; -1: none. */
  private litIn(part: WindowPart | null, list: 'head' | 'foot' | 'ask' | 'body'): number {
    if (typeof part === 'string' && part.startsWith('key:')) {
      const hits = (list === 'body' ? this.layout : list === 'head' ? this.head : list === 'foot' ? this.foot : this.ask)?.hits;
      return hits?.findIndex((h) => h.key === part.slice(4)) ?? -1;
    }
    if (list === 'body') return typeof part === 'number' ? part : -1;
    return typeof part === 'string' && part.startsWith(`${list}:`) ? Number(part.slice(list.length + 1)) : -1;
  }

  /**
   * The window as it looks with nothing pointed at, `scale` canvas pixels to one of its own, onto a
   * canvas of its own; null where there is no canvas. Videos are not on it.
   */
  snapshot(width: number): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null;
    const scale = width / this.frame.width;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width));
    canvas.height = Math.max(1, Math.round(this.frame.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    this.draw(ctx, null, null);
    return canvas;
  }

  private draw(ctx: Ctx2D, over: WindowPart | null = this.over, pressed: WindowPart | null = this.pressed): void {
    const { frame, content } = this;
    const { width, height, body, footer, grip } = frame;
    const hovered = over === null ? undefined : (this.buttonOf(over)?.hint ?? (over === 'body' ? content.hint : this.regionOf(over)?.hint));
    paintFrame(ctx, frame, {
      title: content.title,
      subtitle: content.subtitle ?? '',
      tag: hovered === undefined ? (content.tag ?? null) : { text: hovered },
      over,
      pressed,
      edge: this.options.frame === 'approval' ? 'approval' : (content.edge ?? null),
      carried: this.carried,
      solid: this.standing,
      measure: this.measure,
    });

    if (this.head.height > 0) {
      ctx.save();
      ctx.translate(frame.header.x, frame.header.y);
      drawOps(ctx, this.head.ops, this.litIn(over, 'head'), this.litIn(pressed, 'head'));
      ctx.restore();
    }

    const top = body.y + this.lead - this.scrollY;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, body.y, width, this.clipBottom - body.y);
    ctx.clip();
    ctx.translate(body.x, top);
    drawOps(ctx, this.layout.ops, this.litIn(over, 'body'), this.litIn(pressed, 'body'), [body.y - top, this.clipBottom - top]);
    ctx.restore();

    if (this.foot.height > 0) {
      ctx.save();
      ctx.translate(footer.x, footer.y);
      drawOps(ctx, this.foot.ops, this.litIn(over, 'foot'), this.litIn(pressed, 'foot'));
      ctx.restore();
    }

    if (this.ask) this.drawDialog(ctx, this.ask, over, pressed);
    else if (this.maxScroll > 0) paintScrollbar(ctx, this.scrollTrack(), body.h, this.layout.height, this.scrollY, over === 'scroll' || pressed === 'scroll');
    if (grip) paintGrip(ctx, width, height, over === 'resize' || this.sizing);
  }

  /** Where the scrollbar's thumb runs; it ends above the grip. */
  private scrollTrack(): Rect {
    const { width, body, grip } = this.frame;
    return { x: width - 20, y: body.y, w: 8, h: body.h - (grip && this.foot.height === 0 ? GRIP_PX : 0) };
  }

  /** Where the dialog's card is on the canvas. */
  private card(ask: Layout): { x: number; y: number; w: number; h: number } {
    const { body, footer } = this.frame;
    const h = ask.height + SPACE.cardPad * 2;
    return { x: body.x, y: body.y + Math.max(0, (footer.y + footer.h - body.y - h) / 2), w: body.w, h };
  }

  private drawDialog(ctx: Ctx2D, ask: Layout, over: WindowPart | null, pressed: WindowPart | null): void {
    const { width, height, body } = this.frame;
    // Over all under the bar and the chips.
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, body.y, width, height - body.y);
    ctx.clip();
    roundRect(ctx, 3, 3, width - 6, height - 6, SPACE.panelRadius);
    ctx.fillStyle = PALETTE.scrim;
    ctx.fill();
    ctx.restore();
    const card = this.card(ask);
    ctx.save();
    ctx.translate(card.x, card.y);
    const edge = this.content.dialogTone && toneColor(this.content.dialogTone);
    paintPanel(ctx, card.w, card.h, { fill: PALETTE.modal, radius: SPACE.radius, edge });
    ctx.translate(SPACE.cardPad, SPACE.cardPad);
    drawOps(ctx, ask.ops, this.litIn(over, 'ask'), this.litIn(pressed, 'ask'));
    ctx.restore();
  }

  // --- The friend's pointer.

  /**
   * The friend uses it as its owner does, but for what is marked `ownerOnly` (elements.ts) and the grip: they
   * press on a picture of it, which would change its size under their pointer.
   */
  guest(input: GuestInput, shownElsewhere = false): void {
    if (input.kind === 'cancel' || !(this.shared || shownElsewhere) || this.options.frame === 'approval') return this.guestCancel();
    const x = input.u * this.frame.width;
    const y = input.v * this.frame.height;
    asGuest(() => {
      if (input.kind === 'scroll') {
        if (this.sharedScrollOn) this.scroll(input.dy);
      } else if (input.kind === 'move') this.guestMove(x, y);
      else if (input.kind === 'up') this.guestRelease(x, y);
      else if (!this.options.guestWaits?.()) this.guestPress(x, y, (part) => this.guestMay(part));
    });
  }

  private guestMay(part: WindowPart): boolean {
    if (part === 'resize') return false;
    if (part === 'scroll') return this.sharedScrollOn;
    if (part === 'body' || part === 'bar' || part === 'close') return true;
    return !(this.buttonOf(part) ?? this.regionOf(part))?.ownerOnly;
  }

  // --- The pointer.

  protected canvasSize(): { w: number; h: number } {
    return { w: this.frame.width, h: this.frame.height };
  }

  protected partAt(x: number, y: number): WindowPart {
    const part = framePartAt(this.frame, x, y);
    // Under a question the content does not answer, and only the chips that say they do.
    if (this.ask) {
      if (part.startsWith('chip:')) return this.answersUnderDialog(part) ? part : 'body';
      if (part !== 'body') return part;
      const card = this.card(this.ask);
      const i = hitAt(this.ask.hits, x - card.x - SPACE.cardPad, y - card.y - SPACE.cardPad);
      return i < 0 ? 'body' : named(this.ask.hits[i]!, `ask:${i}`);
    }
    if (part !== 'body') return part;
    const { body, footer, header, width } = this.frame;
    if (this.head.height > 0 && inside(header, x, y)) {
      const i = hitAt(this.head.hits, x - header.x, y - header.y);
      return i < 0 ? 'body' : named(this.head.hits[i]!, `head:${i}`);
    }
    if (this.maxScroll > 0 && x >= width - SPACE.pad && y >= body.y && y < body.y + body.h) return 'scroll';
    if (inside(footer, x, y)) {
      const i = hitAt(this.foot.hits, x - footer.x, y - footer.y);
      return i < 0 ? 'body' : named(this.foot.hits[i]!, `foot:${i}`);
    }
    if (y < body.y || y >= body.y + body.h) return 'body';
    const i = hitAt(this.layout.hits, x - body.x, y - body.y - this.lead + this.scrollY);
    return i < 0 ? 'body' : named(this.layout.hits[i]!, i);
  }

  protected override grab(part: WindowPart, at: Aim): Grip<WindowPart> | null {
    this.pressedVersion = this.version;
    this.slid = undefined;
    this.onDrop = undefined;
    if (this.options.pressable && !this.options.pressable()) {
      this.dropPress();
      return null;
    }
    if (part === 'resize') return this.stretch();
    if (part === 'scroll') return this.takeScrollbar(at);
    const hit = this.regionOf(part);
    if (hit?.slide) return this.takeSlider(part, at, hit.slide);
    if (hit?.select) return this.takeSelect(part, at, hit.select);
    if (part === 'body' && this.options.dragScroll && this.maxScroll > 0 && (!guestActing() || this.sharedScrollOn)) return this.takeContent(at);
    return null;
  }

  private takeSelect(part: WindowPart, at: Aim, initial: NonNullable<Hit['select']>): Grip<WindowPart> {
    const regionAt = () => {
      const r = this.regionOf(part);
      const o = this.originOf(part);
      return r ? { x: o.x + r.x, y: o.y + r.y, select: r.select } : null;
    };
    const startRect = regionAt();
    const anchor = initial.offsetAt(at.x - (startRect?.x ?? 0), at.y - (startRect?.y ?? 0));
    let dragged = false;
    let dropped = false;
    let lastStart = -1;
    let lastEnd = -1;
    this.onDrop = () => {
      dropped = true;
    };
    const DRAG_THRESHOLD_PX = 10;
    return {
      move: (p) => {
        if (dropped || !p) return at.dist;
        if (!dragged) {
          if (Math.hypot(p.x - at.x, p.y - at.y) < DRAG_THRESHOLD_PX) return at.dist;
          dragged = true;
        }
        const cur = regionAt();
        const sel = cur?.select ?? initial;
        const offset = sel.offsetAt(p.x - (cur?.x ?? startRect?.x ?? 0), p.y - (cur?.y ?? startRect?.y ?? 0));
        const lo = Math.min(anchor, offset);
        const hi = Math.max(anchor, offset);
        if (lo !== lastStart || hi !== lastEnd) {
          lastStart = lo;
          lastEnd = hi;
          sel.set(lo, hi);
        }
        return at.dist;
      },
      release: () => {
        this.onDrop = undefined;
        if (dropped || dragged) return;
        const sel = this.regionOf(part)?.select ?? initial;
        if (sel.tap) sel.tap();
        else sel.set(anchor, anchor);
      },
    };
  }

  private takeScrollbar(at: Aim): Grip<WindowPart> {
    const to = (y: number): void => {
      const track = this.scrollTrack();
      const thumb = thumbLength(track, this.frame.body.h, this.layout.height);
      this.scrollBy(((y - track.y - thumb / 2) / Math.max(1, track.h - thumb)) * this.maxScroll);
    };
    to(at.y);
    return {
      move: (p) => {
        if (p) to(p.y);
        return at.dist;
      },
    };
  }

  private takeContent(at: Aim): Grip<WindowPart> {
    const from = this.scrollY;
    let moved = false;
    return {
      move: (p) => {
        if (p && Math.abs(p.y - at.y) > TYPE.body.size / 2) moved = true;
        if (p && moved) this.scrollBy(from + at.y - p.y);
        return at.dist;
      },
      release: (over) => {
        if (!moved && over === 'body') this.options.onSelect?.();
      },
    };
  }

  private takeSlider(part: WindowPart, at: Aim, slide: NonNullable<Hit['slide']>): Grip<WindowPart> {
    this.slid = slide.done;
    // A slider that is held goes on with the new content's way to set it, until the content drops it.
    const set = (x: number): void => {
      if (this.pressed === null) return;
      const now = this.regionOf(part)?.slide ?? slide;
      this.slid = now.done;
      now.set(slideTo(now, x - this.originOf(part).x));
    };
    set(at.x);
    return {
      move: (p) => {
        if (p) set(p.x);
        return at.dist;
      },
      release: () => {
        const slid = this.slid;
        this.slid = undefined;
        slid?.(true);
      },
    };
  }

  /** The corner goes where the pointer is, also beyond the edge; the corner opposite stays. */
  private stretch(): Grip<WindowPart> {
    this.anchor = null;
    this.billboard = false;
    this.anchorFaced = false;
    this.floor = -Infinity;
    this.sizing = true;
    const dist = this.lastDist;
    return {
      move: (at) => {
        if (at) this.pull(at);
        return dist;
      },
      release: () => {
        this.sizing = false;
        this.options.onResize?.();
      },
    };
  }

  private pull(at: Aim): void {
    const { w, h } = this.surface.size;
    if (this.reflows) {
      // In whole letters and rows, so that the canvas is not made anew with every movement.
      const letter = TYPE.body.size;
      const across = Math.round((at.x - SPACE.pad * 2) / letter) * letter + SPACE.pad * 2;
      const down = Math.round((at.y - (this.frame.height - this.frame.body.h)) / TYPE.body.line) * TYPE.body.line;
      if (!this.resize(across, down)) return;
    } else {
      const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, (this.scale * at.x) / this.frame.width));
      if (Math.abs(scale - this.scale) < 0.01) return;
      this.scale = scale;
      this.fit();
      this.dirty = true;
    }
    const right = this.right.set(1, 0, 0).applyQuaternion(this.group.quaternion);
    this.group.position.addScaledVector(right, (this.surface.size.w - w) / 2);
    this.group.position.y -= (this.surface.size.h - h) / 2;
  }

  protected activate(part: WindowPart): void {
    if (part === 'close') this.options.onClose?.();
    else if (part === 'body' || part === 'bar') this.options.onSelect?.();
    else {
      const button = this.buttonOf(part);
      if (button) button.press?.();
      // One that says which it is was pressed also if the content changed around it.
      else if (this.pressedVersion === this.version || (typeof part === 'string' && part.startsWith('key:'))) this.regionOf(part)?.press?.();
    }
  }

  override dispose(): void {
    this.disposed = true;
    this.videos.dispose();
    this.stand?.dispose();
    super.dispose();
  }
}
