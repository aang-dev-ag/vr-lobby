import { describe, expect, it } from 'vitest';
import { cleanText, formatValue, readPanel } from '../../agentUi/types.ts';
import { compose } from './composer.ts';
import { sanitizeText, validateLayout, validateWidget } from './validator.ts';

interface Verdict {
  name: string;
  file: unknown;
  valid: boolean;
  normalized?: unknown;
  error_contains?: string;
}
interface Vectors {
  widgets: Array<Verdict & { id: string; defaults?: Record<string, unknown> }>;
  layouts: Verdict[];
  compose: Array<{ name: string; files: Record<string, unknown>; panel: unknown; error_count: number; warning_count: number }>;
  formats: Array<{ format?: string; value?: unknown; text: string }>;
  sanitize: Array<{ in: string; out: string; keep_newlines?: boolean }>;
}

const found = import.meta.glob<Vectors>('../../../../protocol/agent-ui-vectors.json', { eager: true, import: 'default' });
const vectors = Object.values(found)[0]!;

describe('protocol/agent-ui-vectors.json', () => {
  it('has every vector', () => {
    const lists = [vectors.widgets, vectors.layouts, vectors.compose, vectors.formats, vectors.sanitize];
    expect(lists.reduce((n, list) => n + list.length, 0)).toBeGreaterThanOrEqual(284);
  });

  it.each(vectors.widgets)('widget: $name', (v) => {
    const result = validateWidget(v.id, v.file);
    expect(result.ok, result.ok ? '' : result.errors.join('\n')).toBe(v.valid);
    if (!result.ok) {
      expect(result.errors.join('\n')).toContain(v.error_contains);
      expect(result.errors.every((e) => e.startsWith('widgets/'))).toBe(true);
    } else if (v.normalized) {
      expect(result.value.widget).toEqual(v.normalized);
      expect(Object.fromEntries(result.value.defaults)).toEqual(v.defaults);
      // What was checked once stays valid and the same when checked again.
      const { id: _, ...again } = v.normalized as Record<string, unknown>;
      expect(validateWidget(v.id, again)).toMatchObject({ ok: true, value: { widget: v.normalized } });
    }
  });

  it.each(vectors.layouts)('layout: $name', (v) => {
    const result = validateLayout(v.file);
    expect(result.ok).toBe(v.valid);
    if (result.ok) expect(result.value).toEqual(v.normalized);
    else expect(result.errors.join('\n')).toContain(v.error_contains);
  });

  it.each(vectors.compose)('compose: $name', (v) => {
    const result = compose(new Map(Object.entries(v.files)));
    expect(result.panel).toEqual(v.panel);
    expect(result.errors, result.errors.join('\n')).toHaveLength(v.error_count);
    expect(result.warnings, result.warnings.join('\n')).toHaveLength(v.warning_count);
    // The page reads what the host composed.
    if (result.panel) expect(readPanel({ ...result.panel, revision: 1 })).not.toBeNull();
  });

  it.each(vectors.formats)('format $format of $value', (v) => {
    expect(formatValue(v.value, v.format)).toBe(v.text);
  });

  it.each(vectors.sanitize)('cleans $in', (v) => {
    expect(sanitizeText(v.in, v.keep_newlines === true)).toBe(v.out);
    expect(cleanText(v.in, 500, v.keep_newlines === true)).toBe(v.out);
  });
});
