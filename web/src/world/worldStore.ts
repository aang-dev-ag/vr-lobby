/**
 * The replicated set of entities behind the `WorldStore` interface. Rules for replication,
 * ownership and joining: docs/AGENT-WORLD.md §4 and protocol/world.md.
 *
 * Every change has a stamp, and each thing that can change keeps the highest stamp it has seen:
 * an id (spawned, removed or cleared), each component of an entity, and the physics. Changes thus
 * give the same result in whichever order the two sides see them.
 */
import { clamp } from '../protocol/packets.ts';
import { isShell, noteShell } from './shell.ts';
import {
  applyPatch,
  assertMessageSize,
  receiveWorldMessage,
  requireShapeForAudioZone,
  requireShapeForBody,
  validateEntity,
  validateEntitySpec,
  validateEvent,
  validatePatch,
  validatePhysicsConfig,
} from './messages.ts';
import { nidRange } from './wire/entity.ts';
import { isBesideWorld } from './wire/messages.ts';
import {
  DEFAULT_PHYSICS,
  WORLD_FEW_ENTITIES_HELD,
  WORLD_BOUNDS_M,
  WORLD_MAX_ENTITIES,
  WORLD_MAX_ENTITIES_HELD,
  WORLD_MAX_REV,
  WORLD_MAX_REV_JUMP,
  WORLD_MAX_TOMBSTONES,
  WORLD_VERSION,
  WorldError,
  type EntityPatch,
  type PhysicsConfig,
  type WorldChange,
  type WorldEntity,
  type WorldEvent,
  type WorldMessage,
  type WorldStore,
} from './types.ts';

export interface WorldStoreOptions {
  localPeerId: number;
  /** Names of the physics engines this client can run. */
  engines: () => string[];
  send: (msg: WorldMessage) => void;
  /**
   * Events to send right after this side's world when the peer takes it over: what is going on
   * in it that the entities do not say, such as a sound that was started by hand.
   */
  joinEvents?: () => WorldEvent[];
}

type Hello = Extract<WorldMessage, { type: 'world_hello' }>;
type Spawn = Extract<WorldMessage, { type: 'world_spawn' }>;
type Join = Extract<WorldMessage, { type: 'world_join' }>;

/** When a change was made, on the room's Lamport clock, and by which side. */
export type Stamp = [rev: number, peerId: number];

/** Before every real stamp. */
const NEVER: Stamp = [0, 0];

function beats(a: Stamp, b: Stamp): boolean {
  return a[0] > b[0] || (a[0] === b[0] && a[1] < b[1]);
}

/** Strips fields that older peers' strict entity/patch schemas would reject. */
function adaptForPeer(message: WorldMessage, peer: Hello | null): WorldMessage | null {
  if (peer?.audio_zones !== true) {
    if (message.type === 'world_spawn' && message.entity.audio_zone !== undefined) {
      const entity = { ...message.entity };
      delete entity.audio_zone;
      return { ...message, entity };
    }
    if (message.type === 'world_update' && message.patch.audio_zone !== undefined) {
      const patch = { ...message.patch };
      delete patch.audio_zone;
      return Object.keys(patch).length === 0 ? null : { ...message, patch };
    }
    return message;
  }
  if (peer.audio_zones_mic !== true) {
    if (message.type === 'world_spawn' && message.entity.audio_zone?.mute_mic !== undefined) {
      const audio_zone = { ...message.entity.audio_zone };
      delete audio_zone.mute_mic;
      return { ...message, entity: { ...message.entity, audio_zone } };
    }
    if (message.type === 'world_update' && message.patch.audio_zone?.mute_mic !== undefined) {
      const audio_zone = { ...message.patch.audio_zone };
      delete audio_zone.mute_mic;
      return { ...message, patch: { ...message.patch, audio_zone } };
    }
  }
  return message;
}

/** The parts of an entity that change independently of each other. */
const STAMPED_KEYS = ['pos', 'rot', 'scale', 'shape', 'material', 'body', 'grabbable', 'label', 'tags', 'model', 'sound', 'audio_zone'] as const;
type StampedKey = (typeof STAMPED_KEYS)[number];

interface EntityStamps {
  spawn: Stamp;
  /** Components changed since the spawn; the others count as set by it. */
  keys: Partial<Record<StampedKey, Stamp>>;
}

/** How far the two sides have got with agreeing on one world. */
interface Link {
  /** Entity count in the hello this side sent; null until the channel is open. */
  sent: number | null;
  /** The peer's hello; null until it arrives. A peer without a world never says it. */
  peer: Hello | null;
  /** The peer's world is arriving to replace this one, and takes effect once it is complete. */
  joining: { join: Join; spawns: Spawn[] } | null;
  /** Both sides hold the same world, so local changes are sent. */
  synced: boolean;
}

/** Plain JSON. Carried from one build of the page to the next. */
export interface WorldSnapshot {
  physics: PhysicsConfig;
  entities: WorldEntity[];
  /** Ownership seq by entity id, for those above 0. */
  own_seqs: Record<string, number>;
  next_nid: number;
  clock: number;
  /** By entity id. */
  stamps: Record<string, EntityStamps>;
  physics_stamp: Stamp;
  clear_stamp: Stamp;
  /** Removed ids, oldest first. */
  tombstones: Array<[id: string, stamp: Stamp]>;
  link: Link;
}

interface Internals {
  snapshot(): WorldSnapshot;
  restore(snapshot: WorldSnapshot): void;
  peerEngines(): string[] | null;
  announceEngines(): void;
}

const internals = new WeakMap<WorldStore, Internals>();

function internalsOf(store: WorldStore): Internals {
  const found = internals.get(store);
  if (!found) throw new Error('not a store made by createWorldStore');
  return found;
}

/** A copy of the world and of where the conversation with the peer stands. */
export function snapshotWorld(store: WorldStore): WorldSnapshot {
  return internalsOf(store).snapshot();
}

/**
 * Replaces the store's world with a snapshot, telling subscribers but not the peer. The link
 * state comes along: a store that was in sync stays so, and its next `peerOpened()` does nothing.
 */
export function restoreWorld(store: WorldStore, snapshot: WorldSnapshot): void {
  internalsOf(store).restore(snapshot);
}

/** The physics engines the peer said it can run, or null while no peer with a world is there. */
export function peerEngines(store: WorldStore): string[] | null {
  return internalsOf(store).peerEngines();
}

/**
 * Tells the peer that `engines()` no longer returns what the hello said: an engine failed to
 * load here, or loaded after all. The peer then simulates the bodies this side cannot.
 */
export function announceEngines(store: WorldStore): void {
  internalsOf(store).announceEngines();
}

export function createWorldStore(opts: WorldStoreOptions): WorldStore {
  const { localPeerId } = opts;
  const remotePeerId = localPeerId === 0 ? 1 : 0;
  const [nidMin, nidMax] = nidRange(localPeerId);
  const byId = new Map<string, WorldEntity>();
  const byNid = new Map<number, WorldEntity>();
  const ownSeqs = new Map<string, number>();
  const idCounters = new Map<string, number>();
  const listeners = new Set<(change: WorldChange) => void>();
  const stamps = new Map<string, EntityStamps>();
  const tombstones = new Map<string, Stamp>();
  let clearStamp = NEVER;
  let physicsStamp = NEVER;
  let clock = 0;
  let poseRev = 0;
  let physics: PhysicsConfig = structuredClone(DEFAULT_PHYSICS);
  let nextNid = nidMin;
  let link: Link = { sent: null, peer: null, joining: null, synced: false };

  // Listeners may change the world themselves (a rule set reacting to a spawn). Both queues keep
  // the order right then: every listener sees changes, and the peer gets messages, as they happened.
  const changes: WorldChange[] = [];
  const outbox: WorldMessage[] = [];
  let notifying = false;
  let sending = false;

  function commit(change: WorldChange, message?: WorldMessage): void {
    changes.push(change);
    if (message && link.synced) outbox.push(message);
    flush();
  }

  function flush(): void {
    if (notifying) return;
    notifying = true;
    for (let change = changes.shift(); change; change = changes.shift()) {
      for (const listener of [...listeners]) {
        try {
          listener(change);
        } catch (err) {
          console.error('[world] A listener failed:', err);
        }
      }
    }
    notifying = false;
    if (sending) return;
    sending = true;
    try {
      for (let message = outbox.shift(); message; message = outbox.shift()) {
        const out = adaptForPeer(message, link.peer);
        if (out) opts.send(out);
      }
    } finally {
      sending = false;
    }
  }

  /** The stamp of a change made here now: later than everything this side has seen. */
  function tick(): Stamp {
    if (clock >= WORLD_MAX_REV) {
      throw new WorldError('limit', 'The room has run out of revision numbers; reconnecting to the friend starts them again.');
    }
    clock += 1;
    return [clock, localPeerId];
  }

  function put(entity: WorldEntity, entityStamps: EntityStamps): void {
    poseRev++;
    byId.set(entity.id, entity);
    byNid.set(entity.nid, entity);
    stamps.set(entity.id, entityStamps);
    tombstones.delete(entity.id);
    // One of ours from before a reload: carry on after it.
    if (entity.nid >= nextNid && entity.nid <= nidMax) nextNid = entity.nid === nidMax ? nidMin : entity.nid + 1;
  }

  function drop(entity: WorldEntity): void {
    poseRev++;
    byId.delete(entity.id);
    byNid.delete(entity.nid);
    stamps.delete(entity.id);
    ownSeqs.delete(entity.id);
  }

  /** Remembers a removal, so an older spawn of the id that is still on its way does not undo it. */
  function bury(id: string, stamp: Stamp): void {
    tombstones.delete(id);
    tombstones.set(id, stamp);
    if (tombstones.size > WORLD_MAX_TOMBSTONES) tombstones.delete(tombstones.keys().next().value!);
  }

  /** Remembers a clear, which covers the removals before it. */
  function setClearStamp(stamp: Stamp): void {
    clearStamp = stamp;
    for (const [id, buried] of tombstones) if (beats(stamp, buried)) tombstones.delete(id);
  }

  function setKeyStamps(id: string, patch: EntityPatch, stamp: Stamp): void {
    const { keys } = stamps.get(id)!;
    for (const key of STAMPED_KEYS) if (patch[key] !== undefined) keys[key] = stamp;
  }

  function dropAll(): void {
    poseRev++;
    byId.clear();
    byNid.clear();
    stamps.clear();
    ownSeqs.clear();
  }

  /** Walks the whole range before reusing an id: a late body-state packet may still name a freed one. */
  function allocateNid(): number {
    for (;;) {
      const nid = nextNid;
      nextNid = nid === nidMax ? nidMin : nid + 1;
      if (!byNid.has(nid)) return nid;
    }
  }

  /** The host counts 1, 3, 5… and the guest 2, 4, 6…, so two agents building at once never clash. */
  function generateId(prefix: string): string {
    let n = idCounters.get(prefix) ?? (localPeerId === 0 ? 1 : 2);
    while (byId.has(`${prefix}-${n}`)) n += 2;
    idCounters.set(prefix, n + 2);
    return `${prefix}-${n}`;
  }

  function mustGet(id: string): WorldEntity {
    const entity = byId.get(id);
    if (!entity) throw new WorldError('not_found', `there is no entity ${JSON.stringify(id)}; world_get lists them`);
    return entity;
  }

  /** Changes the entity in place: callers hold on to the object. */
  function patchEntity(entity: WorldEntity, patch: EntityPatch): void {
    const next = applyPatch(entity, patch);
    const { pos, rot } = entity;
    pos.splice(0, 3, ...next.pos);
    rot.splice(0, 4, ...next.rot);
    for (const key of Object.keys(entity)) {
      if (!(key in next)) delete entity[key as keyof WorldEntity];
    }
    Object.assign(entity, next, { pos, rot });
    poseRev++;
  }

  function setOwner(entity: WorldEntity, owner: number): void {
    const previous = entity.owner;
    if (previous === owner) return;
    entity.owner = owner;
    changes.push({ kind: 'owner', entity, previous });
  }

  /**
   * Runs once both hellos are known. Both sides decide from the two counts in them, so they agree.
   * The winner sends its world; the other side stays quiet until that arrives.
   */
  function settle(): void {
    if (link.sent === null || !link.peer) return;
    const isHost = localPeerId < link.peer.peer_id;
    const [hostCount, guestCount] = isHost ? [link.sent, link.peer.entities] : [link.peer.entities, link.sent];
    const hostWins = hostCount > 0 || guestCount === 0;
    link.synced = isHost === hostWins;
    if (!link.synced) return;
    // Forget how the world came to be, down to what the peer will know from these messages. The
    // spawns are one later than the join, which stands as a clear on both sides.
    // Every stamp is about to be set afresh on both sides, so a clock that has climbed far (or
    // was pushed up by a faulty peer) can start again from the bottom.
    if (clock > WORLD_MAX_REV / 2) clock = 0;
    const [rev] = tick();
    const [spawnRev] = tick();
    startOver([rev, localPeerId]);
    ownSeqs.clear();
    // A page from before holds only so many: it gets the first of them, and the rest when it was reloaded.
    const count = link.peer.many ? byId.size : Math.min(byId.size, WORLD_FEW_ENTITIES_HELD);
    outbox.push({ type: 'world_join', rev, physics: structuredClone(physics), entities: count });
    let sent = 0;
    for (const entity of byId.values()) {
      stamps.set(entity.id, { spawn: [spawnRev, entity.creator], keys: {} });
      if (sent++ < count) outbox.push({ type: 'world_spawn', rev: spawnRev, entity: structuredClone(entity) });
    }
    for (const input of opts.joinEvents?.() ?? []) {
      try {
        outbox.push({ type: 'world_event', event: validateEvent(input) });
      } catch {
        // One bad event must not keep the world from the peer.
      }
    }
  }

  function startOver(join: Stamp): void {
    tombstones.clear();
    clearStamp = join;
    physicsStamp = join;
  }

  /**
   * Takes the peer's world in place of this one, whatever the stamps say. All at once: a local
   * change made while it was arriving would otherwise be in one world and not in the other.
   */
  function finishJoin(): void {
    if (!link.joining) return;
    const { join, spawns } = link.joining;
    link.joining = null;
    link.synced = true;
    dropAll();
    startOver([join.rev, remotePeerId]);
    // Not `max`: nothing older than the join is left here, and the winner may have started over.
    clock = join.rev + 1;
    physics = join.physics;
    changes.push({ kind: 'reset', remote: true, join: true }, { kind: 'physics', physics, remote: true });
    for (const { rev, entity } of spawns) {
      put(entity, { spawn: [rev, entity.creator], keys: {} });
      changes.push({ kind: 'spawn', entity, remote: true });
    }
    flush();
  }

  function onHello(hello: Hello): void {
    // One hello each per channel: answering another one could go back and forth for ever.
    if (hello.peer_id === localPeerId || link.peer) return;
    link.peer = hello;
    settle();
    flush();
  }

  function onSpawn({ rev, entity }: Spawn): void {
    const stamp: Stamp = [rev, entity.creator];
    const existing = byId.get(entity.id);
    if (!beats(stamp, clearStamp) || !beats(stamp, tombstones.get(entity.id) ?? NEVER)) return;
    if (existing && !beats(stamp, stamps.get(entity.id)!.spawn)) return;
    const sameNid = byNid.get(entity.nid);
    if (sameNid && sameNid !== existing) return;
    if (!existing && byId.size >= WORLD_MAX_ENTITIES_HELD) return;
    if (existing) {
      drop(existing);
      changes.push({ kind: 'remove', entity: existing, remote: true });
    }
    put(entity, { spawn: stamp, keys: {} });
    commit({ kind: 'spawn', entity, remote: true });
  }

  /** The part of a patch from the peer that is newer than what is here. */
  function newerPart(id: string, patch: EntityPatch, stamp: Stamp): EntityPatch {
    const { spawn, keys } = stamps.get(id)!;
    const newer = (key: StampedKey): boolean => beats(stamp, keys[key] ?? spawn);
    const part: Record<string, unknown> = {};
    for (const key of STAMPED_KEYS) if (patch[key] !== undefined && newer(key)) part[key] = patch[key];
    // A velocity belongs to the move it came with, and is no use to a body that was moved since.
    if (patch.linvel && newer('pos')) part.linvel = patch.linvel;
    if (patch.angvel && newer('rot')) part.angvel = patch.angvel;
    return part as EntityPatch;
  }

  /** Removes what was spawned before the clear. Usually that is everything. */
  function onClear(stamp: Stamp): void {
    if (!beats(stamp, clearStamp)) return;
    setClearStamp(stamp);
    const cleared = [...byId.values()].filter((entity) => beats(stamp, stamps.get(entity.id)!.spawn));
    if (cleared.length === byId.size) {
      dropAll();
      changes.push({ kind: 'reset', remote: true });
    } else {
      for (const entity of cleared) {
        drop(entity);
        changes.push({ kind: 'remove', entity, remote: true });
      }
    }
    flush();
  }

  function apply(message: WorldMessage): void {
    if (message.type === 'world_hello') {
      onHello(message);
      return;
    }
    if (message.type === 'world_engines') {
      // A new object: the runtime notices the change by identity.
      if (link.peer) link.peer = { ...link.peer, engines: message.engines };
      return;
    }
    if (isBesideWorld(message)) return;
    if (link.joining) {
      if (message.type === 'world_spawn') {
        link.joining.spawns.push(message);
        if (link.joining.spawns.length >= link.joining.join.entities) finishJoin();
        return;
      }
      // Anything else comes after the last spawn, so one of them was invalid and got dropped.
      finishJoin();
    }
    if (message.type === 'world_join') {
      // Its spawns carry `rev + 1`, which has to exist.
      if (message.rev >= WORLD_MAX_REV) return;
    } else if ('rev' in message) {
      // Two sides in step are never far apart. A `rev` from nowhere would drag this clock up to
      // where its own changes are refused, so it is the message that goes.
      if (message.rev > clock + WORLD_MAX_REV_JUMP) return;
      clock = Math.max(clock, message.rev);
    }
    switch (message.type) {
      case 'world_join':
        if (link.sent === null || !link.peer) return;
        link.joining = { join: message, spawns: [] };
        if (message.entities === 0) finishJoin();
        break;
      case 'world_reset':
        onClear([message.rev, remotePeerId]);
        break;
      case 'world_spawn':
        onSpawn(message);
        break;
      case 'world_update': {
        const entity = byId.get(message.id);
        // Another nid: the update was meant for an entity that has been replaced, here or there.
        if (entity?.nid !== message.nid) return;
        const stamp: Stamp = [message.rev, remotePeerId];
        const patch = newerPart(message.id, message.patch, stamp);
        if (Object.keys(patch).length === 0) return;
        patchEntity(entity, patch);
        setKeyStamps(message.id, patch, stamp);
        commit({ kind: 'update', entity, patch, remote: true });
        break;
      }
      case 'world_remove': {
        const stamp: Stamp = [message.rev, remotePeerId];
        const entity = byId.get(message.id);
        if (!beats(stamp, stamps.get(message.id)?.spawn ?? tombstones.get(message.id) ?? NEVER)) return;
        if (entity) drop(entity);
        if (beats(stamp, clearStamp)) bury(message.id, stamp);
        if (entity) commit({ kind: 'remove', entity, remote: true });
        break;
      }
      case 'world_physics': {
        const stamp: Stamp = [message.rev, remotePeerId];
        if (!beats(stamp, physicsStamp)) return;
        physicsStamp = stamp;
        physics = message.physics;
        commit({ kind: 'physics', physics, remote: true });
        break;
      }
      case 'world_own': {
        const entity = byId.get(message.id);
        if (entity?.nid !== message.nid) return;
        const seq = ownSeqs.get(message.id) ?? 0;
        if (message.seq < seq || (message.seq === seq && message.peer_id >= entity.owner)) return;
        if (message.seq > seq + WORLD_MAX_REV_JUMP) return;
        ownSeqs.set(message.id, message.seq);
        setOwner(entity, message.peer_id);
        flush();
        break;
      }
      case 'world_event':
        commit({ kind: 'event', event: message.event, remote: true });
        break;
    }
  }

  const store: WorldStore = {
    localPeerId,
    get physics() {
      return physics;
    },
    get size() {
      return byId.size;
    },
    get poseRevision() {
      return poseRev;
    },
    entities: () => byId.values(),
    get: (id) => byId.get(id),
    getByNid: (nid) => byNid.get(nid),

    spawn(input) {
      const spec = validateEntitySpec(input);
      const there = spec.id === undefined ? undefined : byId.get(spec.id);
      if (there) {
        // What has nothing but that id is no thing: it only kept the real one from being made (world/shell.ts).
        if (!isShell(there)) throw new WorldError('exists', `there is already an entity "${spec.id}"; update it, or pick another id`);
        noteShell('replaced', there.id, 'a spawn of its id');
        store.remove(there.id);
      }
      if (byId.size >= WORLD_MAX_ENTITIES) {
        throw new WorldError('limit', `the world is full (${WORLD_MAX_ENTITIES} entities); remove some first`);
      }
      const entity: WorldEntity = {
        pos: [0, 1, 0],
        rot: [0, 0, 0, 1],
        ...spec,
        id: spec.id ?? generateId(spec.shape?.kind ?? 'entity'),
        nid: allocateNid(),
        creator: localPeerId,
        owner: localPeerId,
      };
      const stamp = tick();
      put(entity, { spawn: stamp, keys: {} });
      commit(
        { kind: 'spawn', entity, remote: false },
        { type: 'world_spawn', rev: stamp[0], entity: structuredClone(entity) },
      );
      return entity;
    },

    update(id, input) {
      const entity = mustGet(id);
      const patch = validatePatch(input);
      if (patch.shape !== undefined || patch.body !== undefined) {
        requireShapeForBody(applyPatch(entity, patch), `entity "${id}"`);
      }
      if (patch.shape !== undefined || patch.audio_zone !== undefined) {
        requireShapeForAudioZone(applyPatch(entity, patch), `entity "${id}"`);
      }
      patchEntity(entity, patch);
      const stamp = tick();
      setKeyStamps(id, patch, stamp);
      commit(
        { kind: 'update', entity, patch, remote: false },
        { type: 'world_update', rev: stamp[0], id, nid: entity.nid, patch },
      );
      return entity;
    },

    remove(id) {
      const entity = byId.get(id);
      if (!entity) return false;
      drop(entity);
      const stamp = tick();
      bury(id, stamp);
      commit({ kind: 'remove', entity, remote: false }, { type: 'world_remove', rev: stamp[0], id });
      return true;
    },

    clear() {
      dropAll();
      const stamp = tick();
      setClearStamp(stamp);
      commit({ kind: 'reset', remote: false }, { type: 'world_reset', rev: stamp[0] });
    },

    setPhysics(input) {
      const next = validatePhysicsConfig(input);
      const engines = opts.engines();
      if (!engines.includes(next.engine)) {
        throw new WorldError('invalid', `physics.engine: no engine "${next.engine}" here; available: ${engines.join(', ')}`);
      }
      const message: WorldMessage = { type: 'world_physics', rev: clock + 1, physics: next };
      assertMessageSize(message);
      physicsStamp = tick();
      physics = next;
      commit({ kind: 'physics', physics, remote: false }, message);
    },

    claim(id) {
      const entity = byId.get(id);
      if (!entity) return false;
      const seq = (ownSeqs.get(id) ?? 0) + 1;
      ownSeqs.set(id, seq);
      setOwner(entity, localPeerId);
      if (link.synced) outbox.push({ type: 'world_own', id, nid: entity.nid, peer_id: localPeerId, seq });
      flush();
      return true;
    },

    emit(input: WorldEvent, forward = false) {
      const event = validateEvent(input);
      const message: WorldMessage = { type: 'world_event', event };
      if (forward) assertMessageSize(message);
      commit({ kind: 'event', event, remote: false }, forward ? message : undefined);
    },

    // Called for every moving body in every frame, so it must not allocate.
    setPose(id, pos, rot) {
      const entity = byId.get(id);
      if (!entity) return;
      for (let i = 0; i < 3; i++) if (!Number.isFinite(pos[i])) return;
      for (let i = 0; i < 4; i++) if (!Number.isFinite(rot[i])) return;
      // The simulation may carry a body out of bounds; the peer would refuse such an entity on joining.
      let moved = false;
      for (let i = 0; i < 3; i++) {
        const next = clamp(pos[i], -WORLD_BOUNDS_M, WORLD_BOUNDS_M);
        if (entity.pos[i] === next) continue;
        entity.pos[i] = next;
        moved = true;
      }
      const len = Math.sqrt(rot[0] * rot[0] + rot[1] * rot[1] + rot[2] * rot[2] + rot[3] * rot[3]);
      const usable = len > 0 && Number.isFinite(len);
      for (let i = 0; i < 4; i++) {
        const next = usable ? rot[i] / len : i === 3 ? 1 : 0;
        if (entity.rot[i] === next) continue;
        entity.rot[i] = next;
        moved = true;
      }
      if (moved) poseRev++;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    peerOpened() {
      if (link.sent !== null) return;
      link.sent = Math.min(byId.size, WORLD_FEW_ENTITIES_HELD);
      outbox.push({
        type: 'world_hello',
        v: WORLD_VERSION,
        peer_id: localPeerId,
        engines: opts.engines(),
        entities: link.sent,
        many: true,
        audio_zones: true,
        audio_zones_mic: true,
      });
      settle();
      flush();
    },

    peerClosed() {
      link = { sent: null, peer: null, joining: null, synced: false };
      outbox.length = 0;
      // Nobody else is left to simulate what the peer owned.
      for (const entity of byId.values()) setOwner(entity, localPeerId);
      flush();
    },

    handleMessage: (input) => receiveWorldMessage(input, apply),
  };

  internals.set(store, {
    snapshot: () =>
      structuredClone({
        physics,
        entities: [...byId.values()],
        own_seqs: Object.fromEntries(ownSeqs),
        next_nid: nextNid,
        clock,
        stamps: Object.fromEntries(stamps),
        physics_stamp: physicsStamp,
        clear_stamp: clearStamp,
        tombstones: [...tombstones],
        link,
      }),
    restore(snapshot) {
      const copy = structuredClone(snapshot);
      dropAll();
      physics = validatePhysicsConfig(copy.physics);
      changes.push({ kind: 'reset', remote: false }, { kind: 'physics', physics, remote: false, carried: true });
      for (const value of copy.entities) {
        const entity = validateEntity(value);
        put(entity, copy.stamps[entity.id]);
        changes.push({ kind: 'spawn', entity, remote: false });
      }
      for (const [id, seq] of Object.entries(copy.own_seqs)) {
        if (byId.has(id)) ownSeqs.set(id, seq);
      }
      if (copy.next_nid >= nidMin && copy.next_nid <= nidMax) nextNid = copy.next_nid;
      clock = copy.clock;
      physicsStamp = copy.physics_stamp;
      clearStamp = copy.clear_stamp;
      tombstones.clear();
      for (const [id, stamp] of copy.tombstones) tombstones.set(id, stamp);
      link = copy.link;
      flush();
    },
    peerEngines: () => link.peer?.engines ?? null,
    announceEngines() {
      // Before the hello there is nothing to correct: the hello reads `engines()` when it goes.
      if (link.sent === null) return;
      outbox.push({ type: 'world_engines', engines: opts.engines() });
      flush();
    },
  });

  return store;
}
