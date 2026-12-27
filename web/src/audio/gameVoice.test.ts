import { describe, expect, it } from 'vitest';
import { GameVoice } from './gameVoice';

describe('GameVoice', () => {
  it('pauses while a game with voice chat runs and resumes when it is closed', () => {
    const voice = new GameVoice();
    expect(voice.paused).toBe(false);
    voice.setRunning([438100]);
    expect(voice.pausedFor).toBe(438100);
    voice.setRunning([]);
    expect(voice.paused).toBe(false);
  });

  it('pauses for a game whose name is withheld (id 0)', () => {
    const voice = new GameVoice();
    voice.setRunning([0]);
    expect(voice.paused).toBe(true);
  });

  it('stays paused until the last such game is closed', () => {
    const voice = new GameVoice();
    voice.setRunning([1, 2]);
    voice.setRunning([2]);
    expect(voice.pausedFor).toBe(2);
  });

  it('lets the player keep lobby voice for this run of the game only', () => {
    const voice = new GameVoice();
    voice.setRunning([1]);
    voice.keepLobbyVoice();
    voice.setRunning([1]);
    expect(voice.paused).toBe(false);
    expect(voice.active).toBe(true);
    // A different game still pauses it.
    voice.setRunning([1, 2]);
    expect(voice.pausedFor).toBe(2);
    // So does the same game when started again.
    voice.setRunning([]);
    voice.setRunning([1]);
    expect(voice.pausedFor).toBe(1);
  });

  it('carries its state across a live update', () => {
    const before = new GameVoice();
    before.setRunning([1]);
    before.keepLobbyVoice();
    before.setRunning([1, 2]);
    const after = new GameVoice();
    after.restore(before.state);
    expect(after.pausedFor).toBe(2);
    after.restore(undefined);
    expect(after.pausedFor).toBe(2);
  });

  it('ignores anything that is not a list of ids', () => {
    const voice = new GameVoice();
    for (const bad of [undefined, null, 'x', {}, ['1', -1, 1.5, null]]) {
      voice.setRunning(bad);
      expect(voice.active).toBe(false);
    }
  });
});
