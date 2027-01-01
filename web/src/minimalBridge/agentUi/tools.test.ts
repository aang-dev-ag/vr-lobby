import { describe, expect, it, vi } from 'vitest';
import { HOSTED, OUTSIDER, button, harness, widget } from './fakes.testhelper.ts';

const label = (words: string) => widget({ type: 'label', text: words });

describe('panel_* tools', () => {
  it('are the hosted agent\'s alone', async () => {
    const h = await harness();
    expect(h.host.tools(HOSTED).map((t) => t.name)).toEqual([
      'panel_get',
      'panel_set',
      'panel_patch',
      'panel_set_state',
      'panel_clear',
      'panel_help',
      'panel_take_picture',
    ]);
    expect(h.host.tools(OUTSIDER)).toEqual([]);
    expect((await h.call('panel_get', {}, OUTSIDER)).isError).toBe(true);
    expect(await h.refusal('ui_nothing')).toContain('unknown_op');
  });

  it('panel_set writes widgets and the layout, and refuses what does not fit', async () => {
    const h = await harness();
    expect(await h.ok('panel_set', { id: 'a', doc: label('a') })).toMatchObject({ ok: true, node_count: 2 });
    await h.ok('panel_set', { id: 'b', doc: label('b') });
    await h.ok('panel_set', { layout: true, doc: { rows: [['b', 'a']] } });
    expect(await h.ok('panel_get')).toMatchObject({ ok: true, panel: { layout: { rows: [['b', 'a']] } } });
    expect(await h.refusal('panel_set', { id: 'a', doc: widget({ type: 'table' }) })).toContain('reserved for later');
    expect(await h.refusal('panel_set', { id: 'A', doc: label('a') })).toContain('not a widget id');
    expect(await h.refusal('panel_set', { doc: label('a') })).toContain('give either');
    const many = widget(...Array.from({ length: 15 }, (_, i) => button(`b${i}`, { kind: 'agent.cancel' })));
    await h.ok('panel_set', { id: 'c', doc: many });
    expect(await h.refusal('panel_set', { id: 'd', doc: widget(button('x', { kind: 'agent.cancel' }), button('y', { kind: 'agent.cancel' })) })).toMatch(/^limit: /);
  });

  it('panel_patch merges into a document and checks the result', async () => {
    const h = await harness();
    await h.ok('panel_set', { id: 'a', doc: { title: 'old', root: { type: 'label', text: 'x' } } });
    await h.ok('panel_patch', { id: 'a', patch: { title: null, root: { text: 'y' } } });
    expect((await h.ok('panel_get')).documents['widgets/a.json']).toEqual({ root: { type: 'label', text: 'y' } });
    expect(await h.refusal('panel_patch', { id: 'a', patch: { root: { colour: 'red' } } })).toContain('unknown property');
    expect(await h.refusal('panel_patch', { id: 'z', patch: {} })).toMatch(/^not_found/);
    await h.ok('panel_patch', { layout: true, patch: { rows: [['a']], title: 'mine' } });
    expect((await h.ok('panel_get')).panel.title).toBe('mine');
  });

  it('panel_set_state and panel_get write and read the values, but none of a timer', async () => {
    const h = await harness();
    await h.ok('panel_set', { id: 'w', doc: widget(button('s', { kind: 'timer.start', key: 't', seconds: 5 })) });
    await h.ok('panel_set_state', { values: { 'score.red': 3, note: 'a\u200bb' } });
    expect(h.state()).toEqual({ 'score.red': 3, note: 'ab' });
    expect((await h.ok('panel_get')).state).toEqual({ 'score.red': 3, note: 'ab' });
    expect(await h.refusal('panel_set_state', { values: { ok: 1, 't.remaining': 9 } })).toContain('belongs to the timer "t"');
    expect(await h.refusal('panel_set_state', { values: { Bad: 1 } })).toContain('not a state key');
    expect(await h.refusal('panel_set_state', { values: { a: null } })).toContain('must be a number');
    expect((await h.ok('panel_get')).state).not.toHaveProperty('ok');
  });

  it('panel_clear takes off one widget, the layout or everything', async () => {
    const h = await harness();
    await h.ok('panel_set', { id: 'a', doc: label('a') });
    await h.ok('panel_set', { id: 'b', doc: label('b') });
    await h.ok('panel_set', { layout: true, doc: { rows: [['a', 'b']] } });
    await h.ok('panel_clear', { layout: true });
    await h.ok('panel_clear', { id: 'a' });
    expect((await h.ok('panel_get')).widgets).toEqual([{ id: 'b', title: 'b', nodes: 2 }]);
    expect(await h.refusal('panel_clear', { id: 'a' })).toMatch(/^not_found/);
    expect(await h.refusal('panel_clear')).toContain('give either');
    await h.ok('panel_clear', { all: true });
    expect(h.frames.at(-1)).toMatchObject({ panel: null });
  });

  it('panel_help gives the index, the guide and each recipe', async () => {
    const h = await harness();
    const read = async (args: Record<string, unknown>) => {
      const [first] = (await h.call('panel_help', args)).content;
      return first?.type === 'text' ? first.text : '';
    };
    expect(await read({})).toContain('world-buttons');
    expect(await read({ name: 'guide' })).toContain('# Your panel in the VR lobby');
    expect(await read({ name: 'counter' })).toContain('# Counter');
    expect(await h.refusal('panel_help', { name: 'constructor' })).toMatch(/^not_found/);
  });

  it('validates optional wake text on timer.start only', async () => {
    const h = await harness();
    await h.ok('panel_set', {
      id: 'w',
      doc: widget(button('start', { kind: 'timer.start', key: 'tea', seconds: 5, wake: 'Tea\u200b is ready' })),
    });
    const widgets = (await h.ok('panel_get')).panel.widgets as Array<{ root: { children: Array<{ action: { wake: string } }> } }>;
    expect(widgets[0].root.children[0].action.wake).toBe('Tea is ready');

    expect(await h.refusal('panel_set', { id: 'w', doc: widget(button('s', { kind: 'timer.start', key: 'tea', seconds: 5, wake: '  \u200b ' })) })).toContain('wake: must not be empty');
    expect(await h.refusal('panel_set', { id: 'w', doc: widget(button('s', { kind: 'timer.start', key: 'tea', seconds: 5, wake: 'x'.repeat(501) })) })).toContain('at most 500');
    expect(await h.refusal('panel_set', { id: 'w', doc: widget(button('s', { kind: 'timer.start', key: 'tea', seconds: 5, wake: 42 })) })).toContain('must be a text');
    expect(await h.refusal('panel_set', { id: 'w', doc: widget(button('p', { kind: 'timer.pause', key: 'tea', wake: 'no' })) })).toContain('wake: unknown property');
    expect(await h.refusal('panel_set', { id: 'w', doc: widget(button('r', { kind: 'timer.reset', key: 'tea', wake: 'no' })) })).toContain('wake: unknown property');
  });

  it('panel_take_picture pictures the panel in front, at most twice a second', async () => {
    const takeUiScreenshot = vi.fn((width: number) => ({ mime: 'image/png', data_b64: 'AA==', width, height: 10 }));
    const h = await harness({ takeUiScreenshot });
    await h.ok('panel_set', { id: 'a', doc: label('a') });
    const result = await h.call('panel_take_picture');
    expect(result.content[0]).toEqual({ type: 'image', data: 'AA==', mimeType: 'image/png' });
    expect(result.content[1]).toMatchObject({ text: expect.stringContaining('768 x 10') });
    expect(await h.refusal('panel_take_picture')).toMatch(/^limit/);
    h.clock.advance(500);
    expect(await h.refusal('panel_take_picture', { width: 100 })).toContain('width must be');
    takeUiScreenshot.mockReturnValueOnce(null as never);
    expect(await h.refusal('panel_take_picture')).toMatch(/^unavailable/);
    h.host.front(null);
    h.clock.advance(500);
    expect(await h.refusal('panel_take_picture')).toContain('another conversation');
  });
});
