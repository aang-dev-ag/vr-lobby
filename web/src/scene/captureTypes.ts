/**
 * `player`: from the player's eyes. `overview`: from behind and above the seats, towards the play
 * area. `top`: straight down on it, -Z at the top of the picture. `puppet`: from the eyes of a puppet
 * in the room, by default the one that is the agent's own body.
 */
export type CaptureView = 'player' | 'overview' | 'top' | 'puppet';

// Repeated in bridge/crates/vr-lobby-bridge/assets/tools.json, for the agent to see.
export const CAPTURE_VIEWS: readonly CaptureView[] = ['player', 'overview', 'top', 'puppet'];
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
