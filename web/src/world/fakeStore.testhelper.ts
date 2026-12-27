/** Test helpers: a minimal in-memory `WorldStore` and a way to join two of them. No validation. */
import type {
  BodyStatePacket,
  EntityPatch,
  EntitySpec,
  PhysicsConfig,
  WorldChange,
  WorldEntity,
  WorldEvent,
  WorldStore,
} from './types.ts';

/** What two fakes tell each other: the wire messages without the bookkeeping of the real protocol. */
export type FakeMessage =
  | { type: 'world_spawn'; entity: WorldEntity }
  | { type: 'world_update'; id: string; patch: EntityPatch }
  | { type: 'world_remove'; id: string }
  | { type: 'world_physics'; physics: PhysicsConfig }
  | { type: 'world_own'; id: string; peer_id: number; seq: number }
  | { type: 'world_event'; event: WorldEvent };

export interface FakeStore extends WorldStore {
  /** Everything emitted here, with whether it was forwarded. */
  emitted: Array<{ event: WorldEvent; forward: boolean }>;
}

export function createFakeStore(
  localPeerId = 0,
  physics: PhysicsConfig = { engine: 'simple', gravity: [0, -9.81, 0] },
  send: (msg: FakeMessage) => void = () => {},
): FakeStore {
  const byId = new Map<string, WorldEntity>();
  const seqs = new Map<string, number>();
  const listeners = new Set<(change: WorldChange) => void>();
  let config = physics;
  let nid = localPeerId === 0 ? 1 : 32768;
  // Like the real store: a change made inside a listener is reported after the current one.
  const queue: WorldChange[] = [];
  let busy = false;
  const notify = (change: WorldChange): void => {
    queue.push(change);
    if (busy) return;
    busy = true;
    for (let next = queue.shift(); next; next = queue.shift()) for (const l of [...listeners]) l(next);
    busy = false;
  };
  const setOwner = (entity: WorldEntity, owner: number): void => {
    const previous = entity.owner;
    entity.owner = owner;
    if (previous !== owner) notify({ kind: 'owner', entity, previous });
  };
  const patch = (entity: WorldEntity, change: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(change)) {
      if (key === 'linvel' || key === 'angvel') continue;
      if (value === null) delete (entity as unknown as Record<string, unknown>)[key];
      else (entity as unknown as Record<string, unknown>)[key] = structuredClone(value);
    }
  };
  const store: FakeStore = {
    emitted: [],
    localPeerId,
    get physics() {
      return config;
    },
    get size() {
      return byId.size;
    },
    entities: () => byId.values(),
    get: (id) => byId.get(id),
    getByNid: (n) => [...byId.values()].find((e) => e.nid === n),
    spawn(spec: EntitySpec) {
      const entity = structuredClone({
        pos: [0, 1, 0],
        rot: [0, 0, 0, 1],
        ...spec,
        id: spec.id ?? `e-${nid}`,
        nid: nid++,
        creator: localPeerId,
        owner: localPeerId,
      }) as WorldEntity;
      byId.set(entity.id, entity);
      notify({ kind: 'spawn', entity, remote: false });
      send({ type: 'world_spawn', entity: structuredClone(entity) });
      return entity;
    },
    update(id, change) {
      const entity = byId.get(id)!;
      patch(entity, change as Record<string, unknown>);
      notify({ kind: 'update', entity, patch: change, remote: false });
      send({ type: 'world_update', id, patch: change });
      return entity;
    },
    remove(id) {
      const entity = byId.get(id);
      if (!entity) return false;
      byId.delete(id);
      notify({ kind: 'remove', entity, remote: false });
      send({ type: 'world_remove', id });
      return true;
    },
    clear() {
      byId.clear();
      notify({ kind: 'reset', remote: false });
    },
    setPhysics(next) {
      config = next;
      notify({ kind: 'physics', physics: next, remote: false });
      send({ type: 'world_physics', physics: next });
    },
    claim(id) {
      const entity = byId.get(id);
      if (!entity) return false;
      const seq = (seqs.get(id) ?? 0) + 1;
      seqs.set(id, seq);
      setOwner(entity, localPeerId);
      send({ type: 'world_own', id, peer_id: localPeerId, seq });
      return true;
    },
    emit(event, forward = false) {
      store.emitted.push({ event, forward });
      notify({ kind: 'event', event, remote: false });
      if (forward) send({ type: 'world_event', event });
    },
    setPose(id, pos, rot) {
      const entity = byId.get(id);
      if (!entity) return;
      for (let i = 0; i < 3; i++) entity.pos[i] = pos[i];
      for (let i = 0; i < 4; i++) entity.rot[i] = rot[i];
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    peerOpened() {},
    peerClosed() {},
    handleMessage(input) {
      const msg = structuredClone(input) as FakeMessage;
      if (msg.type === 'world_spawn') {
        byId.set(msg.entity.id, msg.entity);
        notify({ kind: 'spawn', entity: msg.entity, remote: true });
      } else if (msg.type === 'world_update') {
        const entity = byId.get(msg.id)!;
        patch(entity, msg.patch as Record<string, unknown>);
        notify({ kind: 'update', entity, patch: msg.patch, remote: true });
      } else if (msg.type === 'world_remove') {
        const entity = byId.get(msg.id);
        byId.delete(msg.id);
        if (entity) notify({ kind: 'remove', entity, remote: true });
      } else if (msg.type === 'world_physics') {
        config = msg.physics;
        notify({ kind: 'physics', physics: msg.physics, remote: true });
      } else if (msg.type === 'world_own') {
        const entity = byId.get(msg.id);
        if (!entity || msg.seq < (seqs.get(msg.id) ?? 0)) return;
        seqs.set(msg.id, msg.seq);
        setOwner(entity, msg.peer_id);
      } else if (msg.type === 'world_event') {
        notify({ kind: 'event', event: msg.event, remote: true });
      }
    },
  };
  return store;
}

/** Stand-in for the binary codec: JSON in bytes. */
export function encodeFake(packet: BodyStatePacket): Uint8Array[] {
  return [new TextEncoder().encode(JSON.stringify(packet))];
}

export function decodeFake(bytes: Uint8Array): BodyStatePacket {
  return JSON.parse(new TextDecoder().decode(bytes)) as BodyStatePacket;
}
