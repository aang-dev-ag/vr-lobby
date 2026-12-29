import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { Field, Window, type UiContent } from './elements.ts';
import { FIELD_PAD_X, FIELD_PAD_Y, layoutField, offsetAtPoint, visibleFieldLines, wrapFieldLines } from './field.ts';
import type { Pass } from './ops.ts';
import { PALETTE, TYPE } from './theme.ts';
import { UiWindow } from './window.ts';

const mono = (text: string): number => Array.from(text).length * 20;
const head = new THREE.Vector3(0, 1.4, 0);

function ray(window: UiWindow, x: number, y: number): [THREE.Vector3, THREE.Vector3] {
  const mesh = window.group.children[0]!;
  const width = window.size.widthPx;
  window.group.updateMatrixWorld(true);
  const local = new THREE.Vector3((x / width - 0.5) * mesh.scale.x, (0.5 - y / window.heightPx) * mesh.scale.y, 0);
  const at = window.group.localToWorld(local.clone());
  const from = window.group.localToWorld(local.setZ(1));
  return [from, at.sub(from).normalize()];
}

function drag(window: UiWindow, from: [number, number], to: [number, number], step?: [number, number]): void {
  const start = ray(window, ...from);
  window.aim(...start);
  window.press();
  if (step) window.aim(...ray(window, ...step));
  window.aim(...ray(window, ...to));
  window.release();
}

describe('wrapFieldLines', () => {
  it('wraps text with exact UTF-16 slice offsets across spaces, newlines, long words, and emoji', () => {
    const samples = [
      '',
      'hello',
      'one two three four',
      'first\n\nsecond\n',
      'alpha   beta   gamma',
      'superlongwordthatwraps',
      '😀😀😀😀😀',
    ];
    for (const text of samples) {
      const lines = wrapFieldLines(text, TYPE.body, 100, mono);
      for (const line of lines) {
        expect(line.text).toBe(text.slice(line.start, line.end));
      }
      expect(lines.length).toBeGreaterThan(0);
    }

    const trailingNl = wrapFieldLines('a\n', TYPE.body, 200, mono);
    expect(trailingNl).toEqual([
      { text: 'a', start: 0, end: 1, wrapped: false },
      { text: '', start: 2, end: 2, wrapped: false },
    ]);

    const emoji = wrapFieldLines('😀😀😀😀', TYPE.body, 40, mono);
    expect(emoji.map((l) => l.text)).toEqual(['😀😀', '😀😀']);
    expect(emoji.map((l) => [l.start, l.end])).toEqual([
      [0, 4],
      [4, 8],
    ]);
  });

  it('keeps the focused line visible in long fields and truncates inactive ones', () => {
    const all = wrapFieldLines('0\n1\n2\n3\n4\n5\n6\n7\n8\n9', TYPE.body, 200, mono);
    const inactive = visibleFieldLines(all, false);
    expect(inactive.truncated).toBe(true);
    expect(inactive.lines).toHaveLength(7);
    expect(inactive.lines[0]!.text).toBe('0');

    const top = visibleFieldLines(all, true, 0);
    expect(top.truncated).toBe(false);
    expect(top.lines.map((l) => l.text)).toEqual(['0', '1', '2', '3', '4', '5', '6', '7']);

    const end = visibleFieldLines(all, true);
    expect(end.lines.map((l) => l.text)).toEqual(['2', '3', '4', '5', '6', '7', '8', '9']);
  });
});

describe('offsetAtPoint', () => {
  it('snaps to character midpoints, clamps rows/edges, handles wrapped trailing spaces and emoji', () => {
    const lines = wrapFieldLines('hello world', TYPE.body, 110, mono);
    expect(lines[0]).toEqual({ text: 'hello ', start: 0, end: 6, wrapped: true });
    expect(offsetAtPoint(lines, 0, FIELD_PAD_Y + 5, TYPE.body, mono)).toBe(0);
    // Past the visible end of a soft-wrapped line stops after 'hello', not on 'world'.
    expect(offsetAtPoint(lines, 400, FIELD_PAD_Y + 5, TYPE.body, mono)).toBe(5);
    // Midpoint snapping between index 1 ('e') and 2 ('l'): 20 px per char.
    expect(offsetAtPoint(lines, FIELD_PAD_X + 28, FIELD_PAD_Y + 5, TYPE.body, mono)).toBe(1);
    expect(offsetAtPoint(lines, FIELD_PAD_X + 32, FIELD_PAD_Y + 5, TYPE.body, mono)).toBe(2);
    // Clamp above row 0 and below row 1.
    expect(offsetAtPoint(lines, FIELD_PAD_X + 20, -50, TYPE.body, mono)).toBe(1);
    expect(offsetAtPoint(lines, 400, 500, TYPE.body, mono)).toBe(11);

    const emoji = wrapFieldLines('😀x', TYPE.body, 200, mono);
    expect(offsetAtPoint(emoji, FIELD_PAD_X + 8, FIELD_PAD_Y + 5, TYPE.body, mono)).toBe(0);
    expect(offsetAtPoint(emoji, FIELD_PAD_X + 12, FIELD_PAD_Y + 5, TYPE.body, mono)).toBe(2);
    expect(offsetAtPoint(emoji, FIELD_PAD_X + 35, FIELD_PAD_Y + 5, TYPE.body, mono)).toBe(3);
  });
});

describe('Field in UiWindow', () => {
  const make = (
    value: string,
    active: boolean,
    selection: readonly [number, number] | undefined,
    handlers: {
      press?: () => void;
      onSelect?: (s: number, e: number) => void;
      onClear?: () => void;
      onDone?: () => void;
    },
  ): UiContent =>
    Window('W', [
      Field('Name', value, active, handlers.press, {
        key: 'field:name',
        ...(selection ? { selection } : {}),
        ...(handlers.onSelect ? { onSelect: handlers.onSelect } : {}),
        ...(handlers.onClear ? { onClear: handlers.onClear } : {}),
        ...(handlers.onDone ? { onDone: handlers.onDone } : {}),
      }),
    ]);

  it('taps inactive field via press, drags active forward/backward with clamping, and treats small jitter as caret tap', () => {
    const press = vi.fn();
    const onSelect = vi.fn();
    const win = new UiWindow({ measure: mono });
    win.setContent(make('Kaylen', false, undefined, { press, onSelect }));
    win.placeAt(new THREE.Vector3(0, 1.4, -1), head);
    const rect = win.rectOf('key:field:name')!;
    const y = rect.y + rect.h / 2;

    // Tap inactive -> calls press, not onSelect.
    drag(win, [rect.x + FIELD_PAD_X + 20, y], [rect.x + FIELD_PAD_X + 24, y]);
    expect(press).toHaveBeenCalledOnce();
    expect(onSelect).not.toHaveBeenCalled();

    // Active: drag forward [1, 3].
    win.setContent(make('Kaylen', true, [0, 6], { press, onSelect }));
    drag(win, [rect.x + FIELD_PAD_X + 20, y], [rect.x + FIELD_PAD_X + 60, y]);
    expect(onSelect).toHaveBeenLastCalledWith(1, 3);

    // Drag backward [1, 3].
    drag(win, [rect.x + FIELD_PAD_X + 60, y], [rect.x + FIELD_PAD_X + 20, y]);
    expect(onSelect).toHaveBeenLastCalledWith(1, 3);

    // Clamp outside left/right edges.
    drag(win, [rect.x + FIELD_PAD_X + 40, y], [-200, y]);
    expect(onSelect).toHaveBeenLastCalledWith(0, 2);
    drag(win, [rect.x + FIELD_PAD_X + 40, y], [2000, y]);
    expect(onSelect).toHaveBeenLastCalledWith(2, 6);

    // Small jitter (< 10 px) places caret at anchor.
    drag(win, [rect.x + FIELD_PAD_X + 40, y], [rect.x + FIELD_PAD_X + 45, y]);
    expect(onSelect).toHaveBeenLastCalledWith(2, 2);
  });

  it('keeps an in-progress drag alive when dragging directly on an inactive field', () => {
    const win = new UiWindow({ measure: mono });
    let active = false;
    let selection: readonly [number, number] = [0, 0];
    const onClear = vi.fn();
    const onDone = vi.fn();
    const render = (): void => {
      win.setContent(
        make('Kaylen', active, active ? selection : undefined, {
          press: () => {
            active = true;
            selection = [0, 6];
            render();
          },
          onSelect: (s, e) => {
            active = true;
            selection = [s, e];
            render();
          },
          onClear,
          onDone,
        }),
      );
    };
    render();
    win.placeAt(new THREE.Vector3(0, 1.4, -1), head);
    const rect = win.rectOf('key:field:name')!;
    const y = rect.y + rect.h / 2;

    drag(
      win,
      [rect.x + FIELD_PAD_X + 20, y],
      [rect.x + FIELD_PAD_X + 80, y],
      [rect.x + FIELD_PAD_X + 60, y],
    );
    expect(active).toBe(true);
    expect(selection).toEqual([1, 4]);

    // Inline Clear and Done work while active.
    const clear = win.rectOf('key:field:name:clear')!;
    const done = win.rectOf('key:field:name:done')!;
    drag(win, [clear.x + 10, clear.y + 10], [clear.x + 10, clear.y + 10]);
    drag(win, [done.x + 10, done.y + 10], [done.x + 10, done.y + 10]);
    expect(onClear).toHaveBeenCalledOnce();
    expect(onDone).toHaveBeenCalledOnce();
  });

  it('draws selection highlight boxes before text ops', () => {
    const pass: Pass = { measure: mono, ops: [], hits: [], changed: () => {} };
    layoutField(
      pass,
      { type: 'Field', label: 'Name', value: 'Kaylen', active: true, selection: [1, 3] },
      0,
      0,
      400,
    );
    const selIndex = pass.ops.findIndex((op) => op.op === 'box' && op.fill === PALETTE.selection);
    const textIndex = pass.ops.findIndex((op) => op.op === 'text' && op.text === 'Kaylen');
    expect(selIndex).toBeGreaterThanOrEqual(0);
    expect(textIndex).toBeGreaterThan(selIndex);
  });
});
