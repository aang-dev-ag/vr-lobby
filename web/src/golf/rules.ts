/**
 * Rules of Redneck Golf (ladder toss), as plain data so both players work out the same score
 * from the same throws.
 *
 * Each round a player throws three bolas at the ladder. A bola left hanging scores 3 on the top
 * rung, 2 on the middle and 1 on the bottom. The first to finish a round on exactly 21 wins; a
 * round that would take a player past 21 does not count for them. If both reach 21 in the same
 * round they play on, and the first round one of them outscores the other decides it.
 *
 * Seats are the two players (0 = host, 1 = guest). A seat nobody is in is skipped, so one
 * player can play alone.
 */

export const BOLAS_PER_PLAYER = 3;
export const WINNING_SCORE = 21;
/** Points for a bola by where it ended: missed, bottom rung, middle rung, top rung. */
export const RUNG_POINTS: readonly number[] = [0, 1, 2, 3];

export type Seat = 0 | 1;
export type Pair = [number, number];

export interface GolfState {
  /** Counts games; throws from another game are ignored. */
  game: number;
  /** Rounds finished in this game. */
  round: number;
  /** Whose throw it is. */
  turn: Seat;
  scores: Pair;
  /** Points thrown so far this round, not yet added to `scores`. */
  roundPoints: Pair;
  /** Bolas thrown so far this round. */
  thrown: Pair;
  /** Both reached 21 together: no limit any more, the next round with a leader decides. */
  overtime: boolean;
  winner: Seat | null;
  /**
   * Where each bola is, seat 0's three then seat 1's: -1 = not thrown this round, 0 = missed,
   * 1..3 = hanging from that rung.
   */
  rungs: number[];
}

/** Which seats have a player in them. */
export type Present = readonly [boolean, boolean];

function other(seat: Seat): Seat {
  return seat === 0 ? 1 : 0;
}

/** Who throws first in a round: the players take turns at it, and an empty seat never does. */
function starter(game: number, round: number, present: Present): Seat {
  const preferred = ((game + round) % 2) as Seat;
  return present[preferred] || !present[other(preferred)] ? preferred : other(preferred);
}

export function newGame(game: number, present: Present): GolfState {
  return {
    game,
    round: 0,
    turn: starter(game, 0, present),
    scores: [0, 0],
    roundPoints: [0, 0],
    thrown: [0, 0],
    overtime: false,
    winner: null,
    rungs: [-1, -1, -1, -1, -1, -1],
  };
}

export function rungIndex(seat: Seat, bola: number): number {
  return seat * BOLAS_PER_PLAYER + bola;
}

/** Whether `seat` may pick up bola number `bola` now. */
export function canThrow(state: Readonly<GolfState>, seat: Seat, bola: number): boolean {
  return state.winner === null && state.turn === seat && state.rungs[rungIndex(seat, bola)] === -1;
}

function endRound(state: GolfState, present: Present): void {
  for (const seat of [0, 1] as const) {
    const total = state.scores[seat] + state.roundPoints[seat];
    if (state.overtime || total <= WINNING_SCORE) state.scores[seat] = total;
  }
  const [a, b] = state.scores;
  if (state.overtime) {
    if (a !== b) state.winner = a > b ? 0 : 1;
  } else if (a === WINNING_SCORE && b === WINNING_SCORE) {
    state.overtime = true;
  } else if (a === WINNING_SCORE || b === WINNING_SCORE) {
    state.winner = a === WINNING_SCORE ? 0 : 1;
  }
  state.round += 1;
  state.roundPoints = [0, 0];
  state.thrown = [0, 0];
  state.rungs = [-1, -1, -1, -1, -1, -1];
  state.turn = starter(state.game, state.round, present);
}

/** Passes the turn on, or ends the round, once the player whose turn it is has nothing left to throw. */
function advance(state: GolfState, present: Present): void {
  if (state.winner !== null) return;
  const seat = state.turn;
  if (present[seat] && state.thrown[seat] < BOLAS_PER_PLAYER) return;
  const next = other(seat);
  // The other player throws if they are here and still have bolas this round.
  if (present[next] && state.thrown[next] < BOLAS_PER_PLAYER) state.turn = next;
  else endRound(state, present);
}

/**
 * A thrown bola came to rest on `rung` (0 = missed). Returns the new state, or the same object
 * when the throw does not fit the game (wrong turn, bola already thrown, game over).
 */
export function applyThrow(
  state: Readonly<GolfState>,
  seat: Seat,
  bola: number,
  rung: number,
  present: Present,
): GolfState {
  if (!Number.isInteger(bola) || bola < 0 || bola >= BOLAS_PER_PLAYER) return state;
  if (!Number.isInteger(rung) || rung < 0 || rung >= RUNG_POINTS.length) return state;
  if (!canThrow(state, seat, bola)) return state;
  const next: GolfState = {
    ...state,
    scores: [...state.scores],
    roundPoints: [...state.roundPoints],
    thrown: [...state.thrown],
    rungs: [...state.rungs],
  };
  next.rungs[rungIndex(seat, bola)] = rung;
  next.roundPoints[seat] += RUNG_POINTS[rung];
  next.thrown[seat] += 1;
  advance(next, present);
  return next;
}

/**
 * A player came or went. The game carries on: if it was the turn of someone who is no longer
 * here, it passes on (or the round ends).
 */
export function applyPresence(state: Readonly<GolfState>, present: Present): GolfState {
  if (state.winner !== null || present[state.turn]) return state;
  if (!present[0] && !present[1]) return state;
  const next: GolfState = {
    ...state,
    scores: [...state.scores],
    roundPoints: [...state.roundPoints],
    thrown: [...state.thrown],
    rungs: [...state.rungs],
  };
  advance(next, present);
  return next;
}

/** One line for the scoreboard and the page. */
export function describeGolf(
  state: Readonly<GolfState>,
  names: readonly [string, string],
  localSeat: Seat,
): string {
  if (state.winner !== null) {
    return state.winner === localSeat ? 'You win!' : `${names[state.winner]} wins!`;
  }
  const left = BOLAS_PER_PLAYER - state.thrown[state.turn];
  const who = state.turn === localSeat ? 'Your throw' : `${names[state.turn]}'s throw`;
  const tail = state.overtime ? ' · tied on 21, next lead wins' : '';
  return `${who} · ${left} left${tail}`;
}
