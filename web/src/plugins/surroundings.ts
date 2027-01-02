/**
 * The surroundings of the room the players are in, where a plugin gives it some: they stand in place of the lobby's
 * own (its sky, floor, lights, desk and boards). One that fails leaves the lobby's in place, so that there is always a
 * room to stand in, and nothing a plugin throws reaches the frame that draws the room.
 */
import * as THREE from 'three';
import type { SceneInteractable } from '../scene/types.ts';
import type { PluginControllers, PluginEnvironmentContext, PluginInteractable, PointerSource } from './api.ts';
import type { OpenFiles } from './code.ts';
import type { PluginRoom } from './model.ts';

export interface SurroundingsPage {
  scene: THREE.Object3D;
  /** What is the lobby's own. */
  lobby: THREE.Object3D;
  head(): { pos: THREE.Vector3; forward: THREE.Vector3 };
  controllers: PluginControllers;
  /** They came or went. */
  changed(): void;
  /** For the player: what does not work, and why. */
  failed(room: PluginRoom, what: string, err: unknown): void;
}

interface Standing {
  room: PluginRoom;
  root: THREE.Group;
  /** `mount` is done, and they are seen. */
  shown: boolean;
  /** `update` or the pointers threw: they stand still from then on. */
  broken: boolean;
}

const isResource = (value: unknown): value is { dispose(): void } => value instanceof THREE.Texture || value instanceof THREE.Material || value instanceof THREE.BufferGeometry;

/** Frees what the GPU holds of `root`. Three.js uploads again whatever of it is still used elsewhere. */
export function disposeTree(root: THREE.Object3D): void {
  const all = new Set<{ dispose(): void }>();
  root.traverse((object) => {
    const { geometry, material } = object as THREE.Mesh;
    if (isResource(geometry)) all.add(geometry);
    for (const one of [material].flat()) {
      if (!isResource(one)) continue;
      all.add(one);
      for (const value of Object.values(one)) if (isResource(value)) all.add(value);
    }
    if ((object as THREE.Light).isLight) (object as THREE.Light).dispose();
  });
  for (const one of all) one.dispose();
  root.clear();
}

export function createSurroundings(page: SurroundingsPage) {
  let now: Standing | null = null;
  /** Milliseconds `update` takes of a frame, evened out. */
  let cost = 0;

  const contextFor = (room: PluginRoom, root: THREE.Group, files: OpenFiles): PluginEnvironmentContext => {
    const { asset } = files;
    const here = (): boolean => now?.root === root && !now.broken;
    return {
      THREE,
      root,
      room: { id: room.id, name: room.name },
      head: () => {
        const { pos, forward } = page.head();
        return { position: pos.clone(), forward: forward.clone() };
      },
      controllers: {
        read: (hand) => (here() ? page.controllers.read(hand) : null),
        take: (left, right) => {
          if (here()) page.controllers.take(left, right);
        },
      },
      asset,
      async loadTexture(path) {
        const texture = await new THREE.TextureLoader().loadAsync(asset(path));
        texture.colorSpace = THREE.SRGBColorSpace;
        return texture;
      },
      async loadGLB(path) {
        const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
        // A .gltf names its buffers and pictures by where they lie beside it.
        const manager = new THREE.LoadingManager();
        manager.setURLModifier(files.resolve);
        return (await new GLTFLoader(manager).setResourcePath(files.beside(path)).loadAsync(asset(path))).scene;
      },
    };
  };

  const broke = (standing: Standing, what: string, err: unknown): void => {
    if (standing.broken) return;
    standing.broken = true;
    page.controllers.take();
    page.failed(standing.room, what, err);
  };

  /** Takes them out of the room; the lobby's own are back. */
  const clear = (): void => {
    if (!now) return;
    const { room, root } = now;
    now = null;
    cost = 0;
    page.lobby.visible = true;
    page.controllers.take();
    try {
      room.spec.environment.unmount?.();
    } catch (err) {
      console.error(`[plugins] leaving "${room.name}":`, err);
    }
    root.removeFromParent();
    disposeTree(root);
    page.changed();
  };

  const target = (): { standing: Standing; of: PluginInteractable } | null => {
    const of = now?.shown && !now.broken ? now.room.spec.environment.interactable : null;
    return of ? { standing: now!, of } : null;
  };
  /** Asks what the plugin made to be pointed at; `none` where there is nothing, or it throws. */
  const ask = <T>(none: T, run: (of: PluginInteractable) => T): T => {
    const found = target();
    if (!found) return none;
    try {
      return run(found.of);
    } catch (err) {
      broke(found.standing, 'what can be pressed in it', err);
      return none;
    }
  };

  const interactable: SceneInteractable = {
    aim: (source: PointerSource, origin, direction) =>
      ask(null, (of) => {
        const distance = of.aim(source, origin, direction);
        return typeof distance === 'number' && Number.isFinite(distance) ? distance : null;
      }),
    press: (source) => ask(false, (of) => of.press(source) === true),
    release: (source) => ask(undefined, (of) => of.release?.(source)),
    clearAim: (source) => ask(undefined, (of) => of.clearAim?.(source)),
    releaseAll: () => ask(undefined, (of) => of.releaseAll?.()),
    setLocalHand: (hand, position, quaternion) => ask(undefined, (of) => of.setLocalHand?.(hand, position, quaternion)),
    isHolding: (source) => ask(false, (of) => of.isHolding?.(source) === true),
  };

  return {
    interactable,
    /** The room whose surroundings these are; they may still be on their way. */
    get room(): PluginRoom | null {
      return now?.room ?? null;
    },
    get shown(): boolean {
      return now?.shown ?? false;
    },
    /** What the plugin puts into the room itself: its screens (screens.ts) hang here too. */
    get root(): THREE.Group | null {
      return now?.root ?? null;
    },
    get costMs(): number {
      return cost;
    },
    /** Resolves when they stand, or when it is settled that they do not. */
    async enter(room: PluginRoom, files: OpenFiles): Promise<void> {
      clear();
      const root = new THREE.Group();
      root.name = `plugin-room:${room.id}`;
      root.visible = false;
      // Walls are not in the way of a window that opens (scene/openSpot.ts).
      root.userData.passing = true;
      const standing: Standing = { room, root, shown: false, broken: false };
      now = standing;
      page.scene.add(root);
      try {
        await room.spec.environment.mount(contextFor(room, root, files));
      } catch (err) {
        if (now !== standing) return;
        clear();
        page.failed(room, 'its surroundings', err);
        return;
      }
      if (now !== standing) {
        // The players were gone before it was done: what it still put there goes too.
        disposeTree(root);
        return;
      }
      standing.shown = true;
      root.visible = true;
      page.lobby.visible = false;
      page.changed();
    },
    clear,
    update(dtSec: number, timeMs: number): void {
      const standing = now;
      if (!standing?.shown || standing.broken) return;
      const { environment } = standing.room.spec;
      if (!environment.update) return;
      const from = performance.now();
      try {
        environment.update(dtSec, timeMs);
      } catch (err) {
        broke(standing, 'what moves in it', err);
      }
      cost += (performance.now() - from - cost) * 0.02;
    },
  };
}

export type Surroundings = ReturnType<typeof createSurroundings>;
