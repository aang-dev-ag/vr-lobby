/**
 * The objects that the players and their agents build in the room, as this page has them (docs/AGENT-WORLD.md): the
 * store both pages agree on, its picture, its physics, its sounds and files, and what this browser keeps of it.
 *
 * Which peer this side is decides the ids and owners of what is made here. So where that changes, another world is
 * made and the room is carried over; `store`, `view` and the others are always those of the world there is now.
 */
import type { WebRTCPeer } from '../net/webrtcPeer.ts';
import type { Session } from '../app/feature.ts';
import type { LobbyScene } from '../scene/lobbyScene.ts';
import { enterRoom } from '../shared/roomNow.ts';
import { createKeeping, type KeepingPage } from '../sync/keeping.ts';
import { element } from '../ui/dom.ts';
import { createAssetCache, indexedDbStorage, type AssetMeta } from './assets/assetCache.ts';
import type { WorldSoundsSnapshot } from './assets/worldSounds.ts';
import { listPhysicsEngines } from './physics/registry.ts';
import { encodeBodyStatePackets } from './stateCodec.ts';
import { DEFAULT_PHYSICS, type EntitySpec, type WorldChange, type WorldStore } from './types.ts';
import { WorldInteract } from './worldInteract.ts';
import { createWorldMedia, type WorldMedia } from './worldMedia.ts';
import { createWorldRuntime, type WorldRuntime, type WorldRuntimeSnapshot, type WorldRuntimeStatus } from './worldRuntime.ts';
import { announceEngines, createWorldStore, peerEngines, restoreWorld, snapshotWorld, type WorldSnapshot } from './worldStore.ts';
import { WorldView } from './worldView.ts';

/** A request is about what the mouse rested on at most this long before the player went to type it. */
const POINTED_WITHIN_MS = 10_000;

/** One world: everything that depends on which peer this side is. */
export interface World {
  store: WorldStore;
  view: WorldView;
  runtime: WorldRuntime;
  interact: WorldInteract;
  media: WorldMedia;
}

export interface WorldHandoff {
  store: WorldSnapshot;
  runtime: WorldRuntimeSnapshot;
  /** The player has been told that the friend added things. */
  friendAdded: boolean;
}

/** The files of the built things; the bytes themselves are in IndexedDB. */
export interface WorldAssetsHandoff {
  uploaded: string[];
  /** Those that could not be saved there. */
  unsaved: Array<{ meta: AssetMeta; bytes: Uint8Array }>;
  /** What the friend is waiting for. */
  serving: string[];
  sounds: WorldSoundsSnapshot;
}

export interface BuiltWorldDeps {
  session: Session;
  peer: () => WebRTCPeer | null;
  stage: LobbyScene;
  audio: () => AudioContext | null;
  /** Where things that can be moved stand (place/room.ts). */
  room: KeepingPage['room'] & { arranger: { releaseAll(): void }; watch(store: WorldStore, peerId: number): void };
  personas: KeepingPage['personas'];
  /** The build before this one handed over while the friend was there. */
  joined: boolean;
  /** It handed over a channel on which the friend had already said what their world is. */
  channelWasOpen: boolean;
  /** The player took this thing. */
  grabbed: (id: string) => void;
  /** The friend's side put this thing into the room, the first of this session. */
  friendAdded: (id: string) => void;
  /** This build has handed over, so the page's lines are another's. */
  gone: () => boolean;
}

export type BuiltWorld = ReturnType<typeof createBuiltWorld>;

export function createBuiltWorld(deps: BuiltWorldDeps, handed: { world: WorldHandoff | undefined; assets: WorldAssetsHandoff | undefined } | null) {
  const { session, stage, room } = deps;
  const worldLine = element<HTMLSpanElement>('ai-world');
  const assetsLine = element<HTMLSpanElement>('ai-assets');
  const clearButton = element<HTMLButtonElement>('btn-ai-clear');

  let engineStatus: WorldRuntimeStatus = { state: 'loading', engine: '' };
  /** Told once per session: status messages are for news, and an agent may add things all evening. */
  let friendAdded = handed?.world?.friendAdded ?? false;
  /** Set when the previous build's world could not be taken over although the friend has one. */
  let lost = false;
  /** Engines that are registered but would not load here (a failed download, say). */
  const failedEngines = new Set<string>();
  const availableEngines = (): string[] => listPhysicsEngines().filter((engine) => !failedEngines.has(engine));

  // Models, textures and sounds that entities refer to by hash (world/assets/).
  const cache = createAssetCache({ storage: () => indexedDbStorage(), pinned: () => keeping.assets() });
  cache.adopt(handed?.assets?.unsaved ?? []);
  for (const hash of handed?.assets?.uploaded ?? []) cache.uploaded.add(hash);

  const keeping = createKeeping({
    stage,
    send: (chunk) => session.send(chunk),
    isHost: () => session.isHost,
    world: () => world.store,
    joined: deps.joined,
    room,
    personas: deps.personas,
  });
  // A page comes back to the room it was left in, before anything that stands in a room is made.
  enterRoom(keeping.room());
  // Its callbacks already run while it is being made, so it cannot be declared by its first value.
  let world!: World;
  world = resume();

  function renderAssets(): void {
    if (deps.gone() || !(world as World | undefined)) return;
    const { count, bytes, pending } = world.media.assets.summary();
    assetsLine.classList.toggle('hidden', count === 0);
    const size = bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    assetsLine.textContent = `${count} asset${count === 1 ? '' : 's'}, ${size}${pending ? ` (${pending} not here yet)` : ''}`;
  }

  function render(): void {
    if (deps.gone()) return;
    const count = (world as World | undefined)?.store.size ?? 0;
    const { engine, state } = engineStatus;
    const note =
      state === 'ready' ? '' : state === 'loading' ? ' (loading…)' : ' (not available on this PC, so nothing is simulated here)';
    worldLine.textContent = `${count} object${count === 1 ? '' : 's'} in the room · physics: ${engine || DEFAULT_PHYSICS.engine}${note}`;
    clearButton.disabled = count === 0;
  }

  function create(): World {
    const peerId = session.localPeerId;
    const store = createWorldStore({
      localPeerId: peerId,
      engines: availableEngines,
      send: (msg) => deps.peer()?.sendWorld(msg),
      joinEvents: () => media.sounds.joinEvents(),
    });
    const media: WorldMedia = createWorldMedia({
      store,
      positionOf: (id) => view.objectFor(id)?.position ?? null,
      cache,
      peer: deps.peer,
      graphics: stage.graphics,
      audio: deps.audio,
      changed: renderAssets,
    });
    const view: WorldView = new WorldView({ store, profile: stage.graphics, assets: media.visuals });
    stage.scene.add(view.group);
    const runtime = createWorldRuntime({
      store,
      localPeerId: peerId,
      view,
      encodeStates: (packet) => encodeBodyStatePackets(packet.peer_id, packet.seq, packet.bodies),
      sendState: (bytes) => deps.peer()?.sendWorldState(bytes),
      // A friend without a world is sent nothing.
      canSend: () => peerEngines(store) !== null,
      peerEngines: () => peerEngines(store),
      status: (status) => engineChanged(store, status),
    });
    const interact = new WorldInteract({ store, runtime, view, onGrab: deps.grabbed });
    store.subscribe(changed);
    room.watch(store, peerId);
    keeping.attach(store);
    return { store, view, runtime, interact, media };
  }

  function engineChanged(store: WorldStore, status: WorldRuntimeStatus): void {
    engineStatus = status;
    render();
    // The friend's side simulates what this one cannot, and hands it back if the engine loads later.
    const failed = status.state === 'unavailable';
    if (status.state !== 'loading' && failedEngines.has(status.engine) !== failed) {
      if (failed) failedEngines.add(status.engine);
      else failedEngines.delete(status.engine);
      announceEngines(store);
    }
    if (status.state === 'unavailable') {
      console.warn(`[world] Physics engine "${status.engine}" is not available here:`, status.message);
    }
  }

  function changed(change: WorldChange): void {
    if (change.kind === 'owner' || change.kind === 'update' || change.kind === 'event') return;
    render();
    // What the friend's side sends on joining may include things this player made earlier.
    if (change.kind === 'spawn' && change.remote && change.entity.creator !== session.localPeerId && !friendAdded) {
      friendAdded = true;
      deps.friendAdded(change.entity.id);
    }
  }

  function takeDown(old: World): void {
    old.runtime.dispose();
    old.view.dispose();
    old.media.dispose();
  }

  /** The world of the build before this one, or an empty one. */
  function resume(): World {
    const saved = handed?.world;
    const next = create();
    if (saved) {
      try {
        restoreWorld(next.store, saved.store);
        next.runtime.restore(saved.runtime);
        return next;
      } catch (err) {
        console.error('[vr-lobby] Could not take over the world; starting with an empty one:', err);
        takeDown(next);
      }
    }
    // The hello went out on the old channel, and nobody says it twice: only a new connection syncs.
    lost = deps.channelWasOpen;
    // Nothing was handed over: what this browser saved comes back.
    const fresh = saved ? create() : next;
    keeping.restore();
    return fresh;
  }

  return {
    get store() {
      return world.store;
    },
    get view() {
      return world.view;
    },
    get runtime() {
      return world.runtime;
    },
    get interact() {
      return world.interact;
    },
    get media() {
      return world.media;
    },
    keeping,
    cache,
    /** The build before this one had a world that could not be taken over. */
    get lost() {
      return lost;
    },
    get engineState() {
      return engineStatus.state;
    },
    /** The player has one of the things in a hand, or on the mouse. */
    get holding(): boolean {
      return (['left', 'right', 'flat'] as const).some((source) => world.interact.isHolding(source));
    },
    /** What the player means by "this": held or pointed at now, or rested on shortly before they turned aside at `asideSinceMs`. */
    pointedAt(asideSinceMs: number): string | null {
      const { interact } = world;
      return (
        interact.focus('right') ??
        interact.focus('left') ??
        interact.focus('flat') ??
        interact.recentlyPointedAt(asideSinceMs - POINTED_WITHIN_MS)
      );
    },
    render,
    /** The lobby is closed: the next friend's first thing is news again. */
    forgetFriend(): void {
      friendAdded = false;
    },

    /**
     * Carries what is in the room over to a world made for the peer this side is now. `between` is called once all
     * of it has been noted down and before the old world goes: what runs in that world has to stop there.
     */
    rebuild(between: () => void): void {
      const old = world;
      room.arranger.releaseAll();
      old.interact.releaseAll();
      const entities = [...old.store.entities()];
      const { physics } = old.store;
      const motion = old.runtime.snapshot();
      const sounds = old.media.sounds.snapshot();
      between();
      takeDown(old);
      world = create();
      try {
        world.store.setPhysics(physics);
      } catch (err) {
        console.warn('[world] Kept the default physics:', err);
      }
      for (const { nid: _nid, creator: _creator, owner: _owner, ...spec } of entities) {
        try {
          world.store.spawn(structuredClone(spec) as EntitySpec);
        } catch (err) {
          console.warn(`[world] Could not carry over "${spec.id}":`, err);
        }
      }
      world.runtime.restore(motion);
      world.media.sounds.restore(sounds);
    },

    handOver(): WorldHandoff {
      return { store: snapshotWorld(world.store), runtime: world.runtime.snapshot(), friendAdded };
    },
    /** Apart from `handOver`, because rule sets and agents that stop in between may still change a sound. */
    handOverAssets(): WorldAssetsHandoff {
      return {
        uploaded: [...cache.uploaded],
        unsaved: cache.unsaved(),
        serving: world.media.assets.serving(),
        sounds: world.media.sounds.snapshot(),
      };
    },
    dispose(): void {
      takeDown(world);
    },
  };
}
