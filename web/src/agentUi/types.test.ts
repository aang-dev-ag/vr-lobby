import { describe, expect, it } from 'vitest';
import { formatValue } from './types.ts';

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
