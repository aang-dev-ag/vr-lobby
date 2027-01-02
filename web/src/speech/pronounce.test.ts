import { describe, expect, it } from 'vitest';
import { pronounce, pronouncer } from './pronounce.ts';

describe('pronunciations', () => {
  it.each([
    ['GUPPI is here, and guppi’s too.', 'Guppy is here, and Guppy’s too.'],
    ['Open GitHub, then OpenCode.', 'Open Git Hub, then Open Code.'],
    ['Ask A.B.E. or A-B-E.', 'Ask Abe or Abe.'],
    ['Karel has sadar', 'Car el has saydar'],
    ['the Quinlans and a Quinlan', 'the Quinlans and a Quinlan'],
  ])('%j is given to the voice as %j', (written, said) => {
    expect(pronounce(written)).toBe(said);
  });

  it('leaves longer words that only hold one alone', () => {
    expect(pronounce('Abel scuttled the JSONL todos')).toBe('Abel scuttled the JSONL todos');
  });

  it('keeps to the case where a rule asks for it', () => {
    const say = pronouncer([{ match: 'TO-DO', say: 'to-do', case_sensitive: true }]);
    expect(say('TO-DO To-Do')).toBe('to-do To-Do');
  });

  it('does not change what another rule put there', () => {
    const say = pronouncer([{ match: 'a', say: 'b' }, { match: 'b', say: 'c' }, { match: 'a b', say: 'a' }]);
    expect(say('a, b, a b')).toBe('b, c, a');
  });
});
