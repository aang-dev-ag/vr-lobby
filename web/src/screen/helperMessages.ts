/**
 * What this page and the Windows helper (tools/desktop-agent/desktop-agent.ps1) say to each other, as JSON over a
 * WebSocket on this PC. The two update separately: the helper says its version first, and the page sends an older one
 * only what it knows ([`HELPER_SINCE`]). What a page does not know of a newer one it ignores.
 */
import * as z from 'zod/mini';
import type { KeyEvent } from '../protocol/keys.ts';

/** The helper version published with this page: `$ProtocolVersion` in desktop-agent.ps1. */
export const HELPER_VERSION = 10;

/** The first helper version with each of these. */
export const HELPER_SINCE = {
  /** The games on this PC: VR games only, without those hidden in Steam. Version 2 listed every game and is not used. */
  shelf: 3,
  /** Programs other than Steam games. */
  programs: 5,
  /** Typing dictated or pasted text. */
  text: 8,
  /** Single keys. */
  keys: 10,
} as const;
export type HelperAbility = keyof typeof HELPER_SINCE;

/** A list of games or programs, which `sanitizeGames` reads. */
const games = z.optional(z.unknown());
const words = z._default(z.string(), '');
const done = z._default(z.boolean(), false);

const fromHelper = z.discriminatedUnion('t', [
  /** Its first message. `canUpdate`: it can replace itself. */
  z.object({ t: z.literal('hello'), version: z._default(z.number(), 1), canUpdate: done }),
  /**
   * The installed games. `steam` is false where Steam is not on this PC. `problem` is "hidden" when it could not check
   * which games are hidden in Steam: then none are listed. `hidden`: how many it left out for that. `programs`: what the
   * player added by hand.
   */
  z.object({ t: z.literal('library'), steam: z._default(z.boolean(), true), games, programs: games, problem: words, hidden: z._default(z.number(), 0) }),
  /** The programs after a change. `added` is the one just picked, or 0; `message` says why none was ('' when the player cancelled). */
  z.object({ t: z.literal('programs'), programs: games, added: z._default(z.number(), 0), message: words }),
  /** A game's cover as a JPEG, '' where Steam has none cached. */
  z.object({ t: z.literal('art'), id: z.number(), data: z.catch(z.string().check(z.regex(/^[A-Za-z0-9+/]+={0,2}$/)), '') }),
  z.object({ t: z.literal('launched'), id: z.number(), ok: done }),
  /** The running games that have used the microphone, and so have a voice chat of their own. Sent at first and on every change. */
  z.object({ t: z.literal('voice'), games }),
  /** The answer to `update`. When `ok`, it is restarting as the new version. */
  z.object({ t: z.literal('updated'), ok: done, message: words }),
]);

export type FromHelper = z.infer<typeof fromHelper>;
export type FromHelperOf<T extends FromHelper['t']> = Extract<FromHelper, { t: T }>;

/** Everything a helper can say, by its `t`. */
export const FROM_HELPER: readonly string[] = fromHelper.def.options.map((message) => message.shape.t.def.values[0]!);

/** A message of the helper, or null for one this page does not know. */
export function readHelperMessage(data: unknown): FromHelper | null {
  if (typeof data !== 'string') return null;
  try {
    return fromHelper.safeParse(JSON.parse(data)).data ?? null;
  } catch {
    return null;
  }
}

export type CaptureSurface = 'window' | 'monitor' | 'browser' | 'unknown';
/** A place on the shared picture: 0 to 1 from the left and from the top. */
type Place = { u: number; v: number };

/** What the page asks of it. */
export type ToHelper =
  /** What is shared, and so what `u` and `v` are places on. `id` is the window's handle. */
  | { t: 'target'; surface: CaptureSurface; id: number | null; width: number; height: number }
  | { t: 'target'; surface: 'none' }
  | ({ t: 'move' } & Place)
  | ({ t: 'button'; button: 'left' | 'right' | 'middle'; down: boolean } & Place)
  /** `dy`: notches of the wheel. */
  | ({ t: 'scroll'; dy: number } & Place)
  | { t: 'text'; text: string }
  /** Backspace, that many times. */
  | { t: 'erase'; count: number }
  /** Empties the field that has the keyboard. */
  | { t: 'clear' }
  | ({ t: 'key' } & KeyEvent)
  | { t: 'library' }
  | { t: 'art' | 'launch' | 'program_remove'; id: number }
  /** Opens a file dialog on this PC. The page only ever learns the id and the name of what is picked there. */
  | { t: 'program_add' }
  | { t: 'update' }
  /** Nothing is shared and the shelf is off: one that was started on demand stops now. */
  | { t: 'quit' };
