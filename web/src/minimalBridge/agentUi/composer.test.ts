import { describe, expect, it } from 'vitest';
import { compose } from './composer.ts';
import { validateLayout, validateWidget } from './validator.ts';

const column = (children: unknown[]) => ({ type: 'column', children });
const say = (id: string) => ({
  type: 'button',
  id,
  label: id,
  action: { kind: 'world.invoke', op: 'say', args: { text: 'x'.repeat(8000) } },
});
const files = (record: Record<string, unknown>) => new Map(Object.entries(record));

describe('limits that the vectors cannot express', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];

  it('refuses files over 64 KiB and leaves out what does not fit the document', () => {
    expect(validateWidget('big', { root: column(ids.slice(0, 8).map(say)) }).ok).toBe(true);
    const tooBig = validateWidget('big', { root: column(ids.map(say)) });
    expect(tooBig).toMatchObject({ ok: false, errors: [expect.stringContaining('a widget file may be at most 65536')] });
    expect(validateLayout({ rows: [['a']], title: 'x'.repeat(70_000) }).ok).toBe(false);

    const half = { root: column(ids.slice(0, 5).map(say)) };
    const result = compose(files({ 'widgets/a.json': half, 'widgets/b.json': half, 'widgets/c.json': { root: { type: 'divider' } } }));
    expect(result.widgets.map((w) => w.id)).toEqual(['a']);
    expect(result.errors).toHaveLength(2);
    expect([...result.actions.keys()]).toEqual(['a/a', 'a/b', 'a/c', 'a/d', 'a/e']);
  });

  it('does not throw on junk or deep nesting, and cuts a flood of errors short', () => {
    let nested: unknown = { type: 'divider' };
    for (let i = 0; i < 4000; i++) nested = column([nested]);
    for (const junk of [null, 0, '', [[]], {}, { root: null }, { root: { type: {} } }, { root: nested }]) {
      expect(() => compose(files({ 'layout.json': junk, 'widgets/a.json': junk }))).not.toThrow();
    }
    expect(validateWidget('w', { root: nested }).ok).toBe(false);
    const wrong = column([{ type: 'x' }, { type: 'x' }, { type: 'x' }]);
    const many = validateWidget('w', { root: column(Array.from({ length: 16 }, () => wrong)) });
    if (many.ok) throw new Error('taken');
    expect(many.errors).toHaveLength(25);
    expect(many.errors.at(-1)).toMatch(/ more$/);
  });

  it('keeps the last valid version of a file that broke, and forgets one that is gone', () => {
    const good = { title: 'one', root: { type: 'label', text: 'first' } };
    const first = compose(files({ 'widgets/a.json': good, 'layout.json': { title: 'mine', rows: [['a']] } }));
    const broken = compose(files({ 'widgets/a.json': { root: 1 }, 'layout.json': { rows: 5 } }), first.valid);
    expect(broken.panel).toEqual(first.panel);
    expect(broken.warnings.filter((w) => w.includes('last valid version'))).toHaveLength(2);
    expect(compose(files({}), broken.valid).panel).toBeNull();
  });
});
