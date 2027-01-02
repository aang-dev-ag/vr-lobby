import { expect, it, vi } from 'vitest';
import type { UiElement } from '../ui/elements.ts';
import { pluginsContent, type PluginsActions, type PluginView } from './view.ts';

const actions = Object.fromEntries(['addFile', 'addFolder', 'share', 'retry', 'setOn', 'askRemove', 'remove', 'go', 'portal'].map((name) => [name, vi.fn()])) as unknown as PluginsActions;
const tv: PluginView = { id: 'tv', name: 'TV', about: '', state: 'on', problem: '', size: 9_000_000, files: 14, from: '', friend: '', share: 'first', slowMs: 0, rooms: [{ id: 'tv-room', name: 'TV Room', description: '', here: false }] };
const show = (plugin: PluginView | null, more = {}) => pluginsContent({ note: '', plugins: plugin ? [plugin] : [], removing: null, ...more }, actions);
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
  buttons(show(null)).get('Add a file…')!();
  expect(actions.addFile).toHaveBeenCalled();
  buttons(show(tv)).get('Put a portal here')!();
  expect(actions.portal).toHaveBeenCalledWith('tv-room');
  expect(buttons(show({ ...tv, rooms: [{ ...tv.rooms[0]!, here: true }] })).get('Go now')).toBeUndefined();
  expect([...buttons(show(tv)).keys()]).not.toContain('Try again');
  buttons(show({ ...tv, state: 'failed', rooms: [] })).get('Try again')!();
  expect(actions.retry).toHaveBeenCalledWith('tv');
});

it('a plugin is shared from its card, and the card says what became of it', () => {
  buttons(show(tv)).get('Share with your friend')!();
  expect(actions.share).toHaveBeenCalledWith('tv');
  expect([...buttons(show({ ...tv, share: 'again' })).keys()]).toContain('Offer it again');
  const had = show({ ...tv, share: null, friend: 'Bo has it too', from: 'Bo' });
  expect([...buttons(had).keys()].join()).not.toMatch(/Share|Offer/);
  expect(JSON.stringify(had)).toMatch(/Bo has it too/);
  expect(JSON.stringify(had)).toMatch(/8\.6 MB · 14 files · from Bo/);
});

it('a removal is asked about first', () => {
  buttons(show(tv)).get('Remove…')!();
  expect(actions.askRemove).toHaveBeenCalledWith('tv');
  expect(actions.remove).not.toHaveBeenCalled();
  buttons(show(tv, { removing: 'tv' })).get('Remove')!();
  expect(actions.remove).toHaveBeenCalledWith('tv');
});
