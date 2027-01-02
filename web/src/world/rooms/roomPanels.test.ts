/** What stands in rooms without being one of the world's things: each window, panel and screen keeps to its room. */
import * as THREE from 'three';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ChatWindows, loadChatWindows } from '../../agents/chat/chatWindow.ts';
import type { KeptStore } from '../../live/keptStore.ts';
import { createLocalScreens, type LocalScreen } from '../../screen/localScreens.ts';
import { enterRoom, onRoom, roomNow } from '../../shared/roomNow.ts';
import { Window } from '../../ui/elements.ts';
import { UiWindows } from '../../ui/windows.ts';
import { createRoomUiImpl } from '../roomUiImpl.ts';
import { createWorldStore } from '../worldStore.ts';

const head = new THREE.Vector3(0, 1.6, 0);
const forward = new THREE.Vector3(0, 0, -1);
const disk = (text = ''): KeptStore => ({ read: () => text, write: (value) => void (text = value) });

afterEach(() => enterRoom('lobby'));

describe('the room the players are in', () => {
  it('is told once for each change, with the one that was left', () => {
    const heard = vi.fn();
    const stop = onRoom(heard);
    enterRoom('lobby');
    enterRoom('arcade');
    stop();
    enterRoom('lobby');
    expect(heard.mock.calls).toEqual([['arcade', 'lobby']]);
    expect(roomNow()).toBe('lobby');
  });
});

describe('windows', () => {
  const open = (windows: UiWindows, id = 'a', more = {}) => windows.show(id, Window(id, []), { head, forward, ...more });

  it('stay in the room they were opened in: unseen, not pressed and not shared from another, and back where they stood', () => {
    const windows = new UiWindows();
    open(windows);
    const stood = windows.poseOf('a');
    enterRoom('arcade');
    expect([windows.has('a'), windows.holds('a'), windows.list(), windows.movables(), [...windows.elements()]]).toEqual([false, true, [], [], []]);
    expect(windows.group.children.map((c) => c.visible)).toEqual([false]);
    expect(windows.intersect(head, new THREE.Vector3(...stood!.pos).sub(head).normalize())).toBeNull();
    // What it shows is kept up to date without bringing it along.
    open(windows);
    expect(windows.has('a')).toBe(false);
    enterRoom('lobby');
    expect([windows.has('a'), windows.poseOf('a')]).toEqual([true, stood]);
    expect(windows.group.children.map((c) => c.visible)).toEqual([true]);
    windows.dispose();
  });

  it('come along when they are asked for in the other room', () => {
    const windows = new UiWindows();
    open(windows);
    enterRoom('arcade');
    open(windows, 'a', { place: 'front' });
    expect(windows.has('a')).toBe(true);
    enterRoom('lobby');
    expect(windows.has('a')).toBe(false);
    windows.dispose();
  });

  it('are with the player in every room when they ask for a yes', () => {
    const windows = new UiWindows(undefined, undefined, { frame: 'approval' });
    open(windows);
    enterRoom('arcade');
    expect([windows.has('a'), windows.group.children[0]!.visible]).toEqual([true, true]);
    windows.dispose();
  });
});

describe('conversations', () => {
  beforeAll(() => loadChatWindows());

  it('have windows of their own in each room, also one that is not known by anything yet', () => {
    const windows = new ChatWindows({ onSelect: () => undefined }, disk());
    const view = { title: 'Ada', mark: '', selected: false, chat: [] };
    windows.set([{ ...view, key: 'c1', home: '0|convo:ada' }, { ...view, key: 'c2' }]);
    for (const key of ['c1', 'c2']) windows.open(key, { head, forward });
    const stood = ['c1', 'c2'].map((key) => windows.poseOf(key)!.pos.map((n) => n.toFixed(3)));
    enterRoom('arcade');
    expect([windows.visible, windows.sharedNow(), windows.movables()]).toEqual([false, [], []]);
    windows.open('c1', { head: new THREE.Vector3(5, 1.6, 5), forward });
    enterRoom('lobby');
    expect(['c1', 'c2'].map((key) => windows.poseOf(key)!.pos.map((n) => n.toFixed(3)))).toEqual(stood);
    windows.close('c1');
    enterRoom('arcade');
    expect([windows.isOpen('c1'), windows.isOpen('c2'), windows.poseOf('c1')!.pos[0]]).toEqual([true, false, 5]);
    windows.dispose();
  });
});

describe('windows that agents and games put up', () => {
  const store = createWorldStore({ localPeerId: 0, engines: () => ['none'], send: () => undefined });
  const page = (kept: KeptStore) =>
    createRoomUiImpl({ scene: new THREE.Scene(), getListenerPose: () => ({ pos: head, forward }), inVR: true }, new THREE.Group(), () => store, () => true, undefined, undefined, undefined, undefined, kept);
  const ids = async (ui: ReturnType<typeof page>) => ((await ui.ops.window_list({})) as { windows: Array<{ id: string; title: string }> }).windows.map((w) => `${w.id} ${w.title}`);
  const show = (ui: ReturnType<typeof page>, title: string) => ui.ops.window_show({ id: 'score', code: `root = Window("${title}", [])` });

  it('are of one room, under the same id in each, also after a reload in another room', async () => {
    const kept = disk();
    const before = page(kept);
    await show(before, 'In the lobby');
    enterRoom('arcade');
    expect(await ids(before)).toEqual([]);
    await expect(before.ops.window_patch({ id: 'score', code: 'root = Window("No", [])' })).rejects.toThrow(/no window "score" in this room/);
    expect(await show(before, 'In the arcade')).toMatchObject({ id: 'score' });
    before.dispose();

    const after = page(kept);
    expect(await ids(after)).toEqual(['score In the arcade']);
    enterRoom('lobby');
    expect(await ids(after)).toEqual(['score In the lobby']);
    expect(await after.ops.window_close({})).toEqual({ closed: ['score'] });
    enterRoom('arcade');
    expect(await ids(after)).toEqual(['score In the arcade']);
    after.dispose();
  });
});

describe('screens', () => {
  const screen = (id: string) => ({ id, label: id }) as LocalScreen;
  const at = (x: number) => ({ pos: [x, 1, 0] as [number, number, number], yaw: 0, pitch: 0, size: 1 });

  it('stay in their room, go on there, and have a place of their own in each room they are brought to', () => {
    let stored = '';
    const screens = createLocalScreens([screen('c1')], '', (value) => void (stored = value));
    screens.place('c1', at(1), true);
    enterRoom('arcade');
    expect([screens.all.length, screens.here, screens.shared]).toEqual([1, [], []]);
    screens.bring('c1');
    expect([screens.here.length, screens.shared.length, screens.prefs('c1').placement]).toEqual([1, 1, null]);
    screens.place('c1', at(2), true);
    // As after a reload.
    const again = createLocalScreens([screen('c1')], stored, () => undefined);
    expect([again.here.length, again.prefs('c1').placement]).toEqual([1, at(2)]);
    enterRoom('lobby');
    expect(again.here).toEqual([]);
    again.bring('c1');
    expect(again.prefs('c1').placement).toEqual(at(1));
  });
});
