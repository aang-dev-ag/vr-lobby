/** `handoff_reason` of the `voice_state` message sent while a game's own voice chat is in use. */
export const GAME_VOICE_REASON = 'in-game voice chat';

/** How long the last known state is kept when the helper goes away, e.g. while it restarts. */
export const GAME_VOICE_GRACE_MS = 20_000;

/**
 * Decides when the lobby's voice chat steps aside for a game's own. The helper reports the
 * running games that have used the microphone (0 for one whose name it withholds, such as a game
 * hidden in Steam) and keeps each on its list until that game is closed.
 */
export class GameVoice {
  private running: number[] = [];
  /** Games the player chose to keep talking in the lobby over, until they are closed. */
  private kept: number[] = [];

  /** The game the lobby is paused for, or null while the lobby's voice chat is on. */
  get pausedFor(): number | null {
    return this.running.find((id) => !this.kept.includes(id)) ?? null;
  }

  get paused(): boolean {
    return this.pausedFor !== null;
  }

  /** A game with voice chat is running, whether or not the lobby is paused for it. */
  get active(): boolean {
    return this.running.length > 0;
  }

  /** Takes the helper's (unvalidated) list. */
  setRunning(games: unknown): void {
    this.running = Array.isArray(games)
      ? games.filter((id): id is number => Number.isSafeInteger(id) && id >= 0)
      : [];
    this.kept = this.kept.filter((id) => this.running.includes(id));
  }

  /** Turns the lobby's voice chat back on although the game is still running. */
  keepLobbyVoice(): void {
    this.kept = [...this.running];
  }

  /** For carrying on after a live update. */
  get state(): { running: number[]; kept: number[] } {
    return { running: [...this.running], kept: [...this.kept] };
  }

  restore(state: { running: number[]; kept: number[] } | undefined): void {
    if (!state) return;
    this.kept = [...state.kept];
    this.setRunning(state.running);
  }
}
