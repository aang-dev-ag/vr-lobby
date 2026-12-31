/**
 * What the lobby is playing that the friend's lobby plays too, and that is over soon: our voice there, an
 * agent's voice, a single sound of the world, a chime, the announcer. A friend whose PC is heard in the room
 * sends all of that back in the capture, and the page turns that down while this names something
 * (audio/pcSound.ts). What goes on and on (a loop of the world, a window's video, another computer's screen) is
 * not here: it would keep the friend's PC from being heard at all, and heard twice it is only a little louder.
 */
const until = new Map<string, number>();
const asked = new Map<() => boolean, string>();

/** `what` sounds from now for `ms`. It is named as the menu says it: "your voice", "a chime". */
export function roomPlays(what: string, ms: number, nowMs = performance.now()): void {
  until.set(what, Math.max(until.get(what) ?? 0, nowMs + ms));
}

/** `what` sounds for as long as `test` says so. Returns what takes it away again. */
export function roomPlaysWhile(what: string, test: () => boolean): () => void {
  asked.set(test, what);
  return () => void asked.delete(test);
}

/** What sounds now, by its name; null when nothing does. */
export function roomPlaying(nowMs = performance.now()): string | null {
  for (const [what, end] of until) {
    if (nowMs < end) return what;
    until.delete(what);
  }
  for (const [test, what] of asked) if (test()) return what;
  return null;
}
