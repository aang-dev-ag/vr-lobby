/**
 * The Assistant comes by itself when its owner speaks, or types, to an empty room, and what they said is the
 * first thing it is asked (docs/PERSONAS.md).
 *
 * Only the owner's own words on their own page call it: `own` is set by the adapter while the page's request box
 * or its talk control sends (ui/guest.ts `asOwnWords`), never for the friend, a window's or a script's text, a
 * wake, a timer or anything that came over a connection. None of those pass through here either: hosts.ts asks
 * `takes` only for what the page itself sent as a request.
 */
import type { PlayerMessage } from '../../../minimalBridge/mcp/sessions.ts';
import type { Summoned } from '../personas.ts';

/** So long the words wait for those that are on their way into the room, whose agents may take a while to start. */
export const SUMMON_WAIT_MS = 90_000;
const LOOK_EVERY_MS = 250;

export const CALLING = 'Nobody is in the room: calling your Assistant.';
const STILL_COMING = 'Not heard: who was in the room is still coming back. Say it again in a moment.';

export interface SummonerOptions {
  /** Nobody stands in the room: no instance of a persona, and no guest that connected by itself. */
  empty(): boolean;
  /** Asks the persona host for the Assistant; `waitedMs`: how long these words have waited (personas.ts `summon`). */
  summon(waitedMs: number): Promise<Summoned>;
  /** Somebody stands now: the words go the usual way, to the one in front. */
  deliver(request: PlayerMessage): void;
  /** They reached nobody: they are listed as not delivered, and the player is told why. */
  lost(request: PlayerMessage, why: string): void;
  /** A line for the player to read. */
  say(text: string): void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Whether a request is its owner's own words to nobody in particular, which alone may call the Assistant. */
export const callsAssistant = (request: PlayerMessage): boolean => request.own === true && request.player === 'mine' && request.to === undefined;

export function createSummoner(opts: SummonerOptions): { takes(request: PlayerMessage): boolean; dispose(): void } {
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  /** What was said while it is on its way, in the order it was said; null while nobody is being called. */
  let waiting: PlayerMessage[] | null = null;
  let disposed = false;

  /** Null once somebody stands; else why nobody does. */
  const call = async (): Promise<string | null> => {
    const since = now();
    let told = false;
    while (!disposed) {
      // One that was in the room came back meanwhile: the words are for it.
      if (!opts.empty()) return null;
      const got = await opts.summon(now() - since);
      if ('why' in got) return got.why;
      if ('up' in got) {
        if (!told) opts.say(CALLING);
        told = true;
        return got.up;
      }
      if (now() - since > SUMMON_WAIT_MS) return STILL_COMING;
      await sleep(LOOK_EVERY_MS);
    }
    return null;
  };

  const run = async (): Promise<void> => {
    let why: string | null;
    try {
      why = await call();
    } catch (err) {
      why = `Your Assistant could not be called: ${err instanceof Error ? err.message : String(err)}.`.slice(0, 300);
    }
    const said = waiting ?? [];
    waiting = null;
    if (disposed) return;
    for (const request of said) {
      if (why === null) opts.deliver(request);
      else opts.lost(request, why);
    }
  };

  return {
    takes(request) {
      if (disposed || !callsAssistant(request)) return false;
      // While it is on its way, what its owner says next waits behind the first words, so it hears them in order.
      if (waiting) {
        waiting.push(request);
        return true;
      }
      if (!opts.empty()) return false;
      waiting = [request];
      void run();
      return true;
    },
    dispose() {
      disposed = true;
      waiting = null;
    },
  };
}
