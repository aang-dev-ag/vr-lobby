/**
 * Whether the lobby is playing something that the friend's lobby plays too: our voice there, an agent's voice,
 * a sound of the world, a chime, the announcer, a window's video. A friend whose PC is heard in the room sends
 * all of that back in the capture, and the page leaves it out while this says so (audio/pcSound.ts).
 */
/** The microphone counts as heard above this level (as the face driver scales it), below what moves the mouth. */
export const MIC_HEARD_RMS = 0.03;
/** And for this long after it was last seen so: it is looked at once a frame. */
export const MIC_HEARD_MS = 250;

const until = new Map<string, number>();
const asked = new Set<() => boolean>();

/** `what` sounds from now for `ms`. */
export function roomPlays(what: string, ms: number, nowMs = performance.now()): void {
  until.set(what, Math.max(until.get(what) ?? 0, nowMs + ms));
}

/** It sounds for as long as `test` says so. Returns what takes it away again. */
export function roomPlaysWhile(test: () => boolean): () => void {
  asked.add(test);
  return () => void asked.delete(test);
}

export function roomPlaying(nowMs = performance.now()): boolean {
  for (const [what, end] of until) {
    if (nowMs < end) return true;
    until.delete(what);
  }
  for (const test of asked) if (test()) return true;
  return false;
}
