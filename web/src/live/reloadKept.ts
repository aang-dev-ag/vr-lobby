/**
 * What a live update hands to the next build and a reload of the page would lose, kept so that a reload gives
 * it back too. The rule sets have their own (world/rules/keptRules.ts).
 *
 * Kept in this browser: the microphone switched off. Kept for this tab only, so until the browser is closed:
 * what was showing through the lobby bridge, the screens of the player's computer and the agent's panel. Putting
 * a screen into the room is something its owner does, and a page opened another day does not do it for them.
 */

/** Where the agent's panel stood (agentUi/agentPanel.ts `PanelPlace`). */
export interface KeptPlace {
  head: [number, number, number];
  forward: [number, number, number];
  /** Where the player moved it to since it opened: it stands there again, not where it opened. */
  at?: { pos: [number, number, number]; yaw: number };
}

export interface Shown {
  /** The hosted agent's panel, where it was open. */
  panel: KeptPlace | null;
  /** And where it was open in other rooms, by room. */
  elsewhere?: Array<[room: string, place: KeptPlace]>;
  /** The screens of the bridge that were in the room, by the ids the bridge gives them. */
  videos: string[];
}

export const MIC_MUTED_KEY = 'vr-lobby.micMuted';
/** In `sessionStorage`. */
export const SHOWN_KEY = 'vr-lobby.shown';
const MAX_VIDEOS = 16;

type Keys = Pick<Storage, 'getItem' | 'setItem'>;

export interface ReloadKept {
  micMuted(): boolean;
  setMicMuted(muted: boolean): void;
  shown(): Shown;
  keepShown(shown: Shown): void;
}

const three = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

function readPlace(v: unknown): KeptPlace | null {
  const { head, forward, at } = (typeof v === 'object' && v !== null ? v : {}) as Partial<KeptPlace>;
  if (!three(head) || !three(forward)) return null;
  const { pos, yaw } = (typeof at === 'object' && at !== null ? at : {}) as Partial<NonNullable<KeptPlace['at']>>;
  return { head, forward, ...(three(pos) && typeof yaw === 'number' && Number.isFinite(yaw) ? { at: { pos, yaw } } : {}) };
}

/** `keys`: the settings of this browser. `session`: this tab's, asked for when used, as a browser may refuse it. */
export function createReloadKept(keys: Keys, session: () => Keys): ReloadKept {
  /** Storage that is full, switched off or refused costs the next reload, and nothing now. */
  const tried = <T>(act: () => T, otherwise: T): T => {
    try {
      return act();
    } catch {
      return otherwise;
    }
  };
  return {
    micMuted: () => tried(() => keys.getItem(MIC_MUTED_KEY) === 'on', false),
    setMicMuted: (muted) => tried(() => keys.setItem(MIC_MUTED_KEY, muted ? 'on' : 'off'), undefined),
    shown: () =>
      tried((): Shown => {
        const { panel, elsewhere, videos } = (JSON.parse(session().getItem(SHOWN_KEY) ?? '{}') ?? {}) as { panel?: unknown; elsewhere?: unknown; videos?: unknown };
        const places = (Array.isArray(elsewhere) ? elsewhere : []).flatMap((row): Array<[string, KeptPlace]> => {
          const place = Array.isArray(row) && typeof row[0] === 'string' ? readPlace(row[1]) : null;
          return place ? [[row[0], place]] : [];
        });
        const ids = Array.isArray(videos) ? videos.filter((id): id is string => typeof id === 'string' && id.length <= 200) : [];
        return { panel: readPlace(panel), ...(places.length > 0 ? { elsewhere: places } : {}), videos: [...new Set(ids)].slice(0, MAX_VIDEOS) };
      }, { panel: null, videos: [] }),
    keepShown: ({ panel, elsewhere, videos }) => tried(() => session().setItem(SHOWN_KEY, JSON.stringify({ panel, elsewhere, videos: [...new Set(videos)].slice(0, MAX_VIDEOS) })), undefined),
  };
}
