/** What the Plugins window shows, built from the components of `src/ui/`. Pure: the host is behind the actions. */
import { Badge, Card, Label, Row, Text, Toggle, Window, type ButtonStyle, type UiContent, type UiElement } from '../ui/elements.ts';

export interface PluginView {
  id: string;
  name: string;
  about: string;
  /** `hung`: switched off by the page, since it hung in it. */
  state: 'loading' | 'on' | 'failed' | 'off' | 'hung';
  problem: string;
  /** Of all its files, in bytes. */
  size: number;
  files: number;
  /** The friend it came from; empty for one of this player's own. */
  from: string;
  /** How things stand with the friend, in words. */
  friend: string;
  /** Whether it can be shared, and was before; null when the friend has the same, or nothing can be shared. */
  share: 'first' | 'again' | null;
  /** So many ms of each frame go to the room the players are in; 0 when that is no trouble. */
  slowMs: number;
  rooms: Array<{ id: string; name: string; description: string; here: boolean }>;
}

export interface PluginsModel {
  note: string;
  plugins: PluginView[];
  /** The plugin whose removal is asked about. */
  removing: string | null;
}

export interface PluginsActions {
  addFile: () => void;
  addFolder: () => void;
  share: (id: string) => void;
  retry: (id: string) => void;
  setOn: (id: string, on: boolean) => void;
  askRemove: (id: string | null) => void;
  remove: (id: string) => void;
  go: (room: string) => void;
  portal: (room: string) => void;
}

const button = (label: string, key: string, press?: () => void, style: ButtonStyle = 'normal'): UiElement => ({ type: 'Button', label, style, key, ...(press ? { press } : {}) });

const STATE: Record<Exclude<PluginView['state'], 'on'>, string> = {
  loading: 'Loading…',
  failed: 'Not loaded',
  off: 'Off',
  hung: 'Switched off: the page stopped while this was starting',
};

const sizeOf = (bytes: number): string => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

function card(plugin: PluginView, removing: boolean, actions: PluginsActions): UiElement {
  const { id, state } = plugin;
  const on = state !== 'off' && state !== 'hung';
  const rooms = plugin.rooms.flatMap((room): UiElement[] => [
    Text(room.here ? `${room.name} (you are here)` : room.name, room.here ? 'good' : 'plain'),
    ...(room.description ? [Label(room.description)] : []),
    Row([
      button('Put a portal here', `portal:${room.id}`, room.here ? undefined : () => actions.portal(room.id), 'primary'),
      button('Go now', `go:${room.id}`, room.here ? undefined : () => actions.go(room.id)),
    ]),
  ]);
  const controls = removing
    ? [Text('Remove it from your lobby?', 'warn'), Row([button('Remove', `remove:${id}`, () => actions.remove(id), 'danger'), button('Keep', `keep:${id}`, () => actions.askRemove(null))])]
    : [
        Row([
          ...(state === 'failed' ? [button('Try again', `retry:${id}`, () => actions.retry(id))] : []),
          ...(plugin.share ? [button(plugin.share === 'first' ? 'Share with your friend' : 'Offer it again', `share:${id}`, () => actions.share(id))] : []),
          button('Remove…', `ask:${id}`, () => actions.askRemove(id)),
        ]),
      ];
  return Card(plugin.name, [
    ...(plugin.about ? [Text(plugin.about)] : []),
    ...(state === 'on' ? [] : [Badge(STATE[state], state === 'loading' ? 'accent' : 'warn')]),
    ...(plugin.problem ? [Text(plugin.problem, 'bad')] : []),
    ...(plugin.slowMs > 0 ? [Text(`Its room takes ${plugin.slowMs} ms of each frame, which can make VR stutter.`, 'warn')] : []),
    ...rooms,
    ...(plugin.friend ? [Text(plugin.friend, 'accent')] : []),
    { ...Toggle('On', on, (next) => actions.setOn(id, next)), key: `on:${id}` } as UiElement,
    ...controls,
    Label([sizeOf(plugin.size), plugin.files === 1 ? '1 file' : `${plugin.files} files`, ...(plugin.from ? [`from ${plugin.from}`] : [])].join(' · ')),
  ]);
}

export function pluginsContent(model: PluginsModel, actions: PluginsActions): UiContent {
  return {
    ...Window('Plugins', [
      ...(model.plugins.length === 0
        ? [Text('A plugin adds new places to your lobby. It is a file on your computer: a .zip, a folder, or a single .js. What you share, your friend is asked about, and gets from you.')]
        : model.plugins.map((plugin) => card(plugin, model.removing === plugin.id, actions))),
      Label('To change a plugin, add its newer file. A plugin runs in your lobby with all that the lobby can do: add only those you trust.'),
    ]),
    header: [
      Row([button('Add a file…', 'add-file', actions.addFile, 'primary'), button('Add a folder…', 'add-folder', actions.addFolder)]),
      Label('You pick it on your computer’s screen, not in the headset.'),
      ...(model.note ? [Text(model.note)] : []),
    ],
  };
}
