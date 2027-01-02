import * as THREE from 'three';
import type { BuildStore } from './prototypes/build.ts';
import { OPS, type Op, type RoomPresence, type RoomUi, type RoomUiImpl, type RoomUiOps, type RoomUiStage } from './roomUiTypes.ts';
import { WorldError } from './types.ts';
import type { PlayerSide } from '../ui/guest.ts';
import { keepsAny, type KeptStore } from '../live/keptStore.ts';

/**
 * What players and their agents put into the room with `ui/`: windows, ready-made objects and the
 * short notices of the page (docs/UI-COMPONENTS.md). This is its door, small enough to be in the page from
 * the start; the rest is fetched when a player enters VR, turns their agent on or tries an example, and
 * if that fails the room goes on without it.
 */

export type { RoomUi, RoomUiOps, RoomUiStage };

/** After a failed fetch, VR asks again no sooner than this. */
const RETRY_MS = 30_000;

/**
 * @param store The world of the room as it is now: a rejoin makes another.
 * @param sendRequest Sends the agent what a button of its window said; false when it could not be sent.
 */
export function createRoomUi(
  stage: RoomUiStage,
  store: () => BuildStore,
  sendRequest: (text: string, to: string | undefined) => boolean,
  onLink?: (href: string, label: string) => void,
  emit?: (name: string, data: unknown, player: PlayerSide) => void,
  presence?: RoomPresence,
  /** The windows that were open when the page was last left (live/keptWindows.ts): with any, the rest is fetched at once. */
  kept?: KeptStore,
  /** Per-listener audio-zone gain multiplier for direct `<video>` URLs in windows. */
  videoGain?: () => number,
): RoomUi {
  const hidden = new THREE.Group();
  hidden.name = 'ui-private';
  stage.scene.add(hidden);
  let impl: RoomUiImpl | null = null;
  let loading: Promise<RoomUiImpl> | null = null;
  let failedAt = -Infinity;
  let disposed = false;

  const load = (): Promise<RoomUiImpl> => {
    loading ??= import('./roomUiImpl.ts').then(
      (module) => {
        impl = module.createRoomUiImpl(stage, hidden, store, sendRequest, undefined, onLink, emit, presence, kept, videoGain);
        if (disposed) impl.dispose();
        return impl;
      },
      (err: unknown) => {
        loading = null; // The next call tries again.
        failedAt = performance.now();
        throw new WorldError('unavailable', `the page could not load what it needs for this: ${err instanceof Error ? err.message : String(err)}`);
      },
    );
    return loading;
  };

  const then = (run: (ui: RoomUiImpl) => void): void => {
    if (impl) return run(impl);
    load().then(run, (err: unknown) => console.warn('[vr-lobby] the room UI is not available:', err));
  };

  // Windows stood in the room: they are put back without waiting for a headset or an agent.
  if (kept && keepsAny(kept)) then(() => {});

  /** At once where it is loaded: what an op changes before its first wait counts as the agent's. */
  const op =
    (name: (typeof OPS)[number]): Op =>
    (args) =>
      impl ? impl.ops[name](args) : load().then((ui) => ui.ops[name](args));

  return {
    hidden,
    ops: Object.fromEntries(OPS.map((name) => [name, op(name)])) as RoomUiOps,
    panel: {
      intersect: (origin, direction, holding) => impl?.panel.intersect(origin, direction, holding) ?? null,
      aim: (origin, direction) => impl?.panel.aim(origin, direction) ?? null,
      clearAim: () => impl?.panel.clearAim(),
      press: () => impl?.panel.press() ?? false,
      release: () => impl?.panel.release(),
      scroll: (dy) => impl?.panel.scroll(dy),
    },
    elements: () => impl?.elements() ?? [],
    movables: () => impl?.movables() ?? [],
    note: (text) => {
      if (stage.inVR) then((ui) => ui.note(text));
    },
    near: (text, source, onPage) => then((ui) => ui.near(text, source, onPage)),
    preload: () => then((ui) => ui.preload()),
    update(dtSec) {
      if (impl) impl.update(dtSec);
      else if (stage.inVR && !loading && performance.now() - failedAt > RETRY_MS) then(() => {});
    },
    dispose() {
      disposed = true;
      impl?.dispose();
      hidden.removeFromParent();
    },
  };
}
