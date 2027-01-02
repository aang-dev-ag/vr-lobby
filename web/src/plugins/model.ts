/** Addresses, and what a plugin's file and its rooms have to be. Pure: nothing is fetched or run here. */
import { isObject } from '../shared/json.ts';
import { LOBBY, cleanRoomName, roomIdOf } from '../world/rooms/roomIds.ts';
import { PLUGIN_API_VERSION, type PluginModule, type PluginRoomSpec } from './api.ts';

export const MAX_PLUGINS = 24;
export const MAX_PLUGIN_ROOMS = 64;
export const MAX_ADDRESS_CHARS = 2000;
const MAX_NAME_CHARS = 60;
const PLUGIN_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const DEFAULT_PORTAL_AT: readonly [number, number, number] = [2.6, 0, 0.8];

/** An address on the computer this page runs on, which means another computer on the friend's. */
export function isLocalAddress(url: string): boolean {
  const { hostname } = new URL(url);
  return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

/** GitHub's page about a file is not the file, and is what a player copies. */
function fileOnGitHub(url: URL): URL {
  const [, owner, repo, kind, ...rest] = url.pathname.split('/');
  if (url.hostname !== 'github.com' || (kind !== 'blob' && kind !== 'raw') || rest.length < 2) return url;
  return new URL(`https://raw.githubusercontent.com/${owner}/${repo}/${rest.join('/')}`);
}

/** The one way an address is written down. Throws with words for the player. */
export function readAddress(typed: string): string {
  const text = typed.trim();
  if (text === '') throw new Error('Type or paste the address of a plugin first.');
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new Error('That is not a web address.');
  }
  url = fileOnGitHub(url);
  url.hash = '';
  if (url.username || url.password) throw new Error('An address with a name or password in it would be shown to your friend.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalAddress(url.href))) {
    throw new Error('The address has to start with https:// (http:// only for this computer).');
  }
  if (url.href.length > MAX_ADDRESS_CHARS) throw new Error('That address is too long.');
  return url.href;
}

/** What a plugin is called until it has said so itself. */
export function fileNameOf(url: string): string {
  const { pathname, hostname } = new URL(url);
  return pathname.split('/').filter((part) => part !== '').at(-1) ?? hostname;
}

const line = (value: unknown, max: number): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** What `import()` gave of a plugin's file. Throws with what is wrong, for who wrote it. */
export function parsePluginModule(loaded: unknown): PluginModule {
  const made = isObject(loaded) ? loaded.default : undefined;
  if (!isObject(made)) throw new Error('the file has no default export, so it is no plugin');
  if (made.apiVersion !== PLUGIN_API_VERSION) throw new Error(`it is made for version ${String(made.apiVersion)} of the plugin interface, and this lobby has version ${PLUGIN_API_VERSION}`);
  if (typeof made.id !== 'string' || !PLUGIN_ID.test(made.id)) throw new Error('its id has to be lower-case letters, digits, - and _');
  if (line(made.name, MAX_NAME_CHARS) === '') throw new Error('it has no name');
  if (typeof made.activate !== 'function') throw new Error('it has no activate()');
  return made as unknown as PluginModule;
}

export const nameOfPlugin = (module: PluginModule): string => line(module.name, MAX_NAME_CHARS);
export const aboutPlugin = (module: PluginModule): string => line(module.description, 200);

/** A room of a plugin, as the page holds it. */
export interface PluginRoom {
  id: string;
  name: string;
  description: string;
  portalAt: readonly [number, number, number];
  color: string | undefined;
  spec: PluginRoomSpec;
}

export const isPoint = (value: unknown): value is readonly [number, number, number] =>
  Array.isArray(value) && value.length === 3 && value.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 30);

export function parseRoom(spec: PluginRoomSpec): PluginRoom {
  const id = typeof spec?.name === 'string' ? roomIdOf(spec.name) : null;
  if (id === null) throw new Error('a room needs a name with a letter or digit in it');
  if (id === LOBBY) throw new Error('the lobby is no plugin\'s room');
  if (typeof spec.environment?.mount !== 'function') throw new Error(`the room "${spec.name}" has no environment.mount()`);
  return {
    id,
    name: cleanRoomName(spec.name, id),
    description: line(spec.description, 200),
    portalAt: isPoint(spec.portalAt) ? spec.portalAt : DEFAULT_PORTAL_AT,
    color: typeof spec.color === 'string' ? spec.color : undefined,
    spec,
  };
}
