/**
 * What can be shared, as the comparison sees it (docs/STORAGE.md §4): things with ids and fields, how to
 * read them here and how to take what the other side has. Only what is listed here can ever be synced:
 * approvals, permissions, secrets and conversations have no source.
 */
import { PLACEMENT_KEY_PATTERN, type PlacementItem } from '../protocol/controlMessages.ts';
import { readEntry } from '../persona/messages.ts';
import { ASSISTANT_ID } from '../persona/instances.ts';
import type { Collection, Store } from '../store/store.ts';
import { defineKind } from '../store/store.ts';
import { validateEntitySpec, validatePhysicsConfig } from '../world/messages.ts';
import { LOBBY, readKeptKey, roomNameOf } from '../world/rooms/roomIds.ts';
import { PHYSICS_ID, newBorn, savedRoomKind, specOf, type SavedThing } from '../world/savedRoom.ts';
import { isBare, isShell, noteShell } from '../world/shell.ts';
import type { EntityPatch, EntitySpec, WorldStore } from '../world/types.ts';
import { same, type Fields, type Item } from './ledger.ts';

export interface Source {
  kind: string;
  read(): { items: Map<string, Item>; removed: Map<string, string> };
  /** The same of one thing: the thing, the `born` of one that was removed, or null. Most changes are of one among thousands. */
  readOne(id: string): Item | string | null;
  /**
   * Takes what the comparison arrived at; null removes it. `picked`: a player of this page chose it.
   * `together`: the two are in the room, and it is news of what one page saved, not found by comparing on meeting.
   */
  write(id: string, item: Item | null, picked: boolean, together?: boolean): void;
  /** What a conflict window calls it. */
  label(id: string, fields: Fields): string;
  /** Changes made here or by the friend's live messages, each with the id of the thing. */
  subscribe(listener: (id: string) => void): () => void;
  /**
   * Whether these fields are those of no thing at all: what is left of one that lost them. The comparison
   * then counts it as removed, on both sides, instead of handing it on.
   */
  hollow?(id: string, fields: Fields): boolean;
  /**
   * The thing is here, under the `born` of one the comparison knows as removed: it was brought back by hand.
   * Gives it a `born` of its own, so that the removal of the old one does not take it away again.
   */
  reborn?(id: string): Item | null;
}

export interface SourcePage {
  store: Store;
  /** The host's world is the live room: what the comparison adds goes into it on this side only. */
  isHost: () => boolean;
  world: () => WorldStore;
  /** The room the live world shows (world/rooms/roomIds.ts); the lobby where nothing is said. */
  current?: () => string;
  /** Puts the furniture and other placed things where the entries say. */
  placed: (items: PlacementItem[]) => void;
  /** The personas changed underneath their windows. */
  personas: () => void;
  now?: () => number;
}

/** Both ways of reading, from how one kept value reads. */
function reading<T>(kept: Collection<T>, readOf: (id: string, value: T) => Item | string | null): Pick<Source, 'read' | 'readOne'> {
  return {
    read() {
      const items = new Map<string, Item>();
      const removed = new Map<string, string>();
      for (const [id, value] of kept.all()) {
        const found = readOf(id, value);
        if (typeof found === 'string') removed.set(id, found);
        else if (found) items.set(id, found);
      }
      return { items, removed };
    },
    readOne(id) {
      const value = kept.get(id);
      return value === undefined ? null : readOf(id, value);
    },
  };
}

function placementSource({ store, placed, now = Date.now }: SourcePage): Source {
  const kept = store.opened(defineKind<PlacementItem>({ name: 'placement' }));
  return {
    kind: 'placement',
    ...reading(kept, (_key, { pos, yaw, from }) => ({ born: '', fields: { pos, yaw, ...(from ? { from } : {}) } })),
    write(key, item) {
      if (!item || !PLACEMENT_KEY_PATTERN.test(key)) return;
      const { pos, yaw, from } = item.fields as Partial<PlacementItem>;
      const triple = (v: unknown): boolean => Array.isArray(v) && v.length === 3 && v.every((n) => Number.isFinite(n));
      if (!Number.isFinite(yaw) || !(pos === null || triple(pos))) return;
      const at = Math.max(now(), (kept.get(key)?.at ?? 0) + 1);
      placed([{ key, at, pos: pos ?? null, yaw: yaw!, ...(triple(from) ? { from: from! } : {}) }]);
    },
    label: (key) => `Where ${key.replace(/^world:/, '')} stands`,
    subscribe: (listener) => kept.subscribe(listener),
  };
}

type KeptPersona = { id: string; rev: number; deleted?: true; name?: string } & Record<string, unknown>;

function personaSource({ store, personas }: SourcePage): Source {
  const kept = store.opened(defineKind<KeptPersona>({ name: 'persona' }));
  return {
    kind: 'persona',
    ...reading(kept, (_key, value) => {
      const { id: _, rev: _rev, deleted, ...fields } = value;
      return deleted ? '' : { born: '', fields };
    }),
    write(id, item) {
      const before = kept.get(id);
      const rev = (before?.rev ?? 0) + 1;
      const raw = item ? { ...item.fields, id, rev } : { id, rev, deleted: true as const };
      const entry = readEntry(raw);
      if (!entry || entry.id !== id || id === ASSISTANT_ID || (!item && (!before || before.deleted))) return;
      kept.put(id, entry as unknown as KeptPersona);
      personas();
    },
    label: (id, fields) => `Persona “${typeof fields.name === 'string' ? fields.name : id}”`,
    subscribe: (listener) => kept.subscribe(listener),
  };
}

/** Where a simulated thing is follows the simulation, and is nothing to disagree about. */
const moving = (spec: EntitySpec): boolean => spec.body?.type === 'dynamic';

/**
 * The things of every room, by the keys they are kept under. Only those of the room the two are in stand in
 * the live world; the others are compared and kept, and are there when somebody goes to their room.
 */
function roomSource({ store, isHost, world, current = () => LOBBY }: SourcePage): Source {
  const kept = store.opened(savedRoomKind);
  /** Into the live room, from where the world protocol takes it to the friend. */
  const live = (id: string, spec: EntitySpec | null, placed: boolean): void => {
    const room = world();
    const there = room.get(id);
    if (!spec) return void room.remove(id);
    if (!there) return void room.spawn(structuredClone(spec));
    const now = specOf(there) as unknown as Record<string, unknown>;
    const next = spec as unknown as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(now), ...Object.keys(next)])) {
      if (key === 'id' || ((placed || moving(spec)) && (key === 'pos' || key === 'rot'))) continue;
      if (!same(now[key], next[key])) patch[key] = next[key] ?? null;
    }
    if (Object.keys(patch).length > 0) room.update(id, patch as EntityPatch);
  };
  return {
    kind: 'room',
    ...reading(kept, (_key, thing) => {
      if (thing.gone) return thing.born;
      if (thing.physics) return { born: '', fields: { ...thing.physics } };
      if (!thing.entity) return null;
      const { id: _, pos, rot, ...rest } = thing.entity;
      return { born: thing.born, fields: moving(thing.entity) ? rest : { pos, rot, ...rest } };
    }),
    write(key, item, picked, together) {
      const before = kept.get(key);
      const { room, id } = readKeptKey(key);
      const here = room === current();
      const apply = here && (picked || isHost());
      // While the two are together a thing is where the live room has it: a saved place is older, and would pull
      // what is being carried back out of the hand.
      const placed = together === true && !picked;
      try {
        if (id === PHYSICS_ID) {
          if (!item) return;
          const physics = validatePhysicsConfig(item.fields);
          kept.put(key, { born: '', physics });
          if (apply) world().setPhysics(physics);
          return;
        }
        let thing: SavedThing;
        if (item) {
          const { pos, rot } = before?.entity ?? (here ? world().get(id) : undefined) ?? {};
          const spec = validateEntitySpec({ ...(pos ? { pos } : {}), ...(rot ? { rot } : {}), ...item.fields, id });
          // Nothing but an id is no object: it would stand in the room as an empty thing, in place of the real
          // one. Nor is a place alone enough to make a thing that is not there, or to take one's fields away.
          if (isShell(spec) || (isBare(spec) && !(before?.entity && isBare(before.entity)))) return noteShell('refused', key, 'what the friend keeps');
          thing = { born: item.born, entity: spec };
        } else {
          if (!before || before.gone) return;
          thing = { born: before.born, gone: true };
        }
        kept.put(key, thing);
        if (apply) live(id, thing.entity ?? null, placed);
      } catch (err) {
        console.warn(`[sync] "${key}" could not be taken over:`, err);
      }
    },
    label(key, fields) {
      const { room, id } = readKeptKey(key);
      const where = room === LOBBY ? '' : ` in ${roomNameOf(room)}`;
      return id === PHYSICS_ID ? `The room’s physics${where}` : `Object “${String((fields.label as { text?: string } | undefined)?.text ?? id)}”${where}`;
    },
    subscribe: (listener) => kept.subscribe(listener),
    hollow: (key, fields) => readKeptKey(key).id !== PHYSICS_ID && isShell(fields),
    reborn(key) {
      const thing = kept.get(key);
      if (!thing?.entity || thing.gone) return null;
      const born = newBorn();
      kept.put(key, { born, entity: thing.entity });
      const { id: _, pos, rot, ...rest } = thing.entity;
      return { born, fields: moving(thing.entity) ? rest : { pos, rot, ...rest } };
    },
  };
}

export const createSources = (page: SourcePage): Source[] => [roomSource(page), placementSource(page), personaSource(page)];
