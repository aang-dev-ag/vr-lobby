import { describe, expect, it } from 'vitest';
import { Sentences } from './sentences.ts';
import { MAX_SPOKEN_CHARS, spokenText } from './spokenText.ts';

describe('spoken text', () => {
  it.each([
    ['**Done**, the _ball_ is `red`.', 'Done, the ball is red.'],
    ['See [the guide](https://example.org/a_b).', 'See the guide.'],
    ['It is at https://example.org/x now', 'It is at now'],
    ['Open file:///tmp/a.rs now', 'Open now'],
    ['Visit www.example.org/docs now', 'Visit now'],
    ['詳しくはhttps://example.org/を見て', '詳しくは'],
    ['# Plan\n\n> one | two', 'Plan one two'],
    ['Run:\n```sh\nrm -r x\n```\nthen look', 'Run: then look'],
    ['half ``` open', 'half open'],
    ['Great 🎉👍🏽 work ✅', 'Great work'],
    ['Version 2 © 2026', 'Version 2 © 2026'],
    ['  \n ``` x ``` ', ''],
  ])('%j is said as %j', (written, said) => {
    expect(spokenText(written)).toBe(said);
  });

  it('is bounded and cuts no character in two', () => {
    expect(spokenText('é '.repeat(1000)).length).toBeLessThanOrEqual(MAX_SPOKEN_CHARS);
    expect(spokenText(`${'a'.repeat(MAX_SPOKEN_CHARS - 1)}𠀋`)).toBe('a'.repeat(MAX_SPOKEN_CHARS - 1));
  });
});

function pieces(all: string[]): string[] {
  const answer = new Sentences();
  const given = all.map((piece) => answer.push(piece));
  given.push(answer.flush());
  return given.filter((part) => part !== null);
}

describe('sentences of an answer being written', () => {
  it('gives a sentence once the next one starts', () => {
    expect(pieces(['Sure', '.', ' Let me', ' look. ', 'It is 3', '.14 long.'])).toEqual(['Sure.', 'Let me look.', 'It is 3.14 long.']);
    expect(pieces(['Use e.g. this one.'])).toEqual(['Use e.g. this one.']);
    expect(pieces(['Steps:\n1. Go', ' now.'])).toEqual(['Steps:', '1. Go now.']);
  });

  it('says no code, however it arrives', () => {
    expect(pieces(['Run this:\n``', '`sh\nrm -r x. Done\n', '```\nThen look.'])).toEqual(['Run this:', 'Then look.']);
  });

  it('says no more of an answer than of one said at once', () => {
    const long = `${'word. '.repeat(20)}\n`;
    expect(pieces(new Array<string>(20).fill(long)).join('').length).toBeLessThanOrEqual(MAX_SPOKEN_CHARS);
  });

  it('splits a whole answer into its first sentence and the rest', () => {
    expect(Sentences.split('One. Two. Three.').parts).toEqual(['One.', 'Two. Three.']);
    expect(Sentences.split('Just one').parts).toEqual(['Just one']);
    expect(Sentences.split('```\ncode\n```').parts).toEqual([]);
  });
});
