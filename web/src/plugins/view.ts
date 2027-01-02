/** What the Plugins window shows, built from the components of `src/ui/`. Pure: the host is behind the actions. */
import { Badge, Card, Field, Label, Row, Text, Toggle, Window, type ButtonStyle, type FieldOptions, type UiContent, type UiElement } from '../ui/elements.ts';

export interface PluginView {
  url: string;
  name: string;
  about: string;
  /** `hung`: switched off by the page, since it hung in it. */
  state: 'asking' | 'loading' | 'on' | 'failed' | 'off' | 'hung';
  problem: string;
  /** The friend added it, or a newer file of it, and this player has not said yet whether that runs here. */
  asks: 'new' | 'update' | null;
  /** The friend's name. */
  friend: string;
  /** Its file is on this computer. */
  local: boolean;
  /** So many ms of each frame go to the room the players are in; 0 when that is no trouble. */
  slowMs: number;
  rooms: Array<{ id: string; name: string; description: string; here: boolean }>;
}

export interface PluginsModel {
  note: string;
  plugins: PluginView[];
  address: string;
  typing: boolean;
  selection: readonly [number, number] | null;
  /** The plugin whose removal is asked about. */
  removing: string | null;
}

export interface PluginsActions {
  type: (selection?: readonly [number, number]) => void;
  clear: () => void;
  done: () => void;
  add: () => void;
  update: (url: string) => void;
  setOn: (url: string, on: boolean) => void;
  askRemove: (url: string | null) => void;
  remove: (url: string) => void;
  go: (room: string) => void;
  portal: (room: string) => void;
}

const button = (label: string, key: string, press?: () => void, style: ButtonStyle = 'normal'): UiElement => ({ type: 'Button', label, style, key, ...(press ? { press } : {}) });

const STATE: Record<Exclude<PluginView['state'], 'on'>, string> = {
  asking: 'Waits for you',
  loading: 'Loading…',
  failed: 'Not loaded',
  off: 'Off on your computer',
  hung: 'Switched off: the page stopped while this was starting',
};

function card(plugin: PluginView, removing: boolean, actions: PluginsActions): UiElement {
  const { url, state } = plugin;
  const on = state !== 'off' && state !== 'hung' && state !== 'asking';
  const rooms = plugin.rooms.flatMap((room): UiElement[] => [
    Text(room.here ? `${room.name} (you are here)` : room.name, room.here ? 'good' : 'plain'),
    ...(room.description ? [Label(room.description)] : []),
    Row([
      button('Put a portal here', `portal:${room.id}`, room.here ? undefined : () => actions.portal(room.id), 'primary'),
      button('Go now', `go:${room.id}`, room.here ? undefined : () => actions.go(room.id)),
    ]),
  ]);
  const controls = removing
    ? [
        Text(plugin.local ? 'Remove it?' : 'Remove it, for both of you?', 'warn'),
        Row([button('Remove', `remove:${url}`, () => actions.remove(url), 'danger'), button('Keep', `keep:${url}`, () => actions.askRemove(null))]),
      ]
    : [Row([button(plugin.state === 'failed' ? 'Try again' : plugin.local ? 'Load again' : 'Update', `update:${url}`, on ? () => actions.update(url) : undefined), button('Remove…', `ask:${url}`, () => actions.askRemove(url))])];
  const question = plugin.asks
    ? [
        Text(
          plugin.asks === 'new'
            ? `${plugin.friend || 'Your friend'} added this. It can do all that your lobby can, also on this computer through your bridge. Run it here?`
            : `${plugin.friend || 'Your friend'} updated this. Run the newer file here? Until then the one you have goes on.`,
          'warn',
        ),
        Row([button('Run it', `allow:${url}`, () => actions.setOn(url, true), 'primary'), button(plugin.asks === 'new' ? 'Not on my computer' : 'Switch it off', `refuse:${url}`, () => actions.setOn(url, false))]),
      ]
    : [];
  return Card(plugin.name, [
    ...question,
    ...(plugin.about ? [Text(plugin.about)] : []),
    ...(state === 'on' ? [] : [Badge(STATE[state], state === 'loading' ? 'accent' : 'warn')]),
    ...(plugin.problem ? [Text(plugin.problem, 'bad')] : []),
    ...(plugin.slowMs > 0 ? [Text(`Its room takes ${plugin.slowMs} ms of each frame, which can make VR stutter.`, 'warn')] : []),
    ...rooms,
    ...(plugin.asks ? [] : [{ ...Toggle('On, for you', on, (next) => actions.setOn(url, next)), key: `on:${url}` } as UiElement]),
    ...controls,
    Label(plugin.local ? `${url} (this computer: your friend does not get it)` : url),
  ]);
}

export function pluginsContent(model: PluginsModel, actions: PluginsActions): UiContent {
  const { address, typing } = model;
  const options: FieldOptions = {
    key: 'address',
    onSelect: (start, end) => actions.type([start, end]),
    onClear: actions.clear,
    onDone: actions.done,
    ...(model.selection ? { selection: model.selection } : {}),
  };
  return {
    ...Window('Plugins', [
      ...(model.plugins.length === 0
        ? [Text('A plugin adds new places to your lobby, from a file at a web address. What you add, your friend can run too: their lobby asks them.')]
        : model.plugins.map((plugin) => card(plugin, model.removing === plugin.url, actions))),
      Label('A plugin runs in your lobby with all that the lobby can do. Add only those you trust.'),
    ]),
    header: [
      Field('Address of a plugin', address, typing, () => actions.type(), options),
      Row([button('Add plugin', 'add', address.trim() ? actions.add : undefined, 'primary')]),
      ...(model.note ? [Text(model.note)] : []),
    ],
  };
}
