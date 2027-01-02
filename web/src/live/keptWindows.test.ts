import * as THREE from 'three';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AgentPanel } from '../agentUi/agentPanel.ts';
import { ChatWindows, loadChatWindows, type ChatWindowView } from '../agents/chat/chatWindow.ts';
import { createRoomUiImpl } from '../world/roomUiImpl.ts';
import type { RoomUiImpl } from '../world/roomUiTypes.ts';
import { createWorldStore } from '../world/worldStore.ts';
import type { KeptStore } from './keptStore.ts';
import { keptChatWindows, keptRecords, keptRoomWindows, MAX_KEPT_CODE_CHARS, readPose } from './keptWindows.ts';
import { createReloadKept } from './reloadKept.ts';

/** What a browser keeps under one key, which the page before and the page after both read. */
function browser(text = ''): KeptStore & { text(): string } {
  let stored = text;
  return { read: () => stored, write: (value) => void (stored = value), text: () => stored };
}

const near = (numbers: readonly number[]): number[] => numbers.map((n) => Math.round(n * 1000) / 1000);
/** A turned window's angle comes back off in its last digit on some computers. */
const rounded = (pose: { pos: readonly number[]; yaw: number } | null) => pose && { pos: near(pose.pos), yaw: near([pose.yaw])[0] };
const head = () => new THREE.Vector3(0, 1.6, 0);
const forward = () => new THREE.Vector3(0, 0, -1);

describe('what is kept of the windows', () => {
  it('is the records written last, and nothing of what cannot be read', () => {
    const disk = browser();
    const records = keptRecords(disk, readPose, 2);
    records.set('a', { pos: [1, 2, 3], yaw: 0.5 });
    records.set('b', { pos: [0, 0, 0], yaw: 0 });
    records.set('a', { pos: [4, 5, 6], yaw: 1 });
    records.set('c', { pos: [7, 8, 9], yaw: 2 });
    expect(keptRecords(disk, readPose, 2).entries()).toEqual([['a', { pos: [4, 5, 6], yaw: 1 }], ['c', { pos: [7, 8, 9], yaw: 2 }]]);
    records.delete('a');
    expect(keptRecords(disk, readPose, 2).entries().map(([id]) => id)).toEqual(['c']);

    expect(keptChatWindows(browser('{')).entries()).toEqual([]);
    expect(keptChatWindows(browser('[["x",{"pos":[1,2],"yaw":0,"open":true}],["y",{"pos":[1,2,3],"yaw":null}],[5,{}],"z"]')).entries()).toEqual([]);
    // Legacy v1 `show` (no `v: 2`) is dropped so updated defaults (chat + thoughts + logs on) apply.
    expect(keptChatWindows(browser('[["0|agent:Ada",{"pos":[1,2,3],"yaw":0.5,"open":true,"size":[30,"x"],"show":{"log":true},"private":1}]]')).entries()).toEqual([
      ['0|agent:Ada', { pos: [1, 2, 3], yaw: 0.5, open: true }],
    ]);
    // v2 `show` and `sharedScroll` round-trip cleanly.
    expect(keptChatWindows(browser('[["0|agent:Ada",{"pos":[1,2,3],"yaw":0.5,"open":true,"show":{"v":2,"chat":true,"thoughts":false,"log":true},"sharedScroll":true}]]')).entries()).toEqual([
      ['0|agent:Ada', { pos: [1, 2, 3], yaw: 0.5, open: true, show: { v: 2, chat: true, thoughts: false, log: true }, sharedScroll: true }],
    ]);
    const long = 'x'.repeat(MAX_KEPT_CODE_CHARS + 1);
    expect(keptRoomWindows(browser(JSON.stringify([['w', { code: long }], ['v', { code: 'root = Window("V", [])', by: 7, pose: { pos: [0, 1, 0], yaw: 0 } }]]))).entries()).toEqual([
      ['v', { code: 'root = Window("V", [])', pose: { pos: [0, 1, 0], yaw: 0 } }],
    ]);
  });
});

describe('the conversations’ windows over a reload of the page', () => {
  beforeAll(() => loadChatWindows());

  const view = (more: Partial<ChatWindowView> = {}): ChatWindowView => ({ key: 'c1', home: '0|convo:ada', title: 'Ada', mark: '', selected: false, chat: [], ...more });
  const page = (disk: KeptStore) => new ChatWindows({ onSelect: () => undefined }, disk);

  it('are open again where the player left them, as they were, under whatever key their conversation has then', () => {
    const disk = browser();
    const before = page(disk);
    before.set([view(), view({ key: 'c2', home: '0|convo:bo', title: 'Bo' })]);
    before.open('c1', { head: head(), forward: forward() });
    before.open('c2', { head: head(), forward: forward() });
    const [moving] = before.movables();
    moving!.grab!();
    moving!.moveTo(new THREE.Vector3(2, 1.2, -3), 0.7);
    moving!.drop!();
    before.setShow('c1', 'thoughts', false);
    before.setShared('c2', false);
    const size = before.sharedNow()[0]!.size;
    const stood = before.poseOf('c2')!;
    before.dispose();

    const after = page(disk);
    expect(after.visible).toBe(false);
    // The bridge gives the conversations other keys after a reload: what they are known by stays.
    after.set([view({ key: 'c7' }), view({ key: 'c4', home: '0|convo:bo', title: 'Bo' }), view({ key: 'c5', home: '0|convo:new', title: 'New' })]);
    expect([after.isOpen('c7'), after.isOpen('c4'), after.isOpen('c5')]).toEqual([true, true, false]);
    const pose = after.poseOf('c7')!;
    expect([near(pose.pos), near([pose.yaw])]).toEqual([[2, 1.2, -3], [0.7]]);
    expect(after.showOf('c7')).toEqual({ chat: true, thoughts: false, log: true });
    expect(after.sharedNow().map((w) => [w.title, w.size])).toEqual([['Ada', size]]);
    expect(rounded(after.poseOf('c4'))).toEqual(rounded(stood));
  });

  it('stay closed when the player closed them, and come back when only their conversation went for a while', () => {
    const disk = browser();
    const before = page(disk);
    before.set([view(), view({ key: 'c2', home: '0|convo:bo', title: 'Bo' })]);
    before.open('c1', { head: head(), forward: forward() });
    before.open('c2', { head: head(), forward: forward() });
    const stood = before.poseOf('c2')!;
    const closedAt = before.poseOf('c1')!;
    before.close('c1');
    // The bridge is away: nothing is known of the conversations for a moment.
    before.set([]);
    expect(before.visible).toBe(false);
    before.set([view(), view({ key: 'c2', home: '0|convo:bo', title: 'Bo' })]);
    expect([before.isOpen('c1'), before.isOpen('c2')]).toEqual([false, true]);
    expect(rounded(before.poseOf('c2'))).toEqual(rounded(stood));
    before.dispose();

    const after = page(disk);
    after.set([view(), view({ key: 'c2', home: '0|convo:bo', title: 'Bo' })]);
    expect([after.isOpen('c1'), after.isOpen('c2')]).toEqual([false, true]);
    // Opened again by the player, it opens where they ask for it, not where it was before it was closed.
    after.open('c1', { head: new THREE.Vector3(3, 1.6, 3), forward: forward() });
    const opened = after.poseOf('c1')!.pos;
    expect(Math.hypot(opened[0] - 3, opened[2] - 3)).toBeCloseTo(1.3, 3);
    expect(opened).not.toEqual(closedAt.pos);
  });

  it('keep nothing of a conversation that is not known by anything across a reload', () => {
    const disk = browser();
    const before = page(disk);
    before.set([{ key: 'c1', title: 'New conversation', mark: '', selected: false, chat: [] }]);
    before.open('c1', { head: head(), forward: forward() });
    before.setShow('c1', 'log', true);
    before.movables()[0]!.drop!();
    expect(disk.text()).toBe('');
  });
});

describe('the agent’s panel over a reload of the page', () => {
  it('stands where the player moved it to, not where it opened', async () => {
    const tab = new Map<string, string>();
    const keys = { getItem: (key: string) => tab.get(key) ?? null, setItem: (key: string, value: string) => void tab.set(key, value) };
    const kept = createReloadKept(keys, () => keys);
    let moved = 0;
    const before = new AgentPanel({}, { moved: () => (moved += 1) });
    new THREE.Scene().add(before.group);
    await before.load();
    before.open(head(), forward());
    expect(before.place).toEqual({ head: [0, 1.6, 0], forward: [0, 0, -1] });
    const [moving] = before.movables();
    moving!.grab!();
    moving!.moveTo(new THREE.Vector3(-1.5, 1.4, 0.5), -1.2);
    moving!.drop!();
    expect(moved).toBe(1);
    kept.keepShown({ panel: before.place, videos: [] });

    const place = kept.shown().panel!;
    expect([near(place.at!.pos), near([place.at!.yaw])]).toEqual([[-1.5, 1.4, 0.5], [-1.2]]);
    const after = new AgentPanel();
    new THREE.Scene().add(after.group);
    await after.load();
    // The player stands elsewhere when the panel comes back.
    after.open(new THREE.Vector3(...place.head), new THREE.Vector3(...place.forward), place.at);
    expect(near(after.obstacle!.position.toArray())).toEqual([-1.5, 1.4, 0.5]);
    expect(after.place).toEqual(place);
    // Opened anew it is in front of the player again.
    after.close();
    after.open(head(), forward());
    expect(after.place).toEqual({ head: [0, 1.6, 0], forward: [0, 0, -1] });
  });
});

describe('the windows agents and games put up, over a reload of the page', () => {
  let open: RoomUiImpl[] = [];
  afterEach(() => {
    for (const ui of open) ui.dispose();
    open = [];
  });

  const store = createWorldStore({ localPeerId: 0, engines: () => ['none'], send: () => undefined });
  /** A page with what the browser kept; what draws the windows is there once it answers. */
  async function page(disk: KeptStore) {
    const said: string[] = [];
    const stage = { scene: new THREE.Scene(), getListenerPose: () => ({ pos: head(), forward: forward() }), inVR: true };
    const ui = createRoomUiImpl(stage, new THREE.Group(), () => store, (text, to) => (said.push(`${to}: ${text}`), true), undefined, undefined, undefined, undefined, disk);
    open.push(ui);
    const listed = (await ui.ops.window_list({})) as { windows: Array<{ id: string; title: string }> };
    return { ui, said, ids: listed.windows.map((w) => `${w.id} ${w.title}`) };
  }
  const poseOf = (ui: RoomUiImpl, key: string): number[] => {
    const movable = ui.movables().find((m) => m.key === key)!;
    return near([...movable.base(new THREE.Vector3()).toArray(), movable.yaw()]);
  };

  it('are open again with what they showed, where they stood or where the player put them', async () => {
    const disk = browser();
    const before = await page(disk);
    await before.ui.ops.window_show({ id: 'timer', by: 'a1', code: 'root = Window("Timer", [a])\na = Text("5:00")' });
    await before.ui.ops.window_show({ id: 'score', place: 'left', code: 'root = Window("Score", [a])\na = Text("0")' });
    await before.ui.ops.window_patch({ id: 'score', code: 'a = Text("3")' });
    const moving = before.ui.movables().find((m) => m.key === 'window:timer')!;
    moving.grab!();
    moving.moveTo(new THREE.Vector3(1, 1.3, -2), 0.4);
    moving.drop!();
    const stood = poseOf(before.ui, 'window:score');
    before.ui.dispose();

    const after = await page(disk);
    expect(after.ids.sort()).toEqual(['score Score', 'timer Timer']);
    expect(poseOf(after.ui, 'window:timer')).toEqual([1, 1.3, -2, 0.4]);
    expect(poseOf(after.ui, 'window:score')).toEqual(stood);
    expect(keptRoomWindows(disk).get('score')!.code).toContain('Text("3")');
    // Shown again by its agent, it stays where the player put it.
    await after.ui.ops.window_show({ id: 'timer', code: 'root = Window("Timer", [a])\na = Text("4:59")' });
    expect(poseOf(after.ui, 'window:timer')).toEqual([1, 1.3, -2, 0.4]);
  });

  it('stay where the player put them when their game shows them again as before, also after they were closed in between', async () => {
    const disk = browser();
    const timer = 'root = Window("Countdown to midnight", [a])\na = Text("9:59")';
    const carry = (ui: RoomUiImpl, to: THREE.Vector3, yaw: number): void => {
      const moving = ui.movables().find((m) => m.key === 'window:midnight')!;
      moving.grab!();
      moving.moveTo(to, yaw);
      moving.drop!();
    };
    const before = await page(disk);
    // As a game's script does each time it starts: it names the place.
    await before.ui.ops.window_show({ id: 'midnight', place: 'left', code: timer });
    const opened = poseOf(before.ui, 'window:midnight');
    carry(before.ui, new THREE.Vector3(1, 1.3, -2), 0.4);
    before.ui.dispose();

    // The page reloads, the window is back, and the script starts over and shows it as it did the first time.
    const after = await page(disk);
    await after.ui.ops.window_show({ id: 'midnight', place: 'left', code: timer });
    expect(poseOf(after.ui, 'window:midnight')).toEqual([1, 1.3, -2, 0.4]);
    // The game stops (an error, or taken off the shelf) and is started again: its window closes and is shown anew.
    await after.ui.ops.window_close({ id: 'midnight' });
    expect(keptRoomWindows(disk).get('midnight')).toEqual({ code: '', closed: true, placed: true, place: 'left', pose: { pos: [1, 1.3, -2], yaw: expect.closeTo(0.4, 6) as number } });
    await after.ui.ops.window_show({ id: 'midnight', place: 'left', code: timer });
    expect(poseOf(after.ui, 'window:midnight')).toEqual([1, 1.3, -2, 0.4]);
    // Closed over a reload too, and a closed one is not opened by the page itself.
    await after.ui.ops.window_close({ id: 'midnight' });
    after.ui.dispose();
    const later = await page(disk);
    expect(later.ids).toEqual([]);
    await later.ui.ops.window_show({ id: 'midnight', place: 'left', code: timer });
    expect(poseOf(later.ui, 'window:midnight')).toEqual([1, 1.3, -2, 0.4]);
    // Asked to stand elsewhere, it goes there, and that is its place from then on.
    await later.ui.ops.window_show({ id: 'midnight', place: 'right', code: timer });
    expect(poseOf(later.ui, 'window:midnight')).not.toEqual([1, 1.3, -2, 0.4]);
    expect(poseOf(later.ui, 'window:midnight')).not.toEqual(opened);
    expect(keptRoomWindows(disk).get('midnight')!.placed).toBeUndefined();
    // One that was never carried anywhere opens where it is asked to, each time.
    await later.ui.ops.window_show({ id: 'other', place: 'left', code: timer });
    const fresh = poseOf(later.ui, 'window:other');
    await later.ui.ops.window_close({ id: 'other' });
    expect(keptRoomWindows(disk).get('other')).toBeUndefined();
    await later.ui.ops.window_show({ id: 'other', place: 'left', code: timer });
    expect(poseOf(later.ui, 'window:other')).toEqual(fresh);
  });

  it('with HTML in them keep the size the player pulled them to: as they tick, over a reload, and closed in between', async () => {
    const disk = browser();
    const board = (left: string): string => `root = Window("Board", [a])\na = Html("<h1>${left}</h1>")`;
    const widthOf = (ui: RoomUiImpl): number => near([...ui.elements()].map((w) => w.placement().size))[0]!;
    /** Points at the window `x` and `y` metres from its middle. */
    const pointAt = (ui: RoomUiImpl, x: number, y: number): void => {
      const { pos, yaw } = [...ui.elements()][0]!.placement();
      const at = new THREE.Vector3(x, y, 0).applyAxisAngle(new THREE.Vector3(0, 1, 0), yaw).add(new THREE.Vector3(...pos));
      const out = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
      ui.panel.aim(at.clone().add(out), out.negate());
    };
    const before = await page(disk);
    await before.ui.ops.window_show({ id: 'board', place: 'left', code: board('9:59') });
    const opened = widthOf(before.ui);
    const top = before.ui.movables()[0]!.top(new THREE.Vector3()).y;
    const low = [...before.ui.elements()][0]!.placement().pos[1] - top;
    pointAt(before.ui, opened / 2 - 0.01, low + 0.01);
    expect(before.ui.panel.press()).toBe(true);
    pointAt(before.ui, opened / 2 + 0.3, low - 0.2);
    before.ui.panel.release();
    const pulled = widthOf(before.ui);
    const stood = poseOf(before.ui, 'window:board');
    expect(pulled).toBeGreaterThan(opened + 0.25);
    await before.ui.ops.window_show({ id: 'board', place: 'left', code: board('9:58') });
    expect([widthOf(before.ui), poseOf(before.ui, 'window:board')]).toEqual([pulled, stood]);
    before.ui.dispose();

    const after = await page(disk);
    expect([widthOf(after.ui), poseOf(after.ui, 'window:board')]).toEqual([pulled, stood]);
    await after.ui.ops.window_close({ id: 'board' });
    await after.ui.ops.window_show({ id: 'board', place: 'left', code: board('9:57') });
    expect([widthOf(after.ui), poseOf(after.ui, 'window:board')]).toEqual([pulled, stood]);
  });

  it('are gone for good once closed, and one that no longer reads is dropped', async () => {
    const disk = browser();
    const before = await page(disk);
    await before.ui.ops.window_show({ id: 'a', code: 'root = Window("A", [t])\nt = Text("a")' });
    await before.ui.ops.window_show({ id: 'b', code: 'root = Window("B", [t])\nt = Text("b")' });
    await before.ui.ops.window_close({ id: 'a' });
    before.ui.dispose();
    expect(keptRoomWindows(disk).entries().map(([id]) => id)).toEqual(['b']);

    const broken = browser(JSON.stringify([['b', { code: 'root = Window("B", [t])\nt = Text("b")' }], ['bad', { code: 'root = Nothing(' }], ['lost', { code: 'root = Window("L", [])', on: 'gone' }]]));
    const after = await page(broken);
    expect(after.ids).toEqual(['b B']);
    expect(keptRoomWindows(broken).entries().map(([id]) => id)).toEqual(['b']);
  });
});
