/**
 * What a plugin is and what it is given (docs/PLUGINS.md): the contract that plugins outside this repository are
 * written against. Version 1. It only grows: a field or a function may be added, and none changes its meaning or goes.
 */
import type * as THREE from 'three';
import type { ControllerControl, ControllerState } from '../scene/controllers.ts';

export const PLUGIN_API_VERSION = 1;

/** The default export of a plugin's script. */
export interface PluginModule {
  apiVersion: 1;
  /** `^[a-z0-9][a-z0-9_-]{0,39}$`, unique among the plugins of a lobby. */
  id: string;
  /** What the players call it; at most 60 characters. */
  name: string;
  description?: string;
  activate(ctx: PluginContext): void | Promise<void>;
  /** It is switched off, removed, or replaced by a newer copy. */
  deactivate?(): void;
}

export interface PluginContext {
  readonly plugin: { readonly id: string; readonly name: string };
  /**
   * Of the plugin's script. What lies beside it is found with `asset`, or from the script itself with
   * `new URL('./x', ctx.url).href`; nothing else can read this address.
   */
  readonly url: string;
  /** The address of a file by its path from the script, for `fetch`, `src` and the like. Throws where there is none. */
  asset(path: string): string;
  /** The page's own three.js: a plugin brings none. */
  readonly THREE: typeof THREE;
  readonly rooms: PluginRooms;
  readonly media: PluginMedia;
  readonly net: PluginNet;
  /** Kept in this browser, for this plugin alone. */
  readonly storage: {
    get(key: string): string | null;
    set(key: string, value: string): void;
    remove(key: string): void;
  };
  readonly audio: {
    /** The room's one audio context, running. */
    context(): Promise<AudioContext>;
  };
  log(...what: unknown[]): void;
}

export type SpawnedPortal = { ok: true; id: string } | { ok: false; reason: string };

export interface PluginRooms {
  /** Throws where the room cannot be: a name with nothing to make an id of, no `mount`, or another plugin's room. */
  register(spec: PluginRoomSpec): { id: string; name: string };
  /** The room the players are in: `lobby`, or a room's id. */
  current(): string;
  /** Takes both players to one of this plugin's rooms. */
  go(roomId: string): Promise<void>;
  /** Puts a portal to one of this plugin's rooms into the room the players are in. */
  spawnPortal(roomId: string, at?: readonly [number, number, number]): SpawnedPortal;
}

export interface PluginRoomSpec {
  name: string;
  description?: string;
  /** Where a portal to it stands, on the floor. */
  portalAt?: readonly [number, number, number];
  /** Of the portal's ring, `#rrggbb`. */
  color?: string;
  environment: PluginEnvironment;
}

/** What stands in the room in place of the lobby's own surroundings. */
export interface PluginEnvironment {
  /** The players have come: builds into `env.root`. They see it once this is done. */
  mount(env: PluginEnvironmentContext): void | Promise<void>;
  /** Once a frame while the players are here. Time spent here is taken from the headset's frame. */
  update?(dtSec: number, timeMs: number): void;
  /** The players left. `env.root` is emptied and what hangs in it is disposed of by the page. */
  unmount?(): void;
  /** What can be pointed at and pressed; it may be set as late as in `mount`. */
  interactable?: PluginInteractable | null;
}

export type PointerSource = 'left' | 'right' | 'flat';

/** Pointing and pressing. `aim` is asked each frame for each pointer. */
export interface PluginInteractable {
  /** How far along the ray it is hit, or null. */
  aim(source: PointerSource, origin: THREE.Vector3, direction: THREE.Vector3): number | null;
  /** The trigger or the mouse button went down; true when it was used. */
  press(source: PointerSource): boolean;
  release?(source: PointerSource): void;
  clearAim?(source: PointerSource): void;
  releaseAll?(): void;
  setLocalHand?(hand: 'left' | 'right', position: THREE.Vector3 | null, quaternion: THREE.Quaternion | null): void;
  isHolding?(source: PointerSource): boolean;
}

export type { ControllerControl, ControllerState } from '../scene/controllers.ts';

/** The VR controllers, for a room that is played with them. */
export interface PluginControllers {
  /** As of this frame. Null outside VR, and for a hand without a controller. */
  read(hand: 'left' | 'right'): ControllerState | null;
  /**
   * Takes exactly these from the lobby until the next call or until the players leave: a taken stick no longer walks or
   * turns, a taken `lower` no longer talks to an agent, and a taken trigger no longer points and presses. `take()` gives
   * all back. Leave the player a trigger to press with. A hand at the wrist menu reads as not pressing anything.
   */
  take(left?: readonly ControllerControl[], right?: readonly ControllerControl[]): void;
}

export interface PluginEnvironmentContext {
  readonly THREE: typeof THREE;
  /** In the room's own metres: the floor is y = 0, the players start near x = ±0.62, z = 1.95 and look towards -z. */
  readonly root: THREE.Group;
  readonly room: { readonly id: string; readonly name: string };
  /** This player's head: copies, to keep. */
  head(): { position: THREE.Vector3; forward: THREE.Vector3 };
  /** Since 2027-01-02: a plugin that is also to run in an older lobby looks whether it is there. */
  readonly controllers: PluginControllers;
  /** As `ctx.asset`. */
  asset(path: string): string;
  loadTexture(path: string): Promise<THREE.Texture>;
  loadGLB(path: string): Promise<THREE.Group>;
}

export interface PluginCanvasScreen {
  /** The same key again replaces the screen. */
  key: string;
  canvas: HTMLCanvasElement;
  /** Its width; the height follows from the canvas. */
  widthM: number;
  /** Of its middle. */
  position: readonly [number, number, number];
  /** Radians; 0 faces +z, towards the players. */
  yaw?: number;
  pitch?: number;
  label?: string;
  /** The most the friend's picture changes in a second: 30 unless it says otherwise, at most 60. */
  fps?: number;
}

export interface PluginScreenHandle {
  key: string;
  /** The canvas was painted. */
  changed(): void;
  remove(): void;
}

export interface PluginMedia {
  /**
   * Shows a canvas in the room, to the friend as video. Null on the guest's page (one page shows it to both), while
   * the players are in none of this plugin's rooms, and where a canvas cannot be captured.
   */
  shareCanvas(screen: PluginCanvasScreen): PluginScreenHandle | null;
  unshareCanvas(key: string): void;
}

export interface PluginNet {
  /** The friend's page is connected. */
  connected(): boolean;
  /** 0 for the host, 1 for the guest. */
  self(): number;
  /**
   * To this plugin's copy on the friend's page: JSON of at most 16,000 characters. False when it was not sent: no
   * friend, too long, or too much is waiting already.
   */
  send(data: unknown): boolean;
  /** `from`: 0 or 1, as in `self`. Returns how to stop hearing. */
  onMessage(fn: (data: unknown, from: number) => void): () => void;
  /**
   * Told `true` when this plugin's copy on the friend's page has started and hears what is sent, which is when to tell
   * it how things stand, and `false` when it has gone. At once with `true` when it is there already.
   */
  onPeer(fn: (here: boolean) => void): () => void;
}
