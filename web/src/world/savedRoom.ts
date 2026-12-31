/**
 * The room's objects and physics, kept in this browser (docs/STORAGE.md §6). What is done to the world is
 * written down as it happens, never worked out from what is missing: a friend's world that takes this one's
 * place removes nothing from what is saved.
 */
import type { Collection, Store } from '../store/store.ts';
import { defineKind } from '../store/store.ts';
import { validateEntitySpec, validatePhysicsConfig } from './messages.ts';
import type { EntitySpec, PhysicsConfig, WorldChange, WorldEntity, WorldStore } from './types.ts';

export interface SavedThing {
  /** Tells this thing from a later one with the same id. */
  born: string;
  /** Removed: only `born` is left of it. */
  gone?: true;
  /** Without `nid`, `creator` and `owner`, which a reload gives anew. */
  entity?: EntitySpec;
  physics?: PhysicsConfig;
}

export const savedRoomKind = defineKind<SavedThing>({ name: 'room' });
/** The id under which the physics are saved; no entity can have it. */
export const PHYSICS_ID = '~physics';
/** Removed things remembered, so that the friend's copy does not bring them back. */
export const MAX_REMOVED = 1024;
/** How often the places of moving things are written down. */
const POSES_EVERY_MS = 10_000;
/** Nothing has moved for this long: what was carried has been put down, and where it stands is written down. */
const REST_MS = 1000;

/** Whether a thing stands elsewhere than its saved copy says. */
function movedFrom(saved: EntitySpec, { pos, rot }: WorldEntity): boolean {
  const [at, turned] = [saved.pos, saved.rot];
  if (!at || !turned) return true;
  for (let i = 0; i < 3; i++) if (at[i] !== pos[i]) return true;
  for (let i = 0; i < 4; i++) if (turned[i] !== rot[i]) return true;
  return false;
}

export function specOf({ nid: _nid, creator: _creator, owner: _owner, ...spec }: WorldEntity): EntitySpec {
  return structuredClone(spec);
}

const newBorn = (): string => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');

export class RoomKeeper {
  private readonly saved: Collection<SavedThing>;
  private world: WorldStore | null = null;
  private off: (() => void) | null = null;
  /** While true the world is not ours to save: the friend's, before the two copies were compared. */
  private held = false;
  /** Ids in conflict: the live room shows one side's, and each keeps its own. */
  skip: ReadonlySet<string> = new Set();
  /**
   * The friend hosts the room and the two copies are compared: where carried things stand is the host's to
   * write down, and comes from there (sync/sources.ts). Two pages that each wrote down the place they see
   * would send each other the last hair of difference for ever.
   */
  follows = false;

  constructor(store: Store) {
    this.saved = store.opened(savedRoomKind);
  }

  /** The world of the moment; a rejoin or a live update makes another. */
  attach(world: WorldStore): void {
    this.off?.();
    this.world = world;
    this.off = world.subscribe((change) => this.note(change));
  }

  /** Brings what was saved into a world that has nothing of its own yet. */
  restore(): void {
    const world = this.world;
    if (!world || world.size > 0) return;
    const physics = this.saved.get(PHYSICS_ID)?.physics;
    // Held while restoring: what is put back is what is saved already.
    const before = this.held;
    this.held = true;
    try {
      if (physics) world.setPhysics(validatePhysicsConfig(physics));
    } catch (err) {
      console.warn('[world] The saved physics could not be restored:', err);
    }
    for (const [id, thing] of this.saved.all()) {
      if (id === PHYSICS_ID || thing.gone || !thing.entity) continue;
      try {
        world.spawn(validateEntitySpec(structuredClone(thing.entity)));
      } catch (err) {
        console.warn(`[world] "${id}" could not be restored:`, err);
      }
    }
    this.held = before;
  }

  hold(on: boolean): void {
    this.held = on;
  }

  /**
   * The two copies have been compared: what is done in the room is saved again. The host also takes out of
   * the live room what was removed while apart, which an empty room may have had back from the friend.
   */
  compared(isHost: boolean): void {
    const world = this.world;
    if (isHost && world) {
      for (const { id } of [...world.entities()]) if (this.saved.get(id)?.gone) world.remove(id);
    }
    this.held = false;
  }

  /** For a host whose friend does not compare: the room as it is now is the host's to save. */
  keepAsItIs(): void {
    this.held = false;
    for (const entity of this.world?.entities() ?? []) this.save(entity);
  }

  /** The assets the saved things show or play, which must not be thrown away. */
  assets(): Set<string> {
    const found = new Set<string>();
    for (const [, { entity }] of this.saved.all()) {
      for (const hash of [entity?.model?.asset, entity?.sound?.asset, entity?.material?.texture]) if (hash) found.add(hash);
    }
    return found;
  }

  /**
   * Writes down where things are now. They move without a change being said: simulated ones all the time, and
   * every other one while a hand or a gizmo carries it, a set of them together. Without this a carried thing
   * was saved where it stood before, unless something else changed it later, and a set came back in pieces.
   */
  savePoses(): void {
    if (this.held || !this.world) return;
    for (const entity of this.world.entities()) {
      if (this.skip.has(entity.id)) continue;
      const simulated = entity.body?.type === 'dynamic';
      if (this.follows && !simulated) continue;
      const before = this.saved.get(entity.id);
      // A thing that was never saved is not saved for having been carried: it is not ours to keep.
      if (before?.entity ? movedFrom(before.entity, entity) : simulated) this.save(entity);
    }
  }

  /** Once a frame. */
  private posesAt = 0;
  private poseRev = -1;
  private movedAt = 0;
  /** Something moved since the places were last written down. */
  private unsaved = false;
  update(nowMs: number): void {
    const rev = this.world?.poseRevision ?? -1;
    if (rev !== this.poseRev) {
      this.poseRev = rev;
      this.movedAt = nowMs;
      this.unsaved = true;
    }
    const rested = this.unsaved && nowMs - this.movedAt >= REST_MS;
    if (!rested && nowMs - this.posesAt < POSES_EVERY_MS) return;
    this.posesAt = nowMs;
    this.unsaved = false;
    this.savePoses();
  }

  dispose(): void {
    this.off?.();
    this.world = null;
  }

  private note(change: WorldChange): void {
    if (this.held) return;
    switch (change.kind) {
      case 'spawn':
      case 'update':
        if (!this.skip.has(change.entity.id)) this.save(change.entity);
        break;
      case 'remove':
        this.bury(change.entity.id);
        break;
      case 'reset':
        if (change.join) return;
        for (const [id, thing] of this.saved.all()) if (id !== PHYSICS_ID && !thing.gone) this.bury(id);
        break;
      case 'physics': {
        if (this.skip.has(PHYSICS_ID)) return;
        const physics = structuredClone(change.physics);
        this.put(PHYSICS_ID, { born: '', physics });
        break;
      }
      default:
    }
  }

  private put(id: string, thing: SavedThing): void {
    if (JSON.stringify(this.saved.get(id)) !== JSON.stringify(thing)) this.saved.put(id, thing);
  }

  private save(entity: WorldEntity): void {
    const before = this.saved.get(entity.id);
    this.put(entity.id, { born: before && !before.gone ? before.born : newBorn(), entity: specOf(entity) });
  }

  private bury(id: string): void {
    const before = this.saved.get(id);
    if (!before || before.gone) return;
    this.saved.put(id, { born: before.born, gone: true });
    const gone = this.saved.all().filter(([, thing]) => thing.gone);
    for (const [old] of gone.slice(0, Math.max(0, gone.length - MAX_REMOVED))) this.saved.remove(old);
  }
}
