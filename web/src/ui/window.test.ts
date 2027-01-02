import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { Button, Html, Slider, Text, Transcript, Window, type TranscriptLine, type UiContent } from './elements.ts';
import { roughMeasure } from './fonts.ts';
import { CHIPS_PX, frameOf, framePartAt, HEADER_PX } from './frame.ts';
import { TRANSCRIPT_ROW_PX } from './transcript.ts';
import { TYPE } from './theme.ts';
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
  const spec = { width: 1024, viewH: 400, footerH: 0, closable: true, shared: false, resizable: true, bar: [], chips: [], measure: roughMeasure };

  it('has only what it was asked for', () => {
    const bare = frameOf({ ...spec, closable: false, resizable: false });
    expect([bare.close, bare.shared, bare.grip]).toEqual([null, null, null]);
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

  it('puts the chips that do not fit into a further row where they wrap, and the content under them', () => {
    const chips = ['thoughts', 'log', 'call here', 'panel', 'to desktop'].map((label) => ({ id: label, label }));
    const narrow = frameOf({ ...spec, width: 560, chips });
    const frame = frameOf({ ...spec, width: 560, chips, wrapChips: true });
    const rows = new Set(frame.chips.map((c) => c.face.y));
    expect(rows.size).toBeGreaterThan(1);
    // Each as wide as its word asks, and none over the edge.
    frame.chips.forEach((c) => expect(c.face.w).toBe(roughMeasure(c.button.label, TYPE.label) + 48));
    frame.chips.forEach((c) => expect(c.face.x + c.face.w).toBeLessThanOrEqual(560 - 36));
    expect(frame.body.y).toBe(narrow.body.y + (rows.size - 1) * CHIPS_PX);
    const last = frame.chips.at(-1)!.face;
    expect(framePartAt(frame, last.x + 2, last.y + 2)).toBe('chip:to desktop');
    // Wide enough, it is as without.
    expect(frameOf({ ...spec, width: 1600, chips, wrapChips: true })).toEqual(frameOf({ ...spec, width: 1600, chips }));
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

  it('gives HTML more room by the grip, where a window without it is made larger', () => {
    const pull = (content: UiContent) => {
      const window = open(content);
      const before = { w: window.widthM, h: window.heightM, px: window.size.widthPx };
      const metres = window.widthM / window.size.widthPx;
      drag(window, [window.size.widthPx - 10, window.heightPx - 10], [1400, 900]);
      return { window, before, metres, after: window.widthM / window.size.widthPx };
    };
    const html = pull(Window('Board', [Text('Above'), Html('<p>hi</p>')]));
    // The letters keep their size, and the corner is where the hand let go of it.
    expect(html.after).toBeCloseTo(html.metres, 9);
    expect(Math.abs(html.window.size.widthPx - 1400)).toBeLessThan(TYPE.body.size);
    expect(Math.abs(html.window.heightPx - 900)).toBeLessThan(TYPE.body.line);
    expect(html.window.pulledSize).toEqual(html.window.size);
    // New content does not change the size the player gave it.
    const tall = html.window.heightPx;
    html.window.setContent(Window('Board', [Html('<p>other</p>')]));
    expect(html.window.heightPx).toBe(tall);

    const plain = pull(Window('Score', [Text('3')]));
    expect(plain.window.size.widthPx).toBe(plain.before.px);
    expect(plain.after).toBeGreaterThan(plain.metres * 1.2);
    expect(plain.window.pulledSize).toBeNull();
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

  it('is not moved by its bar, which says it was picked', () => {
    const onSelect = vi.fn();
    const window = open(Window('W', []), { onSelect });
    const at = window.group.position.clone();
    drag(window, [200, 50], [220, 60]);
    expect(window.group.position).toEqual(at);
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it('has no picture to mirror when its sharing is somebody else’s', () => {
    let shared = false;
    const window = open(Window('W', []), { onClose: () => {}, sharing: { shared: () => shared } });
    shared = true;
    expect(window.shared).toBe(true);
    expect(window.picture()).toBeNull();
  });

  it('leans down to a viewer under it with tilt, no further than half a right angle, and follows again after a press that did not move it', () => {
    const window = open(Window('W', []));
    const normal = (): THREE.Vector3 => new THREE.Vector3(0, 0, 1).applyQuaternion(window.group.quaternion);
    window.follow((out) => (out.set(0, 2, -2), true), head, 'tilt');
    window.update(new THREE.Vector3(0, 1.5, 0));
    expect(normal().y).toBeLessThan(-0.1);
    window.update(new THREE.Vector3(0, 1.5, -1.9));
    expect(normal().y).toBeCloseTo(-Math.SQRT1_2);
    window.take();
    expect([window.follows, window.turns]).toEqual([true, false]);
    window.putDown(false);
    expect([window.follows, window.turns]).toEqual([true, true]);
    window.take();
    window.putDown();
    expect([window.follows, window.turns]).toEqual([false, false]);
  });

  it('stands on posts down to the floor and takes them with it', () => {
    const scene = new THREE.Group();
    const window = open(Window('Board', []), { resizable: false });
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

  it('stays at an anchor yaw by default and rotates only when the anchor turns', () => {
    let yaw = 0.4;
    const window = new UiWindow({ measure: roughMeasure });
    window.setContent(Window('Board', []));
    window.follow((out) => (out.set(0, 1, -2), yaw), head);
    window.update(new THREE.Vector3(3, 1.5, 1));
    expect(window.group.rotation.y).toBeCloseTo(0.4);
    yaw = -0.7;
    window.update(new THREE.Vector3(-2, 1.5, 2));
    expect(window.group.rotation.y).toBeCloseTo(-0.7);
  });

  it('faces the viewer once when an anchor returns true, and follows them only with billboard', () => {
    const fixed = new UiWindow({ measure: roughMeasure });
    fixed.setContent(Window('Fixed', []));
    fixed.follow((out) => (out.set(0, 1, -2), true), new THREE.Vector3(0, 1.4, 0));
    const initial = fixed.group.quaternion.clone();
    fixed.update(new THREE.Vector3(3, 1.4, 0));
    expect(fixed.group.quaternion.angleTo(initial)).toBeCloseTo(0);

    const turning = new UiWindow({ measure: roughMeasure });
    turning.setContent(Window('Turn', []));
    turning.follow((out) => (out.set(0, 1, -2), 0), new THREE.Vector3(0, 1.4, 0), true);
    const before = turning.group.quaternion.clone();
    turning.update(new THREE.Vector3(3, 1.4, 0));
    expect(turning.group.quaternion.angleTo(before)).toBeGreaterThan(0.5);
  });

  it('keeps openIn fixed by default, turns with billboard, and stops turning after take', () => {
    const forward = new THREE.Vector3(0, 0, -1);
    const fixed = new UiWindow({ measure: roughMeasure });
    fixed.setContent(Window('Fixed', []));
    fixed.openIn(head, forward, 0);
    const fixedTurn = fixed.group.quaternion.clone();
    fixed.update(new THREE.Vector3(2, 1.4, 1));
    expect(fixed.group.quaternion.angleTo(fixedTurn)).toBeCloseTo(0);

    const turning = new UiWindow({ measure: roughMeasure });
    turning.setContent(Window('Turn', []));
    turning.openIn(head, forward, 0, { billboard: true });
    const startTurn = turning.group.quaternion.clone();
    turning.update(new THREE.Vector3(2, 1.4, 1));
    expect(turning.group.quaternion.angleTo(startTurn)).toBeGreaterThan(0.5);
    const takenTurn = turning.group.quaternion.clone();
    turning.take();
    turning.putDown();
    turning.update(new THREE.Vector3(-2, 1.4, 1));
    expect(turning.group.quaternion.angleTo(takenTurn)).toBeCloseTo(0);
  });

  it('defaults sharedScroll to false, blocks guest scrolling when off, and allows it when on', () => {
    const onSharedScroll = vi.fn();
    const lines = Array.from({ length: 30 }, (_, i) => ({ kind: 'text' as const, text: `Line ${i + 1}` }));
    const win = open(Window('Scrollable', [{ type: 'Transcript', lines, empty: '' }]), {
      viewPx: 200,
      fixedHeight: true,
      stickToEnd: true,
      dragScroll: true,
      onSharedScroll,
    });
    expect(win.sharedScroll).toBe(false);
    win.guest({ kind: 'scroll', u: 0.5, v: 0.5, dy: -120 }, true);
    expect(win.scrollFromEnd).toBe(0);
    win.guest({ kind: 'down', u: 0.5, v: 0.5 }, true);
    win.guest({ kind: 'move', u: 0.5, v: 0.8 }, true);
    win.guest({ kind: 'up', u: 0.5, v: 0.8 }, true);
    expect(win.scrollFromEnd).toBe(0);

    win.setSharedScroll(true);
    expect(win.sharedScroll).toBe(true);
    expect(onSharedScroll).toHaveBeenCalledWith(true);
    win.guest({ kind: 'scroll', u: 0.5, v: 0.5, dy: -120 }, true);
    expect(win.scrollFromEnd).toBeGreaterThan(0);
  });

  it('adds Shared scroll option on windowMovable only for shared, non-private panels', async () => {
    const { windowMovable } = await import('./movable.ts');
    const win = open(Window('Panel', []));
    const shared = windowMovable(win, { key: 's', title: () => 'S', sharing: 'both', options: () => [] });
    const opt = shared.options!().find((o) => o.id === 'shared-scroll');
    expect(opt?.kind).toBe('toggle');
    if (opt?.kind === 'toggle') {
      expect(opt.value).toBe(false);
      opt.set?.(true);
      expect(win.sharedScroll).toBe(true);
    }
    const priv = windowMovable(win, { key: 'p', title: () => 'P', sharing: 'both', private: true, options: () => [] });
    expect(priv.options!().find((o) => o.id === 'shared-scroll')).toBeUndefined();
    const unshared = windowMovable(win, { key: 'u', title: () => 'U', sharing: { shared: () => false, set: () => {} }, options: () => [] });
    expect(unshared.options!().find((o) => o.id === 'shared-scroll')).toBeUndefined();
  });
});
