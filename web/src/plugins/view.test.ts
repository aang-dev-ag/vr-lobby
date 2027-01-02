import { expect, it, vi } from 'vitest';
import type { UiElement } from '../ui/elements.ts';
import { pluginsContent, type PluginsActions, type PluginView } from './view.ts';

const actions = Object.fromEntries(['type', 'clear', 'done', 'add', 'update', 'setOn', 'askRemove', 'remove', 'go', 'portal'].map((name) => [name, vi.fn()])) as unknown as PluginsActions;
const tv: PluginView = { url: 'https://example.org/tv.js', name: 'TV', about: '', state: 'on', asks: null, friend: 'Bo', problem: '', local: false, slowMs: 0, rooms: [{ id: 'tv-room', name: 'TV Room', description: '', here: false }] };
const show = (plugin: PluginView | null, more = {}) => pluginsContent({ note: '', plugins: plugin ? [plugin] : [], address: '', typing: false, selection: null, removing: null, ...more }, actions);
const buttons = (content: ReturnType<typeof show>): Map<string, (() => void) | undefined> => {
  const found = new Map<string, (() => void) | undefined>();
  const walk = (el: UiElement): void => {
    if (el.type === 'Button') found.set(el.label, el.press);
    if ('children' in el) el.children.forEach(walk);
  };
  [...(content.header ?? []), ...content.children].forEach(walk);
  return found;
};

it('the window offers what can be done now', () => {
  expect(buttons(show(null)).get('Add plugin')).toBeUndefined();
  buttons(show(null, { address: 'x' })).get('Add plugin')!();
  expect(actions.add).toHaveBeenCalled();

  buttons(show(tv)).get('Put a portal here')!();
  expect(actions.portal).toHaveBeenCalledWith('tv-room');
  expect(buttons(show({ ...tv, rooms: [{ ...tv.rooms[0]!, here: true }] })).get('Go now')).toBeUndefined();
  expect(buttons(show({ ...tv, state: 'off' })).get('Update')).toBeUndefined();
  expect([...buttons(show({ ...tv, state: 'failed', rooms: [] })).keys()]).toContain('Try again');
});

it('what the friend added is asked about, with no other switch beside the question', () => {
  const asking = show({ ...tv, state: 'asking', asks: 'new', rooms: [] });
  expect(JSON.stringify(asking)).toMatch(/Bo added this/);
  expect(JSON.stringify(asking)).not.toMatch(/On, for you/);
  buttons(asking).get('Run it')!();
  expect(actions.setOn).toHaveBeenLastCalledWith(tv.url, true);
  buttons(asking).get('Not on my computer')!();
  expect(actions.setOn).toHaveBeenLastCalledWith(tv.url, false);
});

it('a removal is asked about first', () => {
  buttons(show(tv)).get('Remove…')!();
  expect(actions.askRemove).toHaveBeenCalledWith(tv.url);
  expect(actions.remove).not.toHaveBeenCalled();
  buttons(show(tv, { removing: tv.url })).get('Remove')!();
  expect(actions.remove).toHaveBeenCalledWith(tv.url);
});
