import { describe, expect, it } from 'vitest';
import { base64Length, concatBytes, fromBase64, textFromBase64, textToBase64, toBase64 } from './bytes.ts';
import { isObject } from './json.ts';
import { clamp } from './numbers.ts';

describe('the shared helpers', () => {
  it('bytes and texts come back from base64 as they were, also long ones', () => {
    const long = Uint8Array.from({ length: 100_000 }, (_, i) => i % 256);
    expect(fromBase64(toBase64(long))).toEqual(long);
    expect(base64Length(toBase64(long))).toBe(long.length);
    expect(textFromBase64(textToBase64('Grüße, 世界 👋'))).toBe('Grüße, 世界 👋');
    expect(concatBytes([Uint8Array.of(1, 2), new Uint8Array(), Uint8Array.of(3)])).toEqual(Uint8Array.of(1, 2, 3));
  });

  it('an object is one with fields, not null and not a list', () => {
    expect([{}, { a: 1 }].every(isObject)).toBe(true);
    expect([null, undefined, [], 'a', 1].some(isObject)).toBe(false);
  });

  it('a number is kept within its bounds', () => {
    expect([clamp(-1, 0, 2), clamp(1, 0, 2), clamp(3, 0, 2)]).toEqual([0, 1, 2]);
  });

  it('are written once: no other file has a copy of its own', () => {
    const sources = import.meta.glob<string>(['/src/**/*.ts', '!/src/shared/**', '!/src/**/*.test.ts'], { query: '?raw', import: 'default', eager: true });
    const copies = Object.entries(sources).filter(([, text]) => /^(?:export )?(?:const|function) (?:isObject|toBase64|fromBase64|blobToBase64|concatBytes)\b/m.test(text));
    expect(copies.map(([path]) => path)).toEqual([]);
  });
});
