/**
 * The replicated set of entities behind the `WorldStore` interface. Rules for replication,
 * ownership and joining: docs/AGENT-WORLD.md §4 and protocol/world.md.
 */
import { clamp, normalizeQuat } from '../protocol/packets.ts';
import {
  applyPatch,
  assertMessageSize,
  nidRange,
  parseWorldMessage,
  validateEntity,
  validateEntitySpec,
  validateEvent,
  validatePatch,
  validatePhysicsConfig,
} from './messages.ts';
import {
  DEFAULT_PHYSICS,
  WORLD_BOUNDS_M,
  WORLD_MAX_ENTITIES,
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
}

type Hello = Extract<WorldMessage, { type: 'world_hello' }>;

/** How far the two sides have got with agreeing on one world. */
interface Link {
  /** Entity count in the hello this side sent; null until the channel is open. */
  sent: number | null;
  /** The peer's hello; null until it arrives. A peer without a world never says it. */
  peer: Hello | null;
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
  link: Link;
}

interface Internals {
  snapshot(): WorldSnapshot;
  restore(snapshot: WorldSnapshot): void;
  peerEngines(): string[] | null;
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

export function createWorldStore(opts: WorldStoreOptions): WorldStore {
  const { localPeerId } = opts;
  const [nidMin, nidMax] = nidRange(localPeerId);
  const byId = new Map<string, WorldEntity>();
  const byNid = new Map<number, WorldEntity>();
  const ownSeqs = new Map<string, number>();
  const idCounters = new Map<string, number>();
  const listeners = new Set<(change: WorldChange) => void>();
  let physics: PhysicsConfig = structuredClone(DEFAULT_PHYSICS);
  let nextNid = nidMin;
  let link: Link = { sent: null, peer: null, synced: false };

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
      for (let message = outbox.shift(); message; message = outbox.shift()) opts.send(message);
    } finally {
      sending = false;
    }
  }

  function put(entity: WorldEntity): void {
    byId.set(entity.id, entity);
    byNid.set(entity.nid, entity);
  }

  function drop(entity: WorldEntity): void {
    byId.delete(entity.id);
    byNid.delete(entity.nid);
    ownSeqs.delete(entity.id);
  }

  function dropAll(): void {
    byId.clear();
    byNid.clear();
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
  }

  function setOwner(entity: WorldEntity, owner: number): void {
    const previous = entity.owner;
    if (previous === owner) return;
    entity.owner = owner;
    changes.push({ kind: 'owner', entity, previous });
  }

  function queueHello(): void {
    link.sent = byId.size;
    outbox.push({
      type: 'world_hello',
      v: WORLD_VERSION,
      peer_id: localPeerId,
      engines: opts.engines(),
      entities: byId.size,
    });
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
    // The peer starts counting ownership from 0 for what it is about to receive.
    ownSeqs.clear();
    outbox.push({ type: 'world_reset', physics: structuredClone(physics) });
    for (const entity of byId.values()) outbox.push({ type: 'world_spawn', entity: structuredClone(entity) });
  }

  function onHello(hello: Hello): void {
    if (hello.peer_id === localPeerId) return;
    // A second hello means the peer started over on this channel; so does this side.
    const again = link.peer !== null && link.sent !== null;
    link.peer = hello;
    link.synced = false;
    if (again) queueHello();
    settle();
    flush();
  }

  function onSpawn(entity: WorldEntity): void {
    const existing = byId.get(entity.id);
    // Both sides used the same id at the same moment: the lower creator's entity stays on both.
    if (existing && entity.creator > existing.creator) return;
    const sameNid = byNid.get(entity.nid);
    if (sameNid && sameNid !== existing) return;
    if (!existing && byId.size >= WORLD_MAX_ENTITIES) return;
    if (existing) {
      drop(existing);
      changes.push({ kind: 'remove', entity: existing, remote: true });
    }
    put(entity);
    commit({ kind: 'spawn', entity, remote: true });
  }

  function apply(message: WorldMessage): void {
    switch (message.type) {
      case 'world_hello':
        onHello(message);
        break;
      case 'world_reset':
        dropAll();
        physics = message.physics;
        if (link.sent !== null && link.peer) link.synced = true;
        changes.push({ kind: 'reset', remote: true });
        commit({ kind: 'physics', physics, remote: true });
        break;
      case 'world_spawn':
        onSpawn(message.entity);
        break;
      case 'world_update': {
        const entity = byId.get(message.id);
        if (!entity) return;
        patchEntity(entity, message.patch);
        commit({ kind: 'update', entity, patch: message.patch, remote: true });
        break;
      }
      case 'world_remove': {
        const entity = byId.get(message.id);
        if (!entity) return;
        drop(entity);
        commit({ kind: 'remove', entity, remote: true });
        break;
      }
      case 'world_physics':
        physics = message.physics;
        commit({ kind: 'physics', physics, remote: true });
        break;
      case 'world_own': {
        const entity = byId.get(message.id);
        if (!entity) return;
        const seq = ownSeqs.get(message.id) ?? 0;
        if (message.seq < seq || (message.seq === seq && message.peer_id >= entity.owner)) return;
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
    entities: () => byId.values(),
    get: (id) => byId.get(id),
    getByNid: (nid) => byNid.get(nid),

    spawn(input) {
      const spec = validateEntitySpec(input);
      if (spec.id !== undefined && byId.has(spec.id)) {
        throw new WorldError('exists', `there is already an entity "${spec.id}"; update it, or pick another id`);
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
      put(entity);
      commit({ kind: 'spawn', entity, remote: false }, { type: 'world_spawn', entity: structuredClone(entity) });
      return entity;
    },

    update(id, input) {
      const entity = mustGet(id);
      const patch = validatePatch(input);
      patchEntity(entity, patch);
      commit({ kind: 'update', entity, patch, remote: false }, { type: 'world_update', id, patch });
      return entity;
    },

    remove(id) {
      const entity = byId.get(id);
      if (!entity) return false;
      drop(entity);
      commit({ kind: 'remove', entity, remote: false }, { type: 'world_remove', id });
      return true;
    },

    clear() {
      dropAll();
      commit({ kind: 'reset', remote: false }, { type: 'world_reset', physics: structuredClone(physics) });
    },

    setPhysics(input) {
      const next = validatePhysicsConfig(input);
      const engines = opts.engines();
      if (!engines.includes(next.engine)) {
        throw new WorldError('invalid', `physics.engine: no engine "${next.engine}" here; available: ${engines.join(', ')}`);
      }
      const message: WorldMessage = { type: 'world_physics', physics: next };
      assertMessageSize(message);
      physics = next;
      commit({ kind: 'physics', physics, remote: false }, message);
    },

    claim(id) {
      const entity = byId.get(id);
      if (!entity) return false;
      const seq = (ownSeqs.get(id) ?? 0) + 1;
      ownSeqs.set(id, seq);
      setOwner(entity, localPeerId);
      if (link.synced) outbox.push({ type: 'world_own', id, peer_id: localPeerId, seq });
      flush();
      return true;
    },

    emit(input: WorldEvent, forward = false) {
      const event = validateEvent(input);
      const message: WorldMessage = { type: 'world_event', event };
      if (forward) assertMessageSize(message);
      commit({ kind: 'event', event, remote: false }, forward ? message : undefined);
    },

    setPose(id, pos, rot) {
      const entity = byId.get(id);
      if (!entity || ![...pos, ...rot].every(Number.isFinite)) return;
      // The simulation may carry a body out of bounds; the peer would refuse such an entity on joining.
      for (let i = 0; i < 3; i++) entity.pos[i] = clamp(pos[i], -WORLD_BOUNDS_M, WORLD_BOUNDS_M);
      const unit = normalizeQuat(rot);
      for (let i = 0; i < 4; i++) entity.rot[i] = unit[i];
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    peerOpened() {
      if (link.sent !== null) return;
      queueHello();
      settle();
      flush();
    },

    peerClosed() {
      link = { sent: null, peer: null, synced: false };
      outbox.length = 0;
      // Nobody else is left to simulate what the peer owned.
      for (const entity of byId.values()) setOwner(entity, localPeerId);
      flush();
    },

    handleMessage(input) {
      try {
        apply(parseWorldMessage(input));
      } catch (err) {
        if (!(err instanceof WorldError)) throw err;
        console.warn('[world] Dropped a message from the peer:', err.message);
      }
    },
  };

  internals.set(store, {
    snapshot: () =>
      structuredClone({
        physics,
        entities: [...byId.values()],
        own_seqs: Object.fromEntries(ownSeqs),
        next_nid: nextNid,
        link,
      }),
    restore(snapshot) {
      const copy = structuredClone(snapshot);
      dropAll();
      physics = validatePhysicsConfig(copy.physics);
      changes.push({ kind: 'reset', remote: false }, { kind: 'physics', physics, remote: false });
      for (const value of copy.entities) {
        const entity = validateEntity(value);
        put(entity);
        changes.push({ kind: 'spawn', entity, remote: false });
      }
      for (const [id, seq] of Object.entries(copy.own_seqs)) {
        if (byId.has(id)) ownSeqs.set(id, seq);
      }
      if (copy.next_nid >= nidMin && copy.next_nid <= nidMax) nextNid = copy.next_nid;
      link = copy.link;
      flush();
    },
    peerEngines: () => link.peer?.engines ?? null,
  });

  return store;
}
