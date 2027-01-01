import { describe, expect, it, vi } from 'vitest';
import type { ControlMessage } from '../protocol/controlMessages.ts';
import type { ScreenHit } from '../scene/lobbyScene.ts';
import { createScreenLink } from './screenLink.ts';

const hit = (screen: 'local' | 'remote', id: string): ScreenHit => ({ screen, id, u: 0.25, v: 0.75 });

function make() {
  const sent: ControlMessage[] = [];
  const controls = { focus: vi.fn(), input: vi.fn(), share: vi.fn(), hearFriend: vi.fn() };
  const pinned = { has: (id: string) => id === 'pin', point: vi.fn(), button: vi.fn(), scroll: vi.fn(), usable: () => false, guest: () => false };
  const updateRemotePointer = vi.fn();
  const screenTouched = vi.fn();
  const link = createScreenLink({
    peerId: () => 1,
    remotePeerId: () => 0,
    remoteName: () => 'Friend',
    connected: () => true,
    send: (m) => sent.push(m),
    say: () => {},
    elements: () => [],
    scene: () => ({ screens: {} as never, inVR: true, isFlatDraggingScreen: false, updateRemotePointer }),
    controls: () => controls,
    pinned: () => pinned,
    field: () => null,
    blurRoomField: () => {},
    screenTouched,
  });
  return { link, sent, controls, pinned, updateRemotePointer, screenTouched };
}

describe('screen link', () => {
  it('tells the friend at once when the pointer appears, then at most every 33 ms', () => {
    const { link, sent, controls } = make();
    link.events.onScreenPointer(hit('local', 'w'));
    expect(sent).toEqual([{ type: 'pointer', peer_id: 1, visible: true, u: 0.25, v: 0.75, screen_owner_peer_id: 1, screen_id: 'w' }]);
    expect(controls.input).toHaveBeenCalledWith(hit('local', 'w'), { action: 'move' });
    link.events.onScreenPointer(hit('remote', 'r'));
    link.flushPointer(performance.now());
    expect(sent).toHaveLength(1);
    link.flushPointer(performance.now() + 40);
    expect(sent[1]).toMatchObject({ screen_owner_peer_id: 0, screen_id: 'r' });
    expect(link.pointed()).toEqual(hit('remote', 'r'));
  });

  it('keeps presses on a pulled panel off the computer', () => {
    const { link, controls, pinned, screenTouched } = make();
    link.events.onScreenButton(hit('local', 'pin'), 'left', true);
    link.events.onScreenScroll(hit('local', 'pin'), 2);
    expect(pinned.button).toHaveBeenCalledWith('pin', 0.25, 0.75, true);
    expect(pinned.scroll).toHaveBeenCalledWith('pin', 2);
    expect(controls.input).not.toHaveBeenCalled();
    expect(screenTouched).not.toHaveBeenCalled();
  });

  it('takes the friend’s pointer and leaves other messages', () => {
    const { link, updateRemotePointer } = make();
    expect(link.receive({ type: 'pointer', peer_id: 0, visible: true, u: 0.1, v: 0.2, screen_owner_peer_id: 1, screen_id: 'w' })).toBe(true);
    expect(updateRemotePointer).toHaveBeenCalledWith(true, 0.1, 0.2, 1, 1, 'w');
    expect(link.receive({ type: 'chat_scroll', peer_id: 0, owner: 1, key: 'k', up: 1 })).toBe(false);
  });
});
