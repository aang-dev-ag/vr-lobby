import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { PanelStack } from '../../scene/panelStack.ts';
import type { ScenePanel } from '../../ui/scenePanel.ts';
import { CHIPS_PX, HEADER_PX } from '../../ui/window.ts';
import { ChatWindows, loadChatWindows, type ChatWindowView } from './chatWindow.ts';
import { FriendChatWindows } from './friendChatWindows.ts';
import { ChatWindow, windowLines, windowSize, type ChatWindowHost } from './chatWindowImpl.ts';

const chat = [
  { id: 1, at_ms: 10, from: 'player' as const, text: 'go' },
  { id: 2, at_ms: 30, from: 'agent' as const, text: 'done' },
];
const view = (more: Partial<ChatWindowView> = {}): ChatWindowView => ({ key: 'c1', title: 'Lamp', mark: '', selected: false, chat, ...more });
const long = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, at_ms: i, from: 'agent' as const, text: `line ${i + 1}` }));

/** A window and what was asked of who holds it. */
function held(of: ChatWindowView) {
  const asked: string[] = [];
  const note = (what: string) => (key: string) => void asked.push(`${what} ${key}`);
  const host: ChatWindowHost = {
    shared: () => false,
    onSelect: note('select'),
    onClose: note('close'),
    onStop: note('stop'),
    onResume: note('resume'),
    onCome: note('come'),
    onPanel: note('panel'),
    onScroll: note('scroll'),
  };
  const made = new ChatWindow(of, host);
  const press = (x: number, y: number): void => {
    made.window.pointAt({ x, y });
    made.window.press();
    made.window.release();
  };
  /** Every button of the row under the bar once, from the left. */
  const pressRow = (): void => {
    let last = '';
    for (let x = 0; x < 1100; x += 4) {
      made.window.pointAt({ x, y: HEADER_PX + CHIPS_PX / 2 });
      const over = String((made.window as unknown as { over: unknown }).over);
      if (over.startsWith('chip:') && over !== last) press(x, HEADER_PX + CHIPS_PX / 2);
      last = over;
    }
  };
  return { made, asked, press, pressRow };
}

describe('chat windows', () => {
  beforeAll(() => loadChatWindows());

  it('puts thoughts and the log between the lines, by their time, only when asked for', () => {
    const trace = [
      { seq: 1, at_ms: 20, kind: 'thought' as const, text: 'hm\n\nso' },
      { seq: 2, at_ms: 25, kind: 'error' as const, text: 'Read' },
    ];
    const said = (thoughts: boolean, log: boolean, of = trace) => windowLines(chat, of, { thoughts, log }).filter((l) => l.kind !== 'who').map((l) => l.text);
    expect(said(false, false)).toEqual(['go', 'done']);
    expect(said(true, false)).toEqual(['go', 'hm\n\nso', 'done']);
    expect(said(true, true)).toEqual(['go', 'hm\n\nso', '✕ Read', 'done']);
    expect(said(false, true, [])).toEqual(['go', 'done']);
    expect(windowLines(chat, [], { chat: false, thoughts: false, log: true }).map((l) => l.text)).toEqual(['Nothing in the log yet.']);
    expect(windowLines(chat, trace, { thoughts: false, log: true }).find((l) => l.kind === 'log')?.tone).toBe('warn');
    expect(windowLines(chat, trace, { thoughts: true, log: false }).find((l) => l.kind === 'thought')?.markdown).toBe(true);
    expect(windowLines(chat, trace, { thoughts: false, log: false }).filter((l) => l.kind === 'text').map((l) => l.markdown)).toEqual([undefined, true]);
  });

  it('forwards clickable links and blocks local file links in friend-shared windows', () => {
    const onLink = vi.fn();
    const host: ChatWindowHost = {
      shared: () => false,
      onSelect: () => undefined,
      onClose: () => undefined,
      onCome: () => undefined,
      onStop: () => undefined,
      onResume: () => undefined,
      onPanel: () => undefined,
      onScroll: () => undefined,
      onLink,
    };
    const own = new ChatWindow(
      view({ chat: [{ id: 1, at_ms: 1, from: 'agent', text: '[docs](https://example.org/a) [file](/abs/a.ts)' }] }),
      host,
    );
    const ownHits = (own.window as unknown as { layout: { hits: Array<{ press?: () => void }> } }).layout.hits;
    expect(ownHits).toHaveLength(2);
    ownHits[0]!.press!();
    ownHits[1]!.press!();
    expect(onLink).toHaveBeenNthCalledWith(1, 'https://example.org/a', 'docs');
    expect(onLink).toHaveBeenNthCalledWith(2, '/abs/a.ts', 'file');

    const friend = new ChatWindow(
      view({ owner: 'Bob', chat: [], lines: [{ agent: true, who: 'Agent', text: '[docs](https://example.org/b) [file](/abs/b.ts)', id: 1 }] }),
      host,
    );
    const friendHits = (friend.window as unknown as { layout: { hits: Array<{ press?: () => void }> } }).layout.hits;
    expect(friendHits).toHaveLength(1);
    friendHits[0]!.press!();
    expect(onLink).toHaveBeenNthCalledWith(3, 'https://example.org/b', 'docs');
  });

  it('asks for what its buttons stand for, keeps all filters on by default, and stays strictly read-only', () => {
    const { asked, pressRow, made } = held(view({ panel: 'closed' }));
    expect(made.show).toEqual({ chat: true, thoughts: true, log: true });
    const content = (made.window as unknown as { content: { children: Array<{ type: string }> } }).content;
    expect(content.children.some((e) => e.type === 'Field')).toBe(false);
    pressRow();
    expect(asked).toEqual(['come c1', 'panel c1']);
    // Last remaining filter stays enabled so the view is never blank.
    expect(made.show).toEqual({ chat: false, thoughts: false, log: true });
  });

  it('keeps a size within what can be told to the other player', () => {
    expect(windowSize(1, 99)).toEqual([16, 30]);
    expect(held(view()).made.size).toEqual([28, 14]);
    expect(held(view({ size: [30, 8] })).made.size).toEqual([30, 8]);
  });

  it('is scrolled in rows from the newest line, and says which message is at the top', () => {
    const { made } = held(view({ chat: long }));
    expect([made.scrollUp, made.topId]).toEqual([0, 34]);
    made.setScroll(4);
    expect([made.scrollUp, made.topId]).toEqual([4, 32]);
    // A reader who scrolled up stays at what they read; one at the end goes with what is added.
    made.set(view({ chat: [...long, { id: 41, at_ms: 41, from: 'agent', text: 'more' }] }));
    expect(made.topId).toBe(32);
    made.setScroll(1000);
    expect(made.topId).toBe(1);
  });

  it('paints again only when something of it changed', () => {
    const { made } = held(view());
    const setContent = made.window.setContent.bind(made.window);
    let laid = 0;
    made.window.setContent = (content) => {
      laid++;
      setContent(content);
    };
    made.set(view({ chat: [...chat] }));
    expect(laid).toBe(0);
    made.set(view({ mark: 'working' }));
    made.set(view({ mark: 'working', chat: [chat[0]!] }));
    made.set(view({ mark: 'working', chat: [chat[0]!], control: 'stop' }));
    expect(laid).toBe(3);
  });

  it('shows Stop and Resume in the bar, disables transient states, and omits them on friend windows', () => {
    const barOf = (w: ChatWindow) => {
      const bars: string[] = [];
      for (let x = 0; x < 1100; x += 6) {
        w.window.pointAt({ x, y: HEADER_PX / 2 });
        const over = String((w.window as unknown as { over: unknown }).over);
        if (over.startsWith('bar:') && !bars.includes(over)) bars.push(over);
      }
      return bars;
    };
    const pressBar = (w: ChatWindow, target: string): void => {
      for (let x = 0; x < 1100; x += 4) {
        w.window.pointAt({ x, y: HEADER_PX / 2 });
        if ((w.window as unknown as { over: unknown }).over === target) {
          w.window.press();
          w.window.release();
          return;
        }
      }
      throw new Error(`bar button ${target} not found`);
    };

    const stoppable = held(view({ mark: 'working', control: 'stop' }));
    expect(barOf(stoppable.made)).toEqual(['bar:share', 'bar:stop']);
    pressBar(stoppable.made, 'bar:stop');
    expect(stoppable.asked).toEqual(['stop c1']);

    const resumable = held(view({ mark: 'paused', control: 'resume' }));
    expect(barOf(resumable.made)).toEqual(['bar:share', 'bar:resume']);
    pressBar(resumable.made, 'bar:resume');
    expect(resumable.asked).toEqual(['resume c1']);

    const stopping = held(view({ mark: 'stopping…', control: 'stopping' }));
    expect(barOf(stopping.made)).toEqual(['bar:share', 'bar:stopping']);
    pressBar(stopping.made, 'bar:stopping');
    expect(stopping.asked).toEqual([]);

    const resuming = held(view({ mark: 'resuming…', control: 'resuming' }));
    expect(barOf(resuming.made)).toEqual(['bar:share', 'bar:resuming']);
    pressBar(resuming.made, 'bar:resuming');
    expect(resuming.asked).toEqual([]);

    const friend = held(view({ owner: 'Abe', mark: 'working', control: 'stop' }));
    expect(barOf(friend.made)).toEqual([]);
  });

  it('tells the other player what the agent of the one talked to is doing', () => {
    expect(held(view({ mark: 'working', selected: true })).made.title).toBe('Lamp · working');
    expect(held(view({ mark: 'working' })).made.title).toBe('Lamp');
  });

  const place = () => ({ head: new THREE.Vector3(0, 1.6, 0), forward: new THREE.Vector3(0, 0, -1) });

  it('shows the other player the one opened last of those with no key of their own there, or the one that is chosen', () => {
    const windows = new ChatWindows({ onSelect: () => undefined });
    windows.set([view(), view({ key: 'a1' }), view({ key: 'a2' })]);
    for (const key of ['c1', 'a1', 'a2']) windows.open(key, place());
    expect([windows.sharedNow().map((w) => w.key), windows.isShared('a1'), windows.isShared('a2')]).toEqual([['c1', ''], false, true]);
    windows.setShared('a1', true);
    expect([windows.isShared('a1'), windows.isShared('a2')]).toEqual([true, false]);
  });

  it('opens, shares and closes one for each conversation', () => {
    const windows = new ChatWindows({ onSelect: () => undefined });
    expect(windows.open('c1', place())).toBe(false);
    windows.set([view()]);
    expect(windows.open('c1', place())).toBe(true);
    expect([windows.isOpen('c1'), windows.visible, windows.sharedNow()]).toEqual([true, true, [expect.objectContaining({ key: 'c1' })]]);
    const [x, y, z] = windows.poseOf('c1')!.pos;
    expect([x, y, z].map((n) => Math.round(n * 100) / 100)).toEqual([0, 1.48, -1.3]);
    const [moving] = windows.movables();
    expect(moving!.key).toBe('chat:c1');
    expect(moving!.floor).toBeUndefined();
    const sharing = moving!.sharing;
    if (typeof sharing === 'string') throw new Error('a conversation is its player’s own');
    sharing.set(false);
    sharing.set(true);
    expect([sharing.shared(), windows.sharedNow().map((w) => w.key)]).toEqual([true, ['c1']]);
    sharing.set(false);
    expect(windows.sharedNow()).toEqual([]);
    windows.close('c1');
    expect([windows.isOpen('c1'), windows.visible, windows.group.visible, windows.movables()]).toEqual([false, false, false, []]);
  });

  it('hangs over its agent’s head and turns to the player until it is put elsewhere, where closing it puts it back', () => {
    const at = new THREE.Vector3(1, 1.9, -2);
    let there = true;
    const disk = { text: '', read: () => disk.text, write: (text: string) => void (disk.text = text) };
    const page = () => {
      const made = new ChatWindows({ onSelect: () => undefined }, disk, { puppetOf: () => (there ? 'ai-1' : undefined), over: (_, out) => (out.copy(at), true) });
      made.set([view({ home: '0|ada' })]);
      return made;
    };
    const windows = page();
    windows.open('c1', place());
    const look = (x: number) => (windows.update(new THREE.Vector3(x, 1.6, 0)), windows.poseOf('c1')!);
    expect([look(1).pos[0], look(1).pos[2]]).toEqual([1, -2]);
    expect(look(1).pos[1]).toBeGreaterThan(1.9);
    expect(look(3).yaw).toBeCloseTo(Math.PI / 4);
    at.x = 0;
    expect(look(0).pos[0]).toBe(0);
    expect(windows.sharedNow()[0]!.over).toBe('ai-1');

    const [movable] = windows.movables();
    movable!.grab!();
    movable!.moveTo(new THREE.Vector3(2, 1.2, 2), 0.5);
    movable!.drop!();
    expect(look(0)).toMatchObject({ pos: [2, 1.2, 2] });
    expect(windows.sharedNow()[0]!.over).toBeUndefined();
    // So it is after a reload too.
    const after = page();
    after.update(new THREE.Vector3(0, 1.6, 0));
    expect(after.poseOf('c1')!.pos).toEqual([2, 1.2, 2]);

    windows.close('c1');
    expect([windows.isOpen('c1'), look(0).pos[0], look(0).pos[2]]).toEqual([true, 0, -2]);
    windows.close('c1');
    expect(windows.isOpen('c1')).toBe(false);

    windows.open('c1', place());
    there = false;
    windows.bodyGone('c1');
    expect(windows.isOpen('c1')).toBe(false);
  });

  it('hangs the friend’s over their agent’s head, turned to this player', () => {
    const friend = new FriendChatWindows({ over: (puppet, out) => (out.set(0, 1.9, -2), puppet === 'ai-7') });
    const told = { type: 'chat_window' as const, peer_id: 1, key: 'c1', open: true as const, title: 'Lamp', pos: [0, 2, -2] as [number, number, number], yaw: 3, lines: [] };
    const turnFor = (x: number): number => {
      friend.update(new THREE.Vector3(x, 1.6, 0));
      const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(friend.group.children[0]!.quaternion);
      return Math.atan2(normal.x, normal.z);
    };
    friend.apply({ ...told, over: 'ai-7' }, 'Abe');
    expect([turnFor(2), turnFor(-2)].map((n) => Math.round(n * 100) / 100)).toEqual([0.79, -0.79]);
    // Put elsewhere by its owner, it stands as they turned it; so does one of a page from before.
    friend.apply(told, 'Abe');
    expect(turnFor(2)).toBeCloseTo(3);
  });

  it('shows what the other player shares, supports independent or shared scrolling, N-1 payloads, and streamed traces', () => {
    const friend = new FriendChatWindows();
    const lines = long.map((m) => ({ agent: true, who: 'Claude', text: m.text, id: m.id }));
    const at = new THREE.Vector3(0, 1.5, 0);
    const ahead = new THREE.Vector3(0, 0, -1);

    // shared_scroll: false — scrolls independently and asks for older lines instead of echoing scroll to owner.
    friend.apply({ type: 'chat_window', peer_id: 1, key: 'c1', open: true, title: 'Lamp', pos: [0, 1.5, -1], yaw: 0, lines, size: [20, 8], shared_scroll: false }, 'Abe');
    expect([friend.count, friend.group.children.length]).toEqual([1, 1]);
    expect(friend.aim(at, ahead)).toBeCloseTo(1, 5);
    friend.scroll(-2000);
    expect(friend.takeScrolls(1000)).toEqual([]);
    expect(friend.takeOlder(1000)).toEqual([{ key: 'c1', before: 1 }]);

    // applyTrace attaches thoughts and logs to the shared window.
    friend.applyTrace({ type: 'chat_trace', peer_id: 1, key: 'c1', reset: true, pieces: [{ seq: 1, at_ms: 2, kind: 'thought', text: 'checking' }] });
    friend.apply({ type: 'chat_window', peer_id: 1, key: 'c1', open: false }, 'Abe');

    // shared_scroll: true — echoes scroll offset to the owner.
    friend.apply({ type: 'chat_window', peer_id: 1, key: 'c3', open: true, title: 'Synced', pos: [0, 1.5, -1], yaw: 0, lines, size: [20, 8], up: 2, shared_scroll: true }, 'Abe');
    expect(friend.aim(at, ahead)).toBeCloseTo(1, 5);
    friend.scroll(-100);
    expect(friend.takeScrolls(1200)).toEqual([{ key: 'c3', up: 4 }]);
    friend.apply({ type: 'chat_window', peer_id: 1, key: 'c3', open: false }, 'Abe');

    // N-1 payload with `up` and no `shared_scroll` stays synced.
    friend.apply({ type: 'chat_window', peer_id: 1, key: 'c2', open: true, title: 'Old', pos: [0, 1.5, -1], yaw: 0, lines, size: [20, 8], up: 2 }, 'Abe');
    expect(friend.aim(at, ahead)).toBeCloseTo(1, 5);
    friend.scroll(-100);
    expect(friend.takeScrolls(1400)).toEqual([{ key: 'c2', up: 4 }]);
    friend.apply({ type: 'chat_window', peer_id: 1, key: 'c2', open: false }, 'Abe');
    expect([friend.count, friend.group.children.length]).toEqual([0, 0]);
  });
});

describe('PanelStack', () => {
  const panel = (dist: number | null) => {
    const calls: string[] = [];
    const p: ScenePanel & { calls: string[]; dist: number | null } = {
      calls,
      dist,
      intersect() {
        return p.dist;
      },
      aim() {
        calls.push('aim');
        return p.dist;
      },
      clearAim: () => void calls.push('clear'),
      press() {
        calls.push('press');
        return true;
      },
      release: () => void calls.push('release'),
      scroll: (dy) => void calls.push(`scroll ${dy}`),
    };
    return p;
  };
  const v = {} as THREE.Vector3;

  it('gives the pointer to the nearest panel, and keeps it with the one that is held', () => {
    const far = panel(3);
    const near = panel(1);
    const stack = new PanelStack(() => [far, near]);
    expect(stack.intersect(v, v)).toBe(1);
    expect(stack.aim(v, v)).toBe(1);
    expect(stack.press()).toBe(true);
    stack.scroll(2);
    expect(near.calls).toEqual(['aim', 'press', 'scroll 2']);
    // The other one comes nearer while this one is held: it stays with the held one.
    far.dist = 0.5;
    expect(stack.aim(v, v)).toBe(1);
    stack.release();
    expect(stack.aim(v, v)).toBe(0.5);
    expect(near.calls).toEqual(['aim', 'press', 'scroll 2', 'aim', 'release', 'clear']);
    expect(far.calls).toEqual(['aim']);
    far.dist = near.dist = null;
    expect(stack.aim(v, v)).toBeNull();
    expect(stack.press()).toBe(false);
  });
});
