/**
 * The room's objects and physics, kept in this browser (docs/STORAGE.md §6). What is done to the world is
 * written down as it happens, never worked out from what is missing: a friend's world that takes this one's
 * place removes nothing from what is saved.
 */
import type { Collection, Store } from '../store/store.ts';
import { defineKind } from '../store/store.ts';
import { validateEntitySpec, validatePhysicsConfig } from './messages.ts';
import { LOBBY, keptKey, readKeptKey } from './rooms/roomIds.ts';
import { isShell, noteShell } from './shell.ts';
import { ROOM_ID_PATTERN, DEFAULT_PHYSICS, OLD_DEFAULT_PHYSICS, WORLD_MAX_ENTITIES, type EntitySpec, type PhysicsConfig, type WorldChange, type WorldEntity, type WorldStore } from './types.ts';

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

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
/** Where this browser keeps which room it is in, so that a reload comes back to it. */
export const CURRENT_ROOM_KEY = 'vr-lobby.room';
/** Set once the rooms saved with the physics of before have those of now (`renewPhysics`). */
const PHYSICS_RENEWED_KEY = 'vr-lobby.physics-renewed';

/** The room the page was last in; the lobby where nothing says so. */
export function readCurrentRoom(keys: Pick<Storage, 'getItem'> | undefined): string {
  try {
    const room = keys?.getItem(CURRENT_ROOM_KEY);
    return room && ROOM_ID_PATTERN.test(room) ? room : LOBBY;
  } catch {
    return LOBBY;
  }
}
/** Removed things remembered, so that the friend's copy does not bring them back: a full room that is cleared, and some. */
export const MAX_REMOVED = WORLD_MAX_ENTITIES + 1024;
/** How often the places of moving things are written down. */
const POSES_EVERY_MS = 10_000;
/** Nothing has moved for this long: what was carried has been put down, and where it stands is written down. */
const REST_MS = 1000;
/** One frame looks at so many things and writes down so many at most: each goes to the disk and to the friend. */
const LOOKS_A_FRAME = 1000;
const SAVES_A_FRAME = 25;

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

export const newBorn = (): string => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');

export class RoomKeeper {
  private readonly saved: Collection<SavedThing>;
  private world: WorldStore | null = null;
  private off: (() => void) | null = null;
  /** The keys of what was removed, the oldest first: counted at each removal, and a cleared room is thousands of those. */
  private readonly goneKeys = new Set<string>();
  private readonly offSaved: () => void;
  /** While true the world is not ours to save: the friend's, before the two copies were compared. */
  private held = false;
  /** Ids in conflict that are not saved from the live room (`differ`). */
  skip: ReadonlySet<string> = new Set();
  /**
   * The friend hosts the room and the two copies are compared: where carried things stand is the host's to
   * write down, and comes from there (sync/sources.ts). Two pages that each wrote down the place they see
   * would send each other the last hair of difference for ever.
   */
  follows = false;
  /**
   * The host has gone, a reload or for good, and this page followed it: where each thing stood here when it
   * went, that differed from what is kept of it. Such a place is what the host's page last showed, a moving
   * part caught in the middle of its way, and the host wrote down its own as it left. Written down here as
   * well, the two were changes that did not see each other, and a player was asked to pick between two places
   * nobody chose. A thing is written down again once it is moved from there. Null while that does not apply.
   */
  private asLeft: Map<string, Pick<EntitySpec, 'pos' | 'rot'>> | null = null;
  /** The places in `asLeft` are yet to be taken, once what the host was moving has stopped. */
  private leaving = false;
  /**
   * The room the live world shows (rooms/roomIds.ts). Only its things are saved from the world and put back
   * into it; those of the other rooms are kept as they were left, under keys of their own.
   */
  room: string;
  /** The friend is taking both players to another room: what comes and goes meanwhile is the journey, not a change. */
  away = false;

  constructor(
    store: Store,
    private readonly keys?: Pick<Storage, 'getItem' | 'setItem'>,
  ) {
    this.saved = store.opened(savedRoomKind);
    for (const [key, { gone }] of this.saved.all()) if (gone) this.goneKeys.add(key);
    // The comparison with the friend's copy and other tabs write here too.
    this.offSaved = this.saved.subscribe((key) => {
      if (this.saved.get(key)?.gone) this.goneKeys.add(key);
      else this.goneKeys.delete(key);
    });
    this.room = readCurrentRoom(keys);
    this.renewPhysics();
  }

  /**
   * Once in each browser: rooms saved with exactly what every room had before get what every room has now.
   * Whoever chooses the old engine after that keeps it, and so does a room with settings of its own.
   */
  private renewPhysics(): void {
    try {
      if (!this.keys || this.keys.getItem(PHYSICS_RENEWED_KEY)) return;
      for (const [key, thing] of [...this.saved.all()]) {
        if (thing.physics && same(thing.physics, OLD_DEFAULT_PHYSICS)) this.saved.put(key, { ...thing, physics: structuredClone(DEFAULT_PHYSICS) });
      }
      this.keys.setItem(PHYSICS_RENEWED_KEY, '1');
    } catch (err) {
      console.warn('[world] The saved physics could not be renewed:', err);
    }
  }

  private key(id: string): string {
    return keptKey(this.room, id);
  }

  /** What is kept of the room the world shows, by the ids its things have there. */
  private *here(): IterableIterator<[string, SavedThing]> {
    for (const [key, thing] of this.saved.all()) {
      const { room, id } = readKeptKey(key);
      if (room === this.room) yield [id, thing];
    }
  }

  /**
   * The world shows `room` from now on, by somebody else's doing: the friend's page took both players there,
   * or its world took this one's place. Where the things now stand in the room that is left is written down first.
   */
  enter(room: string): void {
    if (room === this.room) return;
    this.savePoses();
    this.room = room;
    try {
      this.keys?.setItem(CURRENT_ROOM_KEY, room);
    } catch {
      // A full or closed storage costs the next reload its room, not this journey.
    }
  }

  /**
   * Takes the world to `room`: what stands in it goes, as it was saved, and what is kept of `room` comes.
   * The friend's page hears of it as a clear and as things made, which it must know to be a journey.
   */
  moveTo(room: string): void {
    const world = this.world;
    this.enter(room);
    if (!world) return;
    const before = this.held;
    this.held = true;
    try {
      world.clear();
      // A room that keeps no physics has the usual ones, not those of the room that was left.
      if (!this.saved.get(this.key(PHYSICS_ID))?.physics && !same(world.physics, DEFAULT_PHYSICS)) world.setPhysics(structuredClone(DEFAULT_PHYSICS));
    } catch (err) {
      console.warn('[world] The usual physics could not be set for the room:', err);
    } finally {
      this.held = before;
    }
    this.restore();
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
    const physics = this.saved.get(this.key(PHYSICS_ID))?.physics;
    // Held while restoring: what is put back is what is saved already.
    const before = this.held;
    this.held = true;
    try {
      if (physics) world.setPhysics(validatePhysicsConfig(physics));
    } catch (err) {
      console.warn('[world] The saved physics could not be restored:', err);
    }
    for (const [id, thing] of [...this.here()]) {
      if (id === PHYSICS_ID || thing.gone || !thing.entity) continue;
      // Saved by a build before this one: it is no thing, and kept the real one from being made again.
      if (isShell(thing.entity)) {
        noteShell('dropped', id, 'the saved room');
        this.bury(id);
        continue;
      }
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

  /** The friend's page is gone. One that followed it leaves what it last showed as it is kept (`asLeft`). */
  parted(): void {
    if (this.follows) {
      this.asLeft = new Map();
      this.leaving = true;
      this.restart = true;
    }
    this.follows = false;
    this.skip = new Set();
    this.held = false;
  }

  /**
   * The two copies differ in these things, until a player picks. The live room shows the host's side, so the
   * host goes on saving it: left out, as it once was, whatever was done to such a thing since was gone with
   * the next reload, for as long as nobody picked. The guest's own side is not what it sees, and stays.
   */
  differ(ids: Iterable<string>, isHost: boolean): void {
    this.skip = new Set(isHost ? [] : ids);
  }

  /**
   * The two copies have been compared: what is done in the room is saved again. The host also takes out of
   * the live room what was removed while apart, which an empty room may have had back from the friend.
   */
  compared(isHost: boolean): void {
    const world = this.world;
    if (isHost && world) {
      for (const { id } of [...world.entities()]) if (this.saved.get(this.key(id))?.gone) world.remove(id);
    }
    this.held = false;
    this.asLeft = null;
    this.leaving = false;
  }

  /** For a host whose friend does not compare: the room as it is now is the host's to save. */
  keepAsItIs(): void {
    this.held = false;
    for (const entity of this.world?.entities() ?? []) this.save(entity);
  }

  /** Every room something is kept of, with its things as they were left. The room the world shows is among them. */
  rooms(): Map<string, EntitySpec[]> {
    const found = new Map<string, EntitySpec[]>([[this.room, []]]);
    for (const [key, { entity, gone }] of this.saved.all()) {
      const { room, id } = readKeptKey(key);
      if (gone || !entity || id === PHYSICS_ID) continue;
      const things = found.get(room) ?? [];
      things.push(entity);
      found.set(room, things);
    }
    return found;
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
    this.pass = this.posePass();
    while (!this.pass.next().done);
    this.pass = null;
  }

  /** `savePoses`, with a stop wherever a frame has done enough of it. */
  private *posePass(): Generator<void, void> {
    if (this.held || this.away || !this.world) return;
    const leaving = this.leaving;
    this.leaving = false;
    let looked = 0;
    let saved = 0;
    for (const entity of [...this.world.entities()]) {
      if (looked++ >= LOOKS_A_FRAME || saved >= SAVES_A_FRAME) {
        yield;
        if (this.held || this.away || !this.world) return;
        looked = saved = 0;
      }
      if (this.world.get(entity.id) !== entity) continue;
      if (this.skip.has(this.key(entity.id))) continue;
      const simulated = entity.body?.type === 'dynamic';
      if (this.follows && !simulated) continue;
      const before = this.saved.get(this.key(entity.id));
      // A thing that was never saved is not saved for having been carried: it is not ours to keep.
      if (!(before?.entity ? movedFrom(before.entity, entity) : simulated)) continue;
      if (!simulated && this.leftThere(entity, leaving)) continue;
      this.save(entity);
      saved++;
    }
  }

  /** Whether a thing still stands where the host's page last showed it (`asLeft`), which is not written down. */
  private leftThere(entity: WorldEntity, leaving: boolean): boolean {
    const left = this.asLeft;
    if (!left) return false;
    if (leaving) left.set(entity.id, { pos: [...entity.pos], rot: [...entity.rot] });
    const there = left.get(entity.id);
    if (there && !movedFrom(there as EntitySpec, entity)) return true;
    left.delete(entity.id);
    return false;
  }

  /** Once a frame. */
  private posesAt = 0;
  private poseRev = -1;
  private movedAt = 0;
  /** Something moved since the places were last written down. */
  private unsaved = false;
  /** The host was found gone since the frame before. */
  private restart = false;
  /** Under way, when one frame was not enough. */
  private pass: Generator<void, void> | null = null;
  update(nowMs: number): void {
    // What the host was moving comes to a stop first: the time until the places are next written down starts over.
    if (this.restart) this.posesAt = nowMs;
    this.restart = false;
    const rev = this.world?.poseRevision ?? -1;
    if (rev !== this.poseRev) {
      this.poseRev = rev;
      this.movedAt = nowMs;
      this.unsaved = true;
    }
    const rested = this.unsaved && nowMs - this.movedAt >= REST_MS;
    if (!rested && nowMs - this.posesAt < POSES_EVERY_MS) {
      if (this.pass?.next().done) this.pass = null;
      return;
    }
    this.posesAt = nowMs;
    this.unsaved = false;
    // One under way has passed by what moved since: another follows it.
    if (this.pass) this.unsaved = true;
    else this.pass = this.posePass();
    if (this.pass.next().done) this.pass = null;
  }

  dispose(): void {
    this.off?.();
    this.offSaved();
    this.world = null;
  }

  private note(change: WorldChange): void {
    if (this.held || this.away) return;
    switch (change.kind) {
      case 'spawn':
      case 'update':
        if (!this.skip.has(this.key(change.entity.id))) this.save(change.entity);
        break;
      case 'remove': {
        // Pushed out by an empty one of its id from the friend's page: the thing is not removed, and is given
        // back what it lost when that one is saved (`shell`).
        const now = this.world?.get(change.entity.id);
        if (now && now !== change.entity && isShell(now) && !isShell(change.entity)) break;
        this.bury(change.entity.id);
        break;
      }
      case 'reset':
        if (change.join) return;
        for (const [id, thing] of [...this.here()]) if (id !== PHYSICS_ID && !thing.gone) this.bury(id);
        break;
      case 'physics': {
        if (this.skip.has(this.key(PHYSICS_ID))) return;
        // A world is made with these, and given them again when it is carried over to another: nothing a
        // player chose. Written down by a page that kept none, they stood against the friend's as a change.
        // The same goes for those a build before starts with, where they come from one.
        const usual = same(change.physics, DEFAULT_PHYSICS) || ((change.remote || change.carried) && same(change.physics, OLD_DEFAULT_PHYSICS));
        if (usual && !this.saved.get(this.key(PHYSICS_ID))) return;
        const physics = structuredClone(change.physics);
        this.put(PHYSICS_ID, { born: '', physics });
        break;
      }
      default:
    }
  }

  /** `id`: of a thing in the room the world shows. */
  private put(id: string, thing: SavedThing): void {
    const key = this.key(id);
    if (JSON.stringify(this.saved.get(key)) !== JSON.stringify(thing)) this.saved.put(key, thing);
  }

  private save(entity: WorldEntity): void {
    const before = this.saved.get(this.key(entity.id));
    // Never saved, and never in place of the thing itself: a reload would bring back the shell.
    if (isShell(entity)) return this.shell(entity, before);
    this.put(entity.id, { born: before && !before.gone ? before.born : newBorn(), entity: specOf(entity) });
  }

  /**
   * An entity with nothing but its id came into the room. Where the thing itself is kept here it is given
   * back what it lost, which the friend's page takes over; else it is left for whoever made it to fill.
   */
  private shell(entity: WorldEntity, before: SavedThing | undefined): void {
    const { id: _id, ...full } = before?.entity ?? {};
    if (!before?.entity || isShell(before.entity) || this.world?.get(entity.id) !== entity) return noteShell('refused', entity.id, 'saving the room');
    try {
      this.world.update(entity.id, full);
      noteShell('repaired', entity.id, 'the room, from the copy kept here');
    } catch (err) {
      noteShell('refused', entity.id, 'saving the room');
      console.warn(`[world] "${entity.id}" could not be repaired:`, err);
    }
  }

  private bury(id: string): void {
    const before = this.saved.get(this.key(id));
    if (!before || before.gone) return;
    this.saved.put(this.key(id), { born: before.born, gone: true });
    for (const old of this.goneKeys) {
      if (this.goneKeys.size <= MAX_REMOVED) break;
      this.saved.remove(old);
    }
  }
}
