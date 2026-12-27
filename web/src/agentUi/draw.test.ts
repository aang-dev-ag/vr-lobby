import { describe, expect, it, vi } from 'vitest';
import { canvasMeasure, dirtyKey, drawPanel, fontString } from './draw.ts';
import { COUNTER_PANEL, COUNTER_STATE, LONG_STATE, PERMISSION_AGENT } from './samples.ts';
import { lay } from './testHelpers.testhelper.ts';
import { readAgent } from './types.ts';

/** A canvas context that writes down what is done to it. */
function recorder(): { ctx: CanvasRenderingContext2D; calls: Array<[string, ...unknown[]]>; props: Record<string, unknown> } {
  const calls: Array<[string, ...unknown[]]> = [];
  const props: Record<string, unknown> = {};
  const ctx = new Proxy(
    {},
    {
      get: (_t, name: string) =>
        name === 'measureText'
          ? (text: string) => ({ width: text.length * 10 })
          : name in props
            ? props[name]
            : (...args: unknown[]) => {
                calls.push([name, ...args]);
              },
      set: (_t, name: string, value) => {
        props[name] = value;
        calls.push([`set ${name}`, value]);
        return true;
      },
    },
  ) as unknown as CanvasRenderingContext2D;
  return { ctx, calls, props };
}

describe('dirtyKey', () => {
  const index = (l: ReturnType<typeof lay>, key: string): number => l.hits.findIndex((h) => h.key === key);

  it('is the same for the same picture', () => {
    expect(dirtyKey(lay(COUNTER_PANEL, COUNTER_STATE), -1, -1)).toBe(dirtyKey(lay(COUNTER_PANEL, COUNTER_STATE), -1, -1));
    // State nothing shows.
    expect(dirtyKey(lay(COUNTER_PANEL, { ...COUNTER_STATE, 'other.key': 5 }), -1, -1)).toBe(dirtyKey(lay(COUNTER_PANEL, COUNTER_STATE), -1, -1));
    // A value that rounds to what is shown already.
    expect(dirtyKey(lay(COUNTER_PANEL, { ...COUNTER_STATE, 'score.count': 12.2 }), -1, -1)).toBe(dirtyKey(lay(COUNTER_PANEL, COUNTER_STATE), -1, -1));
    // A revision alone.
    expect(dirtyKey(lay({ ...COUNTER_PANEL, revision: 99 }, COUNTER_STATE), -1, -1)).toBe(dirtyKey(lay(COUNTER_PANEL, COUNTER_STATE), -1, -1));
  });

  it('changes with anything that shows', () => {
    const base = lay(COUNTER_PANEL, COUNTER_STATE);
    const key = dirtyKey(base, -1, -1);
    const plus = index(base, 'node:score/plus');
    const different = [
      dirtyKey(lay(COUNTER_PANEL, { ...COUNTER_STATE, 'score.count': 13 }), -1, -1),
      dirtyKey(lay(COUNTER_PANEL, { ...COUNTER_STATE, 'sound.muted': true }), -1, -1),
      dirtyKey(lay(COUNTER_PANEL, { ...COUNTER_STATE, 'sound.volume': 0.7 }), -1, -1),
      dirtyKey(lay(COUNTER_PANEL, COUNTER_STATE, { agent: readAgent({ name: 'A', status: 'idle' }) }), -1, -1),
      dirtyKey(lay(COUNTER_PANEL, COUNTER_STATE, { agent: readAgent(PERMISSION_AGENT) }), -1, -1),
      dirtyKey(lay(COUNTER_PANEL, COUNTER_STATE, { errors: ['x'] }), -1, -1),
      dirtyKey(lay(COUNTER_PANEL, COUNTER_STATE, { change: { label: 'x', changes: [] } }), -1, -1),
      dirtyKey(lay(COUNTER_PANEL, COUNTER_STATE, { status: { text: 'hello', dim: false, tail: false } }), -1, -1),
      dirtyKey(lay({ ...COUNTER_PANEL, title: 'other' }, COUNTER_STATE), -1, -1),
      dirtyKey(base, plus, -1),
      dirtyKey(base, plus, plus),
      dirtyKey(base, index(base, 'node:score/minus'), -1),
      dirtyKey(base, index(base, 'node:sound/volume'), -1),
      dirtyKey(base, index(base, 'host:close'), -1),
    ];
    expect(new Set([key, ...different]).size).toBe(different.length + 1);
  });

  it('follows the scrolling, and ignores what is scrolled out of sight', () => {
    const buttons = Array.from({ length: 12 }, (_, i) => ({ type: 'button', id: `b${i}`, label: 'x' }));
    const tall = {
      version: 1,
      widgets: [
        { id: 'y', root: { type: 'column', children: buttons } },
        { id: 'z', root: { type: 'column', children: [...buttons, { type: 'slider', id: 'pitch', bind: 'p.pitch', min: 0, max: 10, step: 1, label: 'Pitch' }] } },
      ],
    };
    const top = lay(tall, LONG_STATE);
    expect(dirtyKey(lay(tall, LONG_STATE, { scrollY: 40 }), -1, -1)).not.toBe(dirtyKey(top, -1, -1));
    // The slider lies below the fold at the top: what it shows changes nothing up here.
    expect(top.hits.some((h) => h.key === 'node:z/pitch')).toBe(false);
    expect(dirtyKey(lay(tall, { ...LONG_STATE, 'p.pitch': 7 }), -1, -1)).toBe(dirtyKey(top, -1, -1));
    const end = lay(tall, LONG_STATE, { scrollY: 1e9 });
    expect(end.hits.some((h) => h.key === 'node:z/pitch')).toBe(true);
    expect(dirtyKey(lay(tall, { ...LONG_STATE, 'p.pitch': 7 }, { scrollY: 1e9 }), -1, -1)).not.toBe(dirtyKey(end, -1, -1));
  });
});

describe('drawPanel', () => {
  it('never asks for a negative size, however thin a thing is', () => {
    const { ctx, calls } = recorder();
    const base = lay(COUNTER_PANEL, COUNTER_STATE);
    const thin = { op: 'rect', x: 0, y: 0, w: 4, h: 4, r: 18, fill: 'button', stroke: 'none', clip: true, hit: 0 } as const;
    drawPanel(ctx, { ...base, commands: [thin] }, 0, -1);
    const shapes = calls.filter(([name]) => name === 'roundRect' || name === 'rect');
    expect(shapes.length).toBeGreaterThanOrEqual(3);
    for (const [, , , ...sizes] of shapes) for (const n of sizes) expect(n).toBeGreaterThanOrEqual(0);
  });

  it('paints the rest when one thing cannot be drawn', () => {
    const { ctx, calls } = recorder();
    const l = lay(COUNTER_PANEL, COUNTER_STATE);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bad = new Proxy(ctx, {
      get: (t, k) => (k === 'arc' ? () => { throw new RangeError('no'); } : Reflect.get(t, k)),
      set: (t, k, v) => Reflect.set(t, k, v),
    });
    drawPanel(bad, l);
    expect(warn).toHaveBeenCalledTimes(1);
    const painted = calls.filter(([name]) => name === 'fillText').length;
    expect(painted).toBe(l.commands.filter((c) => c.op === 'text').length);
    expect(calls.filter(([n]) => n === 'save').length).toBe(calls.filter(([n]) => n === 'restore').length);
    warn.mockRestore();
  });

  it('writes every string as plain text and clips the content to its viewport', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const l = lay(
      { version: 1, widgets: [{ id: 'w', title: evil, root: { type: 'column', children: [{ type: 'text', text: evil }, { type: 'button', id: 'b', label: '<b>x</b>' }] } }] },
      {},
      { agent: readAgent({ name: evil, status: 'idle' }) },
    );
    const { ctx, calls } = recorder();
    drawPanel(ctx, l, -1, -1, 2);
    expect(calls[0]).toEqual(['setTransform', 2, 0, 0, 2, 0, 0]);
    expect(calls[1]).toEqual(['clearRect', 0, 0, 1024, l.height]);
    const names = new Set(calls.map((c) => c[0]));
    // Nothing but paths, fills and text: no images, no markup.
    for (const name of names) {
      expect(['setTransform', 'clearRect', 'save', 'restore', 'beginPath', 'rect', 'roundRect', 'clip', 'fill', 'stroke', 'arc', 'fillText']).toContain(name.replace(/^set .*/, 'fill'));
    }
    const written = calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
    expect(written).toContain('<b>x</b>');
    expect(written.filter((t) => t === evil).length).toBeGreaterThanOrEqual(1);

    // Between save and restore: the clip to the content, then everything the agent wrote.
    const save = calls.findIndex((c) => c[0] === 'save');
    const restore = calls.findIndex((c) => c[0] === 'restore');
    expect(calls.slice(save, save + 4)).toEqual([['save'], ['beginPath'], ['rect', l.content.x, l.content.y, l.content.w, l.content.h], ['clip']]);
    expect(calls.filter((c) => c[0] === 'save')).toHaveLength(1);
    const inside = calls.slice(save, restore).filter((c) => c[0] === 'fillText').map((c) => c[1]);
    expect(inside).toContain('<b>x</b>');
    expect(inside).toContain(evil);
    const outside = [...calls.slice(0, save), ...calls.slice(restore)].filter((c) => c[0] === 'fillText').map((c) => c[1]);
    expect(outside).toContain('only you see this');
    expect(outside).not.toContain('<b>x</b>');
  });

  it('lights up what is hovered and what is pressed', () => {
    const l = lay(COUNTER_PANEL, COUNTER_STATE);
    const plus = l.hits.findIndex((h) => h.key === 'node:score/plus');
    const fills = (hover: number, pressed: number): unknown[] => {
      const { ctx, calls } = recorder();
      drawPanel(ctx, l, hover, pressed);
      return calls.filter((c) => c[0] === 'set fillStyle' || c[0] === 'set strokeStyle').map((c) => `${c[0]} ${String(c[1])}`);
    };
    const plain = fills(-1, -1);
    const hovered = fills(plus, -1);
    const pressed = fills(plus, plus);
    expect(plain).not.toContain('set strokeStyle #ffffff');
    expect(hovered).toContain('set strokeStyle #ffffff');
    expect(hovered).not.toEqual(plain);
    expect(pressed).not.toEqual(hovered);
  });
});

describe('measuring on a canvas', () => {
  it('asks once for each text and font', () => {
    let asked = 0;
    const fake = {
      font: '',
      measureText(text: string) {
        asked += 1;
        return { width: text.length * (fake.font.startsWith('600') ? 12 : 10) };
      },
    };
    const measure = canvasMeasure(fake as unknown as CanvasRenderingContext2D);
    expect(measure('abc', { size: 30, weight: 500 })).toBe(30);
    expect(measure('abc', { size: 30, weight: 600 })).toBe(36);
    expect(measure('abc', { size: 30, weight: 500 })).toBe(30);
    expect(asked).toBe(2);
    expect(fontString({ size: 30, weight: 600 })).toBe('600 30px -apple-system, "Segoe UI", Roboto, sans-serif');
  });
});
