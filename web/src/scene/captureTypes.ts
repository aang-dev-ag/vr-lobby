/**
 * `player`: from the player's eyes. `overview`: from behind and above the seats, towards the play
 * area. `top`: straight down on it, -Z at the top of the picture. `self`: from the eyes of the agent's own
 * body in the room, where it has one.
 */
export type CaptureView = 'player' | 'overview' | 'top' | 'self';

// Repeated in tools/lobby-bridge/src/tools.js, for the agent to see.
export const CAPTURE_VIEWS: readonly CaptureView[] = ['player', 'overview', 'top', 'self'];
export const CAPTURE_MIN_WIDTH = 256;
export const CAPTURE_MAX_WIDTH = 1024;
export const CAPTURE_DEFAULT_WIDTH = 768;

/** No picture was taken, on purpose: nothing is wrong with the page, and a later try may work. */
export class CaptureRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CaptureRefused';
  }
}
