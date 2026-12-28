import { describe, expect, it } from 'vitest';
import { COUNTER_PANEL, LONG_PANEL, PERMISSION_AGENT, TIMER_PANEL } from './samples.ts';
import {
  MAX_CHILDREN,
  MAX_DEPTH,
  MAX_NODES,
  MAX_WIDGETS,
  MAX_WIDGET_TEXT,
  formatValue,
  readAgent,
  readChange,
  readErrors,
  readPanel,
  readProviders,
  readState,
  type ContainerNode,
  type PanelNode,
} from './types.ts';

function panelOf(root: unknown, extra: Record<string, unknown> = {}): unknown {
  return { version: 1, revision: 1, title: 't', layout: { rows: [['w']] }, widgets: [{ id: 'w', root }], ...extra };
}

function count(node: PanelNode): number {
  return 1 + ('children' in node ? node.children.reduce((n, c) => n + count(c), 0) : 0);
}

function depth(node: PanelNode): number {
  return 1 + ('children' in node ? Math.max(0, ...node.children.map(depth)) : 0);
}

describe('formatValue', () => {
  it.each([
    ['text', 'hello', 'hello'],
    ['text', 3, '3'],
    ['text', 3.14159, '3.142'],
    ['text', 0.1 + 0.2, '0.3'],
    ['text', -0, '0'],
    ['text', true, 'true'],
    ['text', undefined, '—'],
    ['text', null, '—'],
    ['text', Number.NaN, '—'],
    ['integer', 2.5, '3'],
    ['integer', -2.4, '-2'],
    ['integer', -0.2, '0'],
    ['integer', '7', '—'],
    ['decimal1', 2, '2.0'],
    ['decimal1', 2.26, '2.3'],
    ['decimal1', -1.25, '-1.3'],
    ['decimal1', -0.04, '0.0'],
    ['decimal1', true, '—'],
    ['percent', 0.42, '42%'],
    ['percent', 1, '100%'],
    ['percent', undefined, '—'],
    ['duration', 300, '5:00'],
    ['duration', 3723, '1:02:03'],
    ['duration', 59.01, '1:00'],
    ['duration', 0, '0:00'],
    ['duration', -4, '0:00'],
    ['duration', 'soon', '—'],
    ['duration', Number.POSITIVE_INFINITY, '—'],
  ] as const)('%s of %s is %s', (format, value, text) => {
    expect(formatValue(value, format)).toBe(text);
  });

  it('takes a format it does not know for text', () => {
    expect(formatValue(2.5, 'currency')).toBe('2.5');
    expect(formatValue(2.5)).toBe('2.5');
  });
});

describe('readPanel', () => {
  it('reads the samples whole', () => {
    const timer = readPanel(TIMER_PANEL)!;
    expect(timer.revision).toBe(3);
    expect(timer.widgets.map((w) => w.id)).toEqual(['timer']);
    expect(count(timer.widgets[0].root)).toBe(10);
    const root = timer.widgets[0].root as ContainerNode;
    expect(root).toMatchObject({ type: 'column', gap: 16, padding: 0, justify: 'start', align: 'stretch' });
    expect(root.children[0]).toMatchObject({ type: 'row', gap: 12, justify: 'between', align: 'center' });
    expect(root.children[3]).toMatchObject({ children: [{ type: 'button', id: 'start', tone: 'primary', grow: 1, action: { kind: 'timer.start' } }, {}, {}] });
    expect(readPanel(COUNTER_PANEL)!.layout.rows).toEqual([['score', 'sound']]);
    expect(readPanel(LONG_PANEL)!.widgets).toHaveLength(8);
  });

  it('is null for what is no panel', () => {
    for (const raw of [null, undefined, 3, 'x', [], {}, { version: 2, widgets: [] }, panelOf(null), panelOf({ type: 'table' }), { version: 1, widgets: 'no' }]) {
      expect(readPanel(raw)).toBeNull();
    }
  });

  it('drops a node it does not know and keeps the others', () => {
    const doc = readPanel(
      panelOf({
        type: 'column',
        children: [{ type: 'image', src: 'http://x' }, { type: 'label', text: 'kept' }, 7, null, { type: 'list' }, { text: 'no type' }],
      }),
    )!;
    expect((doc.widgets[0].root as ContainerNode).children).toEqual([{ type: 'label', text: 'kept' }]);
  });

  it('drops controls that break their rules', () => {
    const doc = readPanel(
      panelOf({
        type: 'column',
        children: [
          { type: 'button', label: 'no id' },
          { type: 'button', id: 'Bad Id', label: 'x' },
          { type: 'button', id: 'ok', label: 'first' },
          { type: 'button', id: 'ok', label: 'the same id again' },
          { type: 'toggle', id: 't', label: 'no bind' },
          { type: 'slider', id: 's1', bind: 'a.b', min: 5, max: 5, step: 1 },
          { type: 'slider', id: 's2', bind: 'a.b', min: 0, max: 5, step: 0 },
          { type: 'slider', id: 's3', bind: 'a.b', min: 0, max: 5, step: 1 },
          { type: 'status', bind: 'Not A Key' },
          { type: 'progress' },
        ],
      }),
    )!;
    expect((doc.widgets[0].root as ContainerNode).children.map((c) => ('id' in c ? c.id : c.type))).toEqual(['ok', 's3']);
  });

  it('clamps numbers and falls back for wrong words', () => {
    const doc = readPanel(
      panelOf(
        {
          type: 'row',
          gap: 9999,
          padding: -5,
          justify: 'sideways',
          align: 7,
          grow: 100,
          width: 5,
          height: 1e9,
          children: [{ type: 'text', text: 'x', lines: 99, tone: 'pink', style: 'huge', format: 'hex', align: 'middle' }],
        },
        { layout: { gap: 1000, padding: -1, rows: 'no' }, revision: -4, title: 9 },
      ),
    )!;
    expect(doc.widgets[0].root).toMatchObject({ gap: 64, padding: 0, justify: 'start', align: 'center', grow: 8, width: 8, height: 1000 });
    expect((doc.widgets[0].root as ContainerNode).children[0]).toMatchObject({ lines: 8, tone: 'ink', style: 'body', format: 'text', align: 'start' });
    expect(doc).toMatchObject({ revision: 0, title: 'agent panel', layout: { gap: 64, padding: 0, rows: [['w']] } });
  });

  it('keeps to the limits', () => {
    const wide = { type: 'column', children: Array.from({ length: 40 }, () => ({ type: 'label', text: 'x' })) };
    expect((readPanel(panelOf(wide))!.widgets[0].root as ContainerNode).children).toHaveLength(MAX_CHILDREN);

    let deep: unknown = { type: 'label', text: 'bottom' };
    for (let i = 0; i < 40; i++) deep = { type: 'column', children: [deep] };
    expect(depth(readPanel(panelOf(deep))!.widgets[0].root)).toBe(MAX_DEPTH);

    const level = (n: number): unknown => ({ type: 'row', children: Array.from({ length: 16 }, () => (n > 0 ? level(n - 1) : { type: 'divider' })) });
    expect(count(readPanel(panelOf(level(3)))!.widgets[0].root)).toBe(MAX_NODES);

    const wordy = { type: 'column', children: Array.from({ length: 10 }, () => ({ type: 'text', text: 'x'.repeat(5000) })) };
    const texts = (readPanel(panelOf(wordy))!.widgets[0].root as ContainerNode).children.map((c) => ('text' in c ? (c.text ?? '').length : 0));
    expect(texts.slice(0, 5)).toEqual([500, 500, 500, 500, 0]);
    expect(texts.reduce((a, b) => a + b, 0)).toBe(MAX_WIDGET_TEXT);

    const many = { version: 1, widgets: Array.from({ length: 30 }, (_, i) => ({ id: `w${i}`, root: { type: 'divider' } })) };
    const doc = readPanel(many)!;
    expect(doc.widgets).toHaveLength(MAX_WIDGETS);
    expect(doc.layout.rows).toEqual(doc.widgets.map((w) => [w.id]));
  });

  it('puts the rows right', () => {
    const doc = readPanel({
      version: 1,
      layout: { rows: [['b', 'ghost', 'b', 'a', 'x', 'y', 'z', 'c'], [], 'no', ['a'], ['d']] },
      widgets: ['a', 'b', 'c', 'd', 'e', 'a'].map((id) => ({ id, root: { type: 'divider' } })),
    })!;
    // A widget once; four in a row at most; what no row names, at the end.
    expect(doc.layout.rows).toEqual([['b', 'a', 'c'], ['d'], ['e']]);
  });

  it('takes out characters that hide or reorder text', () => {
    const doc = readPanel(panelOf({ type: 'column', children: [{ type: 'text', text: 'a\u202Eb\u200Bc\nd\u0007' }, { type: 'label', text: 'a\nb' }] }))!;
    expect((doc.widgets[0].root as ContainerNode).children).toMatchObject([{ text: 'abc\nd' }, { text: 'ab' }]);
  });

  it('never throws, whatever it is given', () => {
    let seed = 12345;
    const rnd = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pick = <T>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)];
    const types = ['column', 'row', 'spacer', 'divider', 'label', 'text', 'value', 'status', 'badge', 'progress', 'button', 'toggle', 'slider', 'table', '', 3];
    const junk = (): unknown =>
      pick([null, undefined, 0, -1, 1e308, Number.NaN, Number.POSITIVE_INFINITY, '', 'x', 'a.b', '\u0000\u202E', 'x'.repeat(3000), true, [], {}, [[]], { bind: 'a' }, { kind: 'prompt' }]);
    const node = (d: number): unknown => {
      if (rnd() < 0.1) return junk();
      const n: Record<string, unknown> = { type: pick(types) };
      for (const k of ['id', 'bind', 'text', 'label', 'format', 'style', 'tone', 'align', 'justify', 'lines', 'min', 'max', 'step', 'size', 'grow', 'width', 'height', 'gap', 'padding', 'on', 'action']) {
        if (rnd() < 0.4) n[k] = rnd() < 0.5 ? junk() : pick(['a', 'a.b', 'ok', 'ink', 'center', 'percent', 1, 0, 5, 0.5]);
      }
      if (d > 0 && rnd() < 0.7) n.children = rnd() < 0.1 ? junk() : Array.from({ length: Math.floor(rnd() * (d === 4 ? 20 : 4)) }, () => node(d - 1));
      return n;
    };
    for (let i = 0; i < 300; i++) {
      const raw = {
        version: rnd() < 0.9 ? 1 : junk(),
        revision: rnd() < 0.5 ? i : junk(),
        title: junk(),
        layout: rnd() < 0.5 ? { rows: [[pick(['a', 'b', 'zz']), junk()], junk()], gap: junk(), padding: junk() } : junk(),
        widgets: rnd() < 0.9 ? Array.from({ length: Math.floor(rnd() * 12) }, () => ({ id: pick(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'A', junk()]), title: junk(), root: node(4) })) : junk(),
      };
      const doc = readPanel(raw);
      if (!doc) continue;
      expect(doc.widgets.length).toBeGreaterThan(0);
      expect(doc.widgets.length).toBeLessThanOrEqual(MAX_WIDGETS);
      expect(doc.layout.rows.flat().sort()).toEqual(doc.widgets.map((w) => w.id).sort());
      for (const w of doc.widgets) {
        expect(count(w.root)).toBeLessThanOrEqual(MAX_NODES);
        expect(depth(w.root)).toBeLessThanOrEqual(MAX_DEPTH);
      }
      // What came out is plain data that reads back the same.
      expect(readPanel(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
    }
  });

  it('survives an object that throws', () => {
    const bomb = { version: 1, get widgets(): unknown { throw new Error('boom'); } };
    expect(readPanel(bomb)).toBeNull();
    expect(readState(new Proxy({}, { ownKeys: () => { throw new Error('boom'); } }))).toEqual({});
  });
});

describe('readState and the host frames', () => {
  it('keeps scalars under well-formed keys', () => {
    expect(
      readState({ 'timer.remaining': 5, on: true, name: 'x\u200B', Bad: 1, 'a..b': 1, 'a.b.c.d.e': 1, nested: { a: 1 }, list: [1], inf: Number.POSITIVE_INFINITY, none: null }),
    ).toEqual({ 'timer.remaining': 5, on: true, name: 'x' });
    expect(readState(null)).toEqual({});
    expect(readState([1, 2])).toEqual({});
    const big: Record<string, number> = {};
    for (let i = 0; i < 2000; i++) big[`k${i}`] = i;
    expect(Object.keys(readState(big))).toHaveLength(256);
    expect((readState({ s: 'y'.repeat(9000) }).s as string).length).toBe(500);
  });

  it('reads errors, an agent and a change', () => {
    expect(readErrors(['a', 3, '', 'b'])).toEqual(['a', 'b']);
    expect(readErrors('no')).toEqual([]);
    expect(readAgent(PERMISSION_AGENT)).toMatchObject({ name: 'Claude Code', status: 'waiting-permission', permission: { id: 'perm-1', options: [{ id: 'allow' }, {}, {}] } });
    expect(readAgent({ name: 'x', status: 'dancing' })).toBeNull();
    expect(readAgent(null)).toBeNull();
    // A question only counts while the agent waits for the answer.
    expect(readAgent({ ...PERMISSION_AGENT, status: 'idle' })!.permission).toBeUndefined();
    const lines = readAgent({ status: 'waiting-permission', permission: { id: 'p', detail: Array.from({ length: 30 }, () => 'z'.repeat(999)), options: [{ id: 'a', kind: 'maybe' }, 5] } })!;
    expect(lines.name).toBe('Agent');
    expect(lines.permission!.detail).toHaveLength(8);
    expect(lines.permission!.detail[0]).toHaveLength(200);
    expect(lines.permission!.options).toEqual([]);
    expect(readAgent({ name: 'x', status: 'idle', mode: 'Manual\u202e', auto_approve: true, confirm: { id: 'c1', kind: 'auto_approve' } })).toEqual({ name: 'x', status: 'idle', mode: 'Manual', auto_approve: true });
    expect(readAgent({ name: 'x', status: 'idle', auto_approve: 'yes', confirm: { id: 'c1', kind: 'auto_approve' } })).toEqual({ name: 'x', status: 'idle', confirm: { id: 'c1', kind: 'auto_approve' } });
    for (const confirm of [{ id: 'c1', kind: 'other' }, { id: '', kind: 'auto_approve' }, 'c1']) expect(readAgent({ name: 'x', status: 'idle', confirm })).toEqual({ name: 'x', status: 'idle' });
    expect(readChange({ label: 'Added the timer widget', changes: [{ kind: 'added', what: 'widget', id: 'timer' }, 4] })).toEqual({
      label: 'Added the timer widget',
      changes: [{ kind: 'added', what: 'widget', id: 'timer' }],
    });
    expect(readChange(null)).toBeNull();
  });

  it('reads providers and agent model/effort selectors', () => {
    expect(readProviders({
      active: 'oc',
      providers: [
        { id: 'oc', name: 'OpenCode', transport: 'relay' },
        { id: 'bad id', name: 'Bad', transport: 'stdio' },
        { id: 'pi', name: 'Pi', transport: 'unknown' },
      ],
    })).toEqual({
      active: 'oc',
      providers: [
        { id: 'oc', name: 'OpenCode', transport: 'relay' },
        { id: 'pi', name: 'Pi', transport: 'stdio' },
      ],
    });
    expect(readProviders({ active: 'missing', providers: [{ id: 'a', name: 'A', transport: 'ws' }] })).toEqual({
      active: null,
      providers: [{ id: 'a', name: 'A', transport: 'ws' }],
    });
    const ag = readAgent({
      name: 'OpenCode',
      status: 'idle',
      provider_id: 'oc',
      model: { current: 'm1', options: [{ value: 'm1', name: 'Model 1' }, { value: 'm2', name: 'Model 2' }] },
      effort: { current: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    });
    expect(ag?.provider_id).toBe('oc');
    expect(ag?.model?.current).toBe('m1');
    expect(ag?.model?.options).toHaveLength(2);
    expect(ag?.effort?.current).toBe('high');
  });
});
