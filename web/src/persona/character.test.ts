import { describe, expect, it } from 'vitest';
import { CHARACTER_OPENING, CHARACTER_PRESETS, readInstructions, writeInstructions } from './character.ts';

describe('the character of a persona', () => {
  it('comes back out of the instructions it was written into', () => {
    const parts = { presets: ['funny', 'calm'], own: 'You love puns.\nAnd ducks.', task: 'Keep the score.\n\nAnnounce it.' };
    expect(readInstructions(writeInstructions(parts))).toEqual(parts);
  });

  it('names the ready-made traits in one order, however they were picked', () => {
    const written = writeInstructions({ presets: ['calm', 'snarky'], own: '', task: '' });
    expect(written).toBe(`${CHARACTER_OPENING}${CHARACTER_PRESETS[0].text} ${CHARACTER_PRESETS[3].text}`);
    expect(readInstructions(written).presets).toEqual(['snarky', 'calm']);
  });

  it('leaves instructions without one as they are', () => {
    for (const task of ['', 'Keep the score.', 'You are snarky: dry and teasing, never cruel.\n\nAlways.']) {
      expect(readInstructions(task)).toEqual({ presets: [], own: '', task });
      expect(writeInstructions(readInstructions(task))).toBe(task);
    }
  });

  it('ends no paragraph inside the character', () => {
    expect(readInstructions(writeInstructions({ presets: [], own: 'Dry.\n\nShort.', task: 'Count.' })).task).toBe('Count.');
  });
});
