/**
 * A screen that the player's bridge forwards: what there is to watch, what the player chose, and the
 * pictures that arrive. The client is minimalBridge/videoAdapter.ts.
 */
import type { VideoSource } from './linkFrames.ts';

export interface VideoPicture {
  stream: MediaStream;
  track: MediaStreamTrack;
  source: VideoSource;
  /** What the computer plays, where the bridge forwards it. */
  audio?: MediaStreamTrack;
  /** `audio` is another computer's, to be played here too. Otherwise it is this PC's, which plays it itself. */
  audioHere?: boolean;
  /** `audio` is this PC's, which was asked not to play it: it is heard from the screen (audio/lobbyOutput.ts). */
  audioRoom?: boolean;
}

export interface BridgeVideoState {
  /** What the bridge can show; empty when it forwards nothing. */
  sources: readonly VideoSource[];
  /** The sources the player chose, while they start or play, in the order they were chosen. */
  wanted: readonly string[];
  /** The pictures of those that have one. */
  pictures: readonly VideoPicture[];
  /** Why the last one ended, when it was not the player's doing. */
  problem?: string;
  /** The bridge presses single keys (`video.keyboard` with `key`). */
  keys?: boolean;
}

export interface BridgeVideo {
  readonly state: BridgeVideoState;
  /** Shows one more source. False without a bridge or for an id it did not name. */
  start(sourceId: string): boolean;
  /** Ends one, or all of them. */
  stop(sourceId?: string): void;
  /** The bridge is gone, and everything it forwarded with it. */
  reset(): void;
}
