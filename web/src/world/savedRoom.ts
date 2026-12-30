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

  /** Writes down where the moving things are now; they move without a change being said. */
  savePoses(): void {
    if (this.held || !this.world) return;
    for (const entity of this.world.entities()) {
      if (entity.body?.type === 'dynamic' && !this.skip.has(entity.id)) this.save(entity);
    }
  }

  /** Once a frame. */
  private posesAt = 0;
  update(nowMs: number): void {
    if (nowMs - this.posesAt < POSES_EVERY_MS) return;
    this.posesAt = nowMs;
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
