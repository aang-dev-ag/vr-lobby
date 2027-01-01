/**
 * What the page keeps of the room and shares of what is kept (docs/STORAGE.md): saves the room's objects,
 * and once a friend is there compares the two copies. The comparison and its window are fetched then.
 * Without a database, only the placements are sent, as before.
 */
import type * as THREE from 'three';
import type { PlacementItem } from '../protocol/packets.ts';
import { defineKind } from '../store/store.ts';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { Movable } from '../ui/movable.ts';
import { diskStore } from '../store/records.ts';
import { replicaId } from '../store/kept.ts';
import { browserKeys } from '../store/kept.ts';
import { RoomKeeper, readCurrentRoom } from '../world/savedRoom.ts';
import { noteShell, roomHealth } from '../world/shell.ts';
import { shares, type SharedKind } from '../store/sharing.ts';
import type { WorldStore } from '../world/types.ts';
import type { Entry } from './ledger.ts';
import type { Session, SyncChunk } from './session.ts';

/** After this long without a word, the friend's page is one that does not compare. */
const OLD_PEER_MS = 4000;

export interface KeepingPage {
  stage: { scene: THREE.Scene; getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 } };
  send: (chunk: SyncChunk) => void;
  isHost: () => boolean;
  world: () => WorldStore;
  /** A build before this one handed over while the friend was there. */
  joined: boolean;
  room: { receive(items: PlacementItem[]): void; sendAll(): void };
  personas: () => { reload(): void; compare(on: boolean): void };
}

/** What the part that goes from room to room is told through here: the world channel is up, and each frame. */
export interface RoomsPart {
  peerOpened(): void;
  update(nowMs: number): void;
}

export function createKeeping(page: KeepingPage) {
  const store = diskStore();
  const room = store ? new RoomKeeper(store, browserKeys) : null;
  // Before anything is put into the world.
  if (page.joined) room?.hold(true);
  let session: Promise<Session> | null = null;
  let current: Session | null = null;
  let window_: Awaited<ReturnType<typeof makeWindow>> | null = null;
  let oldPeer: ReturnType<typeof setTimeout> | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  /** The friend's page has said it compares. */
  let compares = false;
  /** The two copies of the room have been compared since the friend came. */
  let roomCompared = false;
  /** Put off by the player until the two meet again. */
  let later = false;
  /** The friend was there when this build took over, and has not left since: no meeting to compare at. */
  let together = page.joined;
  /** The part that goes from room to room (world/rooms/rooms.ts). */
  let rooms: RoomsPart | null = null;

  const makeWindow = async () => {
    const { createConflictWindow } = await import('./conflictWindow.ts');
    return createConflictWindow(page.stage.scene, () => page.stage.getListenerPose(), {
      pick: (chosen, side) => current?.resolve(chosen, side),
      close: () => {
        later = true;
        window_?.show([]);
      },
    });
  };

  const load = (): Promise<Session> =>
    (session ??= (async () => {
      const [{ createSession }, { createSources }] = await Promise.all([import('./session.ts'), import('./sources.ts')]);
      const db = store!;
      for (const name of ['persona', 'placement']) await db.collection(defineKind({ name }));
      const ledger = await db.collection(defineKind<Entry>({ name: 'ledger' }));
      const made = createSession({
        sources: createSources({ store: db, isHost: page.isHost, world: page.world, current: () => room!.room, placed: (items) => page.room.receive(items), personas: () => page.personas().reload() }).filter((s) => shares(s.kind as SharedKind)),
        ledger,
        replica: await replicaId(),
        send: page.send,
        stands: page.isHost,
        together,
        onPeer: (kinds) => {
          compares = true;
          clearTimeout(oldPeer);
          page.personas().compare(true);
          // Where either keeps its room to itself there is nothing to wait for.
          if (!kinds.includes('room') || !shares('room')) hostKeeps();
        },
        onHollow: (_kind, id) => noteShell('dropped', id, 'what is kept to compare'),
        onTaken: (kind) => {
          // The two copies of the room are one again: what is done in it is saved from here on.
          if (kind !== 'room') return;
          roomCompared = true;
          room?.compared(page.isHost());
          if (room) room.follows = !page.isHost();
        },
        onConflicts: (all) => {
          room?.differ(all.filter((c) => c.kind === 'room').map((c) => c.id), page.isHost());
          // Not at once: while something is being moved the two can differ for a moment.
          clearTimeout(settle);
          settle = setTimeout(() => {
            const now = current?.conflicts() ?? [];
            if (later || (now.length === 0 && !window_)) return;
            void (window_ ? Promise.resolve(window_) : makeWindow()).then((made) => {
              window_ = made;
              made.show(current?.conflicts() ?? []);
            });
          }, 2000);
        },
      });
      current = made;
      return made;
    })());

  /** Until the two were compared, the world may hold the friend's things, or lack ours. */
  const holdRoom = (): void => {
    if (!roomCompared) room?.hold(true);
  };

  /** The host's world is the host's to save; a guest's stays the host's, and nothing of it is saved. */
  const hostKeeps = (): void => {
    if (page.isHost()) room?.keepAsItIs();
  };

  const warn = (err: unknown): void => console.warn('[sync] the two copies cannot be compared:', err);

  const part: ScenePanel = {
    intersect: (origin, direction, holding) => window_?.panel.intersect(origin, direction, holding) ?? null,
    aim: (origin, direction) => window_?.panel.aim(origin, direction) ?? null,
    clearAim: () => window_?.panel.clearAim(),
    press: () => window_?.panel.press() ?? false,
    release: () => window_?.panel.release(),
    scroll: (dy) => window_?.panel.scroll(dy),
  };

  return {
    panel: part,
    movables: (): Movable[] => window_?.movables() ?? [],
    groups: (): readonly THREE.Object3D[] => (window_ ? [window_.group] : []),
    assets: (): ReadonlySet<string> => room?.assets() ?? new Set(),
    /** What keeps the rooms, for the part that goes from one to another (world/rooms/rooms.ts). Null without a database. */
    keeper: room,
    /** The room the live world shows. */
    room: (): string => room?.room ?? readCurrentRoom(undefined),
    /** Each world of the room, before anything is put in it. */
    attach: (world: WorldStore): void => room?.attach(world),
    /** Into a world that nothing was handed to from the build before. */
    restore: (): void => room?.restore(),
    /** The world channel is up: what comes over it is not yet known to be ours to save. */
    worldOpened(): void {
      holdRoom();
      rooms?.peerOpened();
    },
    /** The part that goes from room to room takes its place; it says which room this is before the world says hello. */
    join(part: RoomsPart): void {
      rooms = part;
    },
    /** The friend's page is there. */
    peerArrived(): void {
      if (!store) return page.room.sendAll();
      // Said again when something about them changes; the comparison goes on.
      if (compares) return;
      later = false;
      holdRoom();
      clearTimeout(oldPeer);
      oldPeer = setTimeout(() => {
        page.room.sendAll();
        hostKeeps();
      }, OLD_PEER_MS);
      load().then((s) => s.start(), warn);
    },
    receive(chunk: SyncChunk): void {
      if (store) load().then((s) => s.receive(chunk), warn);
    },
    peerLeft(): void {
      clearTimeout(oldPeer);
      clearTimeout(settle);
      current?.close();
      current = null;
      session = null;
      compares = false;
      roomCompared = false;
      together = false;
      window_?.show([]);
      page.personas().compare(false);
      if (room) {
        room.follows = false;
        room.skip = new Set();
        room.hold(false);
      }
    },
    update(nowMs: number, head: THREE.Vector3): void {
      room?.update(nowMs);
      window_?.update(head);
      rooms?.update(nowMs);
    },
    /** As the page goes: the places of moving things. */
    save: (): void => room?.savePoses(),
    /** How often an entity with nothing but its id was found, and what became of it (world/shell.ts). */
    health: roomHealth,
    /** What the two copies differ in and a player has yet to pick, by kind, id and field. */
    conflicts: (): string[] => (current?.conflicts() ?? []).map((c) => `${c.kind}/${c.id}.${c.field}`),
    dispose(): void {
      clearTimeout(oldPeer);
      clearTimeout(settle);
      current?.close();
      room?.dispose();
      window_?.dispose();
    },
  };
}
