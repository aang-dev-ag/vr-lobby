import { describe, expect, it } from 'vitest';
import { applyPresence, applyThrow, canThrow, describeGolf, newGame, type GolfState, type Present, type Seat } from './rules.ts';

const BOTH: Present = [true, true];

/** Has `seat` throw their three bolas onto the given rungs. */
function turn(state: GolfState, seat: Seat, rungs: [number, number, number], present: Present = BOTH): GolfState {
  rungs.forEach((rung, bola) => {
    const next = applyThrow(state, seat, bola, rung, present);
    expect(next).not.toBe(state);
    state = next;
  });
  return state;
}

/** Plays whole rounds; each entry is [starter's rungs, other's rungs]. */
function rounds(state: GolfState, plays: Array<[[number, number, number], [number, number, number]]>): GolfState {
  for (const [first, second] of plays) {
    const starter = state.turn;
    state = turn(state, starter, first);
    state = turn(state, starter === 0 ? 1 : 0, second);
  }
  return state;
}

describe('redneck golf rules', () => {
  it('scores 3, 2, 1 by rung and adds a round up when both have thrown', () => {
    let state = newGame(1, BOTH);
    expect(state.turn).toBe(1);
    state = turn(state, 1, [3, 0, 1]);
    expect(state.scores).toEqual([0, 0]);
    expect(state.roundPoints).toEqual([0, 4]);
    expect(state.turn).toBe(0);
    expect(state.rungs).toEqual([-1, -1, -1, 3, 0, 1]);
    state = turn(state, 0, [2, 2, 0]);
    expect(state.scores).toEqual([4, 4]);
    expect(state.round).toBe(1);
    expect(state.rungs).toEqual([-1, -1, -1, -1, -1, -1]);
    // The other player starts the next round.
    expect(state.turn).toBe(0);
  });

  it('ignores throws out of turn, repeated bolas and nonsense', () => {
    const state = newGame(2, BOTH);
    expect(state.turn).toBe(0);
    expect(applyThrow(state, 1, 0, 3, BOTH)).toBe(state);
    expect(applyThrow(state, 0, 3, 1, BOTH)).toBe(state);
    expect(applyThrow(state, 0, 0, 4, BOTH)).toBe(state);
    expect(applyThrow(state, 0, 0, 1.5, BOTH)).toBe(state);
    const next = applyThrow(state, 0, 1, 2, BOTH);
    expect(applyThrow(next, 0, 1, 3, BOTH)).toBe(next);
    expect(canThrow(next, 0, 0)).toBe(true);
    expect(canThrow(next, 0, 1)).toBe(false);
    expect(canThrow(next, 1, 0)).toBe(false);
  });

  it('needs exactly 21: a round that goes past it does not count', () => {
    // Seat 0 starts game 2. Two rounds of 9 each make 18.
    let state = rounds(newGame(2, BOTH), [
      [[3, 3, 3], [0, 0, 0]],
      [[0, 0, 0], [3, 3, 3]],
    ]);
    expect(state.scores).toEqual([18, 0]);
    // 18 + 4 is over: stays on 18.
    state = rounds(state, [[[3, 1, 0], [0, 0, 0]]]);
    expect(state.scores).toEqual([18, 0]);
    expect(state.winner).toBeNull();
    // Seat 1 starts this one; seat 0 throws exactly 3.
    state = rounds(state, [[[0, 0, 0], [1, 2, 0]]]);
    expect(state.scores).toEqual([21, 0]);
    expect(state.winner).toBe(0);
    expect(canThrow(state, 0, 0)).toBe(false);
    expect(canThrow(state, 1, 0)).toBe(false);
    expect(describeGolf(state, ['Ann', 'Bo'], 0)).toBe('You win!');
    expect(describeGolf(state, ['Ann', 'Bo'], 1)).toBe('Ann wins!');
  });

  it('plays on when both reach 21 together, until one leads', () => {
    let state: GolfState = { ...newGame(2, BOTH), scores: [18, 18] };
    state = rounds(state, [[[3, 0, 0], [1, 2, 0]]]);
    expect(state.scores).toEqual([21, 21]);
    expect(state.overtime).toBe(true);
    expect(state.winner).toBeNull();
    state = rounds(state, [[[2, 0, 0], [0, 2, 0]]]);
    expect(state.scores).toEqual([23, 23]);
    expect(state.winner).toBeNull();
    state = rounds(state, [[[3, 3, 0], [1, 0, 0]]]);
    expect(state.winner).toBe(state.scores[0] > state.scores[1] ? 0 : 1);
    expect(state.scores[0]).not.toBe(state.scores[1]);
  });

  it('lets one player play alone, and carries on when a friend comes or goes', () => {
    const alone: Present = [true, false];
    let state = newGame(1, alone);
    expect(state.turn).toBe(0);
    state = turn(state, 0, [1, 1, 1], alone);
    expect(state.scores).toEqual([3, 0]);
    expect(state.round).toBe(1);
    expect(state.turn).toBe(0);

    // The friend arrives mid-turn: they get their three after the host's.
    state = applyThrow(state, 0, 0, 2, alone);
    state = applyPresence(state, BOTH);
    state = applyThrow(state, 0, 1, 0, BOTH);
    state = applyThrow(state, 0, 2, 0, BOTH);
    expect(state.turn).toBe(1);
    state = applyThrow(state, 1, 0, 3, BOTH);

    // And leaves again with two bolas unthrown: the round ends without them.
    state = applyPresence(state, alone);
    expect(state.round).toBe(2);
    expect(state.scores).toEqual([5, 3]);
    expect(state.turn).toBe(0);
    expect(applyPresence(state, alone)).toBe(state);
  });
});
