/**
 * The windows a script opens with `world.window`: whose they are, how often they may change, and that they
 * go when their set does. The windows themselves are the room's (world/roomUi.ts), where both players see and
 * use them.
 *
 * A shared script runs on both pages and asks for its windows on both. There is one of each in the room: that
 * of the page the script is at home on. The friend sees and presses that one, and an `EventButton` reaches both
 * copies, so the same calls in the friend's copy open nothing and simply succeed.
 */
import { WorldError } from '../types.ts';
import type { WindowOp } from './types.ts';

/** Each draws a whole window anew, so a set gets far fewer of these than of its other calls. */
export const WINDOW_CALLS_PER_SEC = 10;

export interface WindowSet {
  name: string;
  state: string;
  /** False for the copy of a friend's script, whose windows are open on the friend's page. */
  home: boolean;
  by?: { by?: string } | undefined;
}

export interface SetWindows<S extends WindowSet> {
  /** Carries out a script's call. Throws or rejects with a `WorldError`. */
  act(set: S, op: WindowOp, args: Record<string, unknown>): Promise<unknown>;
  /** The set has ended: what it opened closes. */
  end(set: S): void;
}

export function createSetWindows<S extends WindowSet>(
  carryOut: ((op: WindowOp, args: Record<string, unknown>) => Promise<unknown>) | undefined,
  now: () => number,
): SetWindows<S> {
  const owners = new Map<string, S>();
  const calls = new Map<S, number[]>();
  // One the player has closed is not there any more, which is as well.
  const close = (id: string): void => void carryOut?.('window_close', { id }).catch(() => {});

  return {
    async act(set, op, args) {
      if (!set.home) return op === 'window_close' ? { closed: [String(args.id)] } : { id: String(args.id), problems: [] };
      if (!carryOut) throw new WorldError('unavailable', 'this page has no windows');
      const recent = (calls.get(set) ?? []).filter((at) => now() - at < 1000);
      if (recent.length >= WINDOW_CALLS_PER_SEC) throw new WorldError('limit', `more than ${WINDOW_CALLS_PER_SEC} window calls in a second; change a window when something changed, not on every tick`);
      calls.set(set, [...recent, now()]);
      const id = String(args.id);
      const owner = owners.get(id);
      if (owner && owner !== set) throw new WorldError('invalid', `the window "${id}" belongs to the rule set "${owner.name}"`);
      if (op !== 'window_show') {
        if (!owner) throw new WorldError('not_found', `this set has opened no window "${id}"`);
        if (op === 'window_close') owners.delete(id);
        return carryOut(op, { id, ...(op === 'window_patch' ? { code: args.code } : {}) });
      }
      owners.set(id, set);
      try {
        const { code, on, place, billboard } = args;
        const by = set.by?.by;
        const shown = await carryOut(op, { id, code, ...(on === undefined ? {} : { on }), ...(place === undefined ? {} : { place }), ...(billboard === undefined ? {} : { billboard }), ...(by === undefined ? {} : { by }) });
        // The first window has to be fetched, and the set may have ended meanwhile.
        if (set.state !== 'running' && !owners.has(id)) close(id);
        return shown;
      } catch (err) {
        if (!owner) owners.delete(id);
        throw err;
      }
    },
    end(set) {
      calls.delete(set);
      for (const [id, owner] of [...owners]) {
        if (owner !== set) continue;
        owners.delete(id);
        close(id);
      }
    },
  };
}
