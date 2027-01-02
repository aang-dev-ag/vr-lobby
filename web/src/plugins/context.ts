/** What one plugin is handed as `ctx` (api.ts), and how all of it is taken back when the plugin goes. */
import * as THREE from 'three';
import type { Keys } from '../store/kept.ts';
import type { OpenFiles } from './code.ts';
import type { PluginContext, PluginRoomSpec, SpawnedPortal } from './api.ts';
import type { Exchange } from './exchange.ts';
import { parseRoom, type PluginRoom } from './model.ts';
import type { PluginScreens } from './screens.ts';

export interface ContextPage {
  session: { readonly connected: boolean; readonly localPeerId: number; readonly remotePeerId: number };
  exchange: Exchange;
  screens: PluginScreens;
  keys: Keys;
  audio: () => Promise<AudioContext>;
  currentRoom: () => string;
  /** Throws where this plugin cannot have the room. */
  addRoom: (room: PluginRoom) => void;
  /** One of this plugin's; throws for another. */
  ownRoom: (id: string) => PluginRoom;
  go: (room: PluginRoom) => Promise<void>;
  spawnPortal: (room: PluginRoom, at?: readonly [number, number, number]) => SpawnedPortal;
  /** The players are in one of this plugin's rooms. */
  inside: () => boolean;
}

export function createContext(page: ContextPage, plugin: { id: string; name: string; hash: string }, files: OpenFiles) {
  const line = page.exchange.open(plugin.id, plugin.hash);
  let closed = false;
  const key = (name: string): string => `vr-lobby.plugin.${plugin.id}.${name}`;
  /** A plugin that was taken away may still have a timer running: nothing it does then counts. */
  const open = (): void => {
    if (closed) throw new Error(`the plugin "${plugin.id}" is not loaded any more`);
  };
  const ctx: PluginContext = {
    plugin: Object.freeze({ id: plugin.id, name: plugin.name }),
    url: files.url,
    asset: files.asset,
    THREE,
    rooms: {
      register(spec: PluginRoomSpec) {
        open();
        const room = parseRoom(spec);
        page.addRoom(room);
        return { id: room.id, name: room.name };
      },
      current: page.currentRoom,
      async go(id) {
        open();
        await page.go(page.ownRoom(id));
      },
      spawnPortal(id, at) {
        open();
        return page.spawnPortal(page.ownRoom(id), at);
      },
    },
    media: {
      shareCanvas(screen) {
        // One page shows it to both, and the host's is the one: else two copies of a plugin would show two.
        const guest = page.session.connected && page.session.localPeerId !== 0;
        return closed || guest || !page.inside() ? null : page.screens.share(plugin.id, screen);
      },
      unshareCanvas(name) {
        if (!closed && page.inside()) page.screens.remove(name);
      },
    },
    net: {
      connected: () => page.session.connected,
      self: () => page.session.localPeerId,
      send: (data) => !closed && page.session.connected && line.say(data),
      onMessage: (fn) => line.onMessage((data) => fn(data, page.session.remotePeerId)),
      onPeer: (fn) => line.onPeer(fn),
    },
    storage: {
      get: (name) => page.keys.getItem(key(name)),
      set: (name, value) => page.keys.setItem(key(name), String(value)),
      remove: (name) => page.keys.removeItem(key(name)),
    },
    audio: { context: page.audio },
    log: (...what) => console.info(`[plugin:${plugin.id}]`, ...what),
  };
  return {
    ctx,
    started: line.started,
    close(): void {
      closed = true;
      line.close();
    },
  };
}

export type OpenContext = ReturnType<typeof createContext>;
