import { describe, expect, it } from 'vitest';
import { chunkSpoken, DEFAULT_CHUNK_CHARS, Sentences } from './sentences.ts';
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

  it('keeps the first sentence standalone and packs long multi-sentence replies into chunk-sized pieces', () => {
    const reply =
      'Status report complete. All primary solar arrays are aligned and generating steady power across every sector. ' +
      'Coolant loops remain balanced within nominal tolerances after the minor repair earlier today. ' +
      'Backup communications are tested, verified, and standing by for your next instruction.';
    const { parts } = Sentences.split(reply);
    expect(parts[0]).toBe('Status report complete.');
    expect(parts.length).toBe(4);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(DEFAULT_CHUNK_CHARS);
    expect(parts.join(' ')).toBe(reply);
  });

  it('splits oversized single sentences on clauses and then word boundaries', () => {
    const clauses =
      'First clause with several words here, second clause with more details inside, third clause continuing onward, ' +
      'fourth clause stretching past the normal limit, fifth clause wrapping up nicely.';
    const parts = chunkSpoken(clauses, 80, true);
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(80);
    expect(parts.join(' ')).toBe(clauses);

    const words = new Array<string>(20).fill('telemetry').join(' ');
    const wordParts = chunkSpoken(words, 45, false);
    expect(wordParts.length).toBeGreaterThan(3);
    for (const part of wordParts) expect(part.length).toBeLessThanOrEqual(45);
    expect(wordParts.join(' ')).toBe(words);
  });

  it('streams chunks with pushChunks and flushChunks, isolating only the first emitted sentence', () => {
    const answer = new Sentences();
    expect(answer.pushChunks('First. Second. Third')).toEqual(['First.', 'Second.']);
    const restOfThird = ' sentence is moderately long and informative.';
    const fourth = 'Fourth sentence adds even more context about every subsystem.';
    const next = answer.pushChunks(`${restOfThird} ${fourth} Tail`);
    expect(next).toEqual([`Third${restOfThird} ${fourth}`]);
    expect(answer.flushChunks()).toEqual(['Tail']);
  });
});
