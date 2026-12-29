import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { Button, Slider, Text, Transcript, Window, type TranscriptLine, type UiContent } from './elements.ts';
import { roughMeasure } from './fonts.ts';
import { frameOf, framePartAt, HEADER_PX } from './frame.ts';
import { TRANSCRIPT_ROW_PX } from './transcript.ts';
import { UiWindow, type UiWindowOptions } from './window.ts';

const head = new THREE.Vector3(0, 1.4, 0);

function open(content: UiContent, options: UiWindowOptions = {}): UiWindow {
  const window = new UiWindow({ measure: roughMeasure, ...options });
  window.setContent(content);
  window.placeAt(new THREE.Vector3(0, 1.4, -1), head);
  return window;
}

/** A ray at the place `x`,`y` of the window's canvas, from a step in front of it. */
function ray(window: UiWindow, x: number, y: number): [THREE.Vector3, THREE.Vector3] {
  const mesh = window.group.children[0]!;
  const width = window.size.widthPx;
  window.group.updateMatrixWorld(true);
  const local = new THREE.Vector3((x / width - 0.5) * mesh.scale.x, (0.5 - y / window.heightPx) * mesh.scale.y, 0);
  const at = window.group.localToWorld(local.clone());
  const from = window.group.localToWorld(local.setZ(1));
  return [from, at.sub(from).normalize()];
}

function press(window: UiWindow, x: number, y: number): void {
  window.aim(...ray(window, x, y));
  window.press();
  window.release();
}

/** Takes what is at `from`, moves to `to` and lets go. */
function drag(window: UiWindow, from: [number, number], to: [number, number]): void {
  const target = ray(window, ...to);
  window.aim(...ray(window, ...from));
  window.press();
  window.aim(...target);
  window.release();
}

const lines = (n: number): TranscriptLine[] => Array.from({ length: n }, (_, i) => ({ kind: 'text', text: `line ${i}`, id: i }));
const transcript = (n: number, first = 0): UiContent => Window('Talk', [Transcript(lines(n + first).slice(first))]);
const CONVERSATION: UiWindowOptions = { stickToEnd: true, fixedHeight: true, viewPx: 10 * TRANSCRIPT_ROW_PX, resizable: 'reflow' };

describe('a window that sticks to its end', () => {
  it('opens at the end and goes with what is added there', () => {
    const window = open(transcript(30), CONVERSATION);
    expect(window.scrollFromEnd).toBe(0);
    expect(window.topMark).toBe(20);
    window.setContent(transcript(32));
    expect(window.scrollFromEnd).toBe(0);
    expect(window.topMark).toBe(22);
  });

  it('keeps the reader at the message they read, whether lines come after it or before it', () => {
    const window = open(transcript(30, 10), CONVERSATION);
    window.scroll(-5 * TRANSCRIPT_ROW_PX);
    expect(window.topMark).toBe(25);
    window.setContent(transcript(33, 10));
    expect(window.topMark).toBe(25);
    window.setContent(transcript(43));
    expect(window.topMark).toBe(25);
    expect(window.scrollFromEnd).toBe(8 * TRANSCRIPT_ROW_PX);
  });

  it('tells of a scroll by the player only', () => {
    const onScroll = vi.fn();
    const window = open(transcript(30), { ...CONVERSATION, onScroll });
    window.scrollFromEnd = 100;
    expect(onScroll).not.toHaveBeenCalled();
    window.scroll(-100);
    expect(onScroll).toHaveBeenCalledOnce();
  });
});

describe('the frame of a window', () => {
  const spec = { width: 1024, viewH: 400, footerH: 0, closable: true, shareable: true, resizable: true, bar: [], chips: [], measure: roughMeasure };

  it('has only what it was asked for', () => {
    const bare = frameOf({ ...spec, closable: false, shareable: false, resizable: false });
    expect([bare.close, bare.share, bare.grip]).toEqual([null, null, null]);
    expect(framePartAt(bare, 1000, 50)).toBe('bar');
    expect(framePartAt(bare, 1000, bare.height - 10)).toBe('body');
    expect(framePartAt(frameOf(spec), 1000, 50)).toBe('close');
  });

  it('puts the chips of a narrow window side by side still', () => {
    const chips = ['thoughts', 'log', 'call here', 'panel', 'to desktop'].map((label) => ({ id: label, label }));
    const frame = frameOf({ ...spec, width: 560, chips });
    expect(frame.chips.at(-1)!.face.x + frame.chips.at(-1)!.face.w).toBeLessThanOrEqual(560 - 36 + 1);
    const first = frame.chips[0]!.face;
    expect(framePartAt(frame, first.x + 2, first.y + 2)).toBe('chip:thoughts');
    expect(frame.body.y).toBeGreaterThan(HEADER_PX);
  });
});

describe('what a window can have besides', () => {
  it('presses its chips by name, also when the content changed under the finger', () => {
    const pressed = vi.fn();
    const content = (n: number): UiContent => ({ ...Window('W', [Text(`${n}`)]), chips: [{ id: 'log', label: 'log', press: pressed }] });
    const window = open(content(1));
    window.aim(...ray(window, 60, HEADER_PX + 40));
    window.press();
    window.setContent(content(2));
    window.release();
    expect(pressed).toHaveBeenCalledOnce();
  });

  it('answers only the dialog and the bar while a question is up', () => {
    const [under, yes, foot] = [vi.fn(), vi.fn(), vi.fn()];
    const window = open({ ...Window('W', [Button('under', under)]), footer: [Button('keep', foot)] });
    const bodyY = HEADER_PX + 46;
    press(window, 500, bodyY);
    expect(under).toHaveBeenCalledOnce();
    press(window, 500, window.heightPx - 36 - 46);
    expect(foot).toHaveBeenCalledOnce();
    window.setContent({ ...Window('W', [Button('under', under)]), footer: [Button('keep', foot)], dialog: [Button('yes', yes)] });
    press(window, 500, bodyY);
    press(window, 500, window.heightPx - 36 - 46);
    expect(under).toHaveBeenCalledOnce();
    expect(foot).toHaveBeenCalledOnce();
    // The card is in the middle of what it covers.
    press(window, 500, (HEADER_PX + window.heightPx - 36) / 2);
    expect(yes).toHaveBeenCalledOnce();
  });

  it('is scrolled by its scrollbar, and by pulling where that is asked for', () => {
    const long = Window('W', Array.from({ length: 40 }, (_, i) => Text(`row ${i}`)));
    const window = open(long);
    drag(window, [1010, HEADER_PX + 5], [1010, window.heightPx]);
    expect(window.scrollFromEnd).toBe(0);
    window.scrollTop = 0;
    drag(window, [500, 600], [500, 400]);
    expect(window.scrollTop).toBe(0);
    const pulled = open(long, { dragScroll: true });
    drag(pulled, [500, 600], [500, 400]);
    expect(pulled.scrollTop).toBeCloseTo(200);
  });

  it('gives its content more room by the grip where it reflows, and keeps the corner opposite', () => {
    const onResize = vi.fn();
    const window = open(transcript(5), { ...CONVERSATION, onResize });
    const left = (): number => window.group.position.x - window.widthM / 2;
    const top = (): number => window.group.position.y + window.heightM / 2;
    const [wasLeft, wasTop, wasPx] = [left(), top(), window.widthM / window.size.widthPx];
    drag(window, [1014, window.heightPx - 10], [1300, window.heightPx + 200]);
    expect(window.size.widthPx).toBeGreaterThan(1024);
    expect(window.size.viewPx).toBeGreaterThan(10 * TRANSCRIPT_ROW_PX);
    expect(window.widthM / window.size.widthPx).toBeCloseTo(wasPx);
    expect(left()).toBeCloseTo(wasLeft);
    expect(top()).toBeCloseTo(wasTop);
    expect(onResize).toHaveBeenCalledOnce();
  });

  it('stays where it is when it may not be moved, and says it was picked', () => {
    const onSelect = vi.fn();
    const window = open(Window('W', []), { movable: false, onSelect });
    const at = window.group.position.clone();
    drag(window, [200, 50], [220, 60]);
    expect(window.group.position).toEqual(at);
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it('has no picture to mirror when its sharing is somebody else’s', () => {
    let shared = false;
    const window = open(Window('W', []), { onClose: () => {}, sharing: { shared: () => shared, toggle: () => void (shared = !shared) } });
    press(window, 750, 58);
    expect(window.shared).toBe(true);
    expect(window.picture()).toBeNull();
  });

  it('goes along with the body it stands beside', () => {
    const window = open(Window('W', []));
    const body = new THREE.Vector3(0, 1.5, -1.5);
    window.beside(body, head);
    const before = window.group.position.clone();
    expect(before.x).toBeGreaterThan(window.widthM / 2);
    window.goAlong(body.clone().setX(0.5), head);
    expect(window.group.position.x).toBeCloseTo(before.x + 0.5);
  });

  it('stands on posts down to the floor and takes them with it', () => {
    const scene = new THREE.Group();
    const window = open(Window('Board', []), { movable: false, resizable: false, shareable: false });
    scene.add(window.group);
    window.standAt([1, 1.45, 0], 0.3);
    const box = new THREE.Box3().setFromObject(window.group);
    expect(box.min.y).toBeCloseTo(0);
    window.dispose();
    expect(scene.children).toEqual([]);
  });

  it('slides a slider also beyond the edge', () => {
    const set = vi.fn();
    const window = open(Window('W', [Slider('s', 0, 0, 10, set)]));
    drag(window, [500, HEADER_PX + 88], [1500, 10]);
    expect(set).toHaveBeenLastCalledWith(10);
  });
});
