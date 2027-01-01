/** The gizmo wired to this room: what it moves, and what the two players tell each other about it. */
import { PLACEMENT_MAX_ITEMS, type PlacementItem } from '../protocol/controlMessages.ts';
import { shares } from '../store/sharing.ts';
import type { SceneGizmos } from '../scene/types.ts';
import type { WorldEntity, WorldStore } from '../world/types.ts';
import type { Arranger } from './arranger.ts';
import { PlacementBook } from './placements.ts';
import type { RoomPlacementOptions } from './roomArranger.ts';

/** The gizmo once it is here; until then there are none. */
function lazyArranger(load: Promise<Arranger | null>): SceneGizmos & { toggleMenu(key: string): void; readonly menuFor: string | null; update(nowMs: number): void; dispose(): void } {
  let arranger: Arranger | null = null;
  let disposed = false;
  void load.then((made) => {
    if (disposed) made?.dispose();
    else arranger = made;
  });
  return {
    aim: (source, origin, direction, orientation, rigYaw) => arranger?.aim(source, origin, direction, orientation, rigYaw) ?? null,
    clearAim: (source) => arranger?.clearAim(source),
    setLocalHand: (hand, position, bare, quaternion) => arranger?.setLocalHand(hand, position, bare, quaternion),
    press: (source, button) => arranger?.press(source, button) ?? false,
    release: (source, button) => arranger?.release(source, button) ?? false,
    releaseAll: () => arranger?.releaseAll(),
    grip: (source, origin, direction, dist) => arranger?.grip(source, origin, direction, dist) ?? false,
    isHolding: (source) => arranger?.isHolding(source) ?? false,
    get busy() {
      return arranger?.busy ?? false;
    },
    stick: (source, x, y, dtSec) => arranger?.stick(source, x, y, dtSec) ?? false,
    pull: (key) => arranger?.pull(key),
    carry: (source, origin, point, orientation, rigYaw) => arranger?.carry(source, origin, point, orientation, rigYaw) ?? false,
    toggleMenu: (key) => arranger?.toggleMenu(key),
    get menuFor() {
      return arranger?.menuFor ?? null;
    },
    update: (nowMs) => arranger?.update(nowMs),
    dispose() {
      disposed = true;
      arranger?.dispose();
      arranger = null;
    },
  };
}

export function createRoomPlacements(options: RoomPlacementOptions) {
  const book = new PlacementBook(options.storage);
  const tell = (items: PlacementItem[]): void => {
    if (shares('placement')) options.send({ type: 'placement', peer_id: options.localPeerId(), items });
  };

  /** While a room is put back as it was kept: its things stand where they stood (`watch`). */
  let quiet = false;
  const code = import('./roomArranger.ts');
  let loaded: Arranger | null = null;
  const failed = (err: unknown): void => console.warn('[vr-lobby] Could not load the handles for moving things:', err);
  const made = code.then(({ createRoomArranger }) => {
    loaded = createRoomArranger(options, book, (item) => tell([item]));
    // What was asked for while the code was on its way.
    loaded.apply();
    return loaded;
  });
  const arranger = lazyArranger(
    made.catch((err: unknown) => {
      failed(err);
      return null;
    }),
  );

  return {
    arranger,
    /** Puts the furniture where the players had it; after anything that set it back. */
    apply: (): void => loaded?.apply(),
    /**
     * Something of this player's made again where it was before goes where the players had put it. Only what is
     * made now: what a world is given as it is made (the saved room after a reload, the world of the build
     * before, the room carried over when the page turns out to be the guest) and what the friend's side sends
     * stands where it stood, and putting it "back" turned it once more with every reload.
     */
    watch(store: WorldStore, peerId: number): void {
      // Gathered until the code runs, so that what was built together goes back together.
      const made: WorldEntity[] = [];
      let filling = true;
      queueMicrotask(() => (filling = false));
      store.subscribe((change) => {
        if (filling || quiet || change.kind !== 'spawn' || change.remote || change.entity.creator !== peerId || made.push(change.entity) > 1) return;
        void code.then(({ replace }) => {
          replace(
            made.splice(0).filter((e) => store.get(e.id) === e),
            { store, book },
          );
        }, failed);
      });
    },
    /** Runs `fill`, which puts kept things into the world: they are not made anew, and are left where they are. */
    quietly(fill: () => void): void {
      quiet = true;
      try {
        fill();
      } finally {
        quiet = false;
      }
    },
    /** All that either player ever moved; the later entry of each thing wins on both sides. */
    sendAll(): void {
      const all = book.all();
      for (let i = 0; i < all.length; i += PLACEMENT_MAX_ITEMS) tell(all.slice(i, i + PLACEMENT_MAX_ITEMS));
    },
    receive(items: readonly PlacementItem[]): void {
      if (shares('placement') && book.merge(items)) loaded?.apply();
    },
  };
}
