/**
 * The two players' screens and panels, as far as one touches the other's or their own: where our pointer
 * is and what it presses, the pointer the friend is shown, our panels they are shown (ui/share.ts) and the
 * use of each other's (panelGuest.ts). main.ts wires it to the scene and the connection.
 */
import type { ControlMessage } from '../protocol/controlMessages.ts';
import type { LobbyScene, ScreenHit } from '../scene/lobbyScene.ts';
import type { GuestInput } from '../ui/guest.ts';
import { SharedElements } from '../ui/share.ts';
import type { FriendScreen } from '../net/screenChannel.ts';
import type { LocalScreenControls } from './localScreenControls.ts';
import { createPanelGuest, type PanelGuestOptions } from './panelGuest.ts';
import type { PinnedPanels } from './pinnedPanels.ts';

export interface ScreenLinkOptions {
  peerId: () => number;
  remotePeerId: () => number;
  remoteName: () => string;
  /** The connection to the friend is up. */
  connected: () => boolean;
  send: (msg: ControlMessage) => void;
  say: (text: string) => void;
  /** Every element of the room that could be shared. */
  elements: ConstructorParameters<typeof SharedElements>[0];
  // The rest is made after this; nothing here is reached before it is.
  scene: () => Pick<LobbyScene, 'screens' | 'inVR' | 'isFlatDraggingScreen' | 'updateRemotePointer'>;
  controls: () => Pick<LocalScreenControls, 'focus' | 'input' | 'share' | 'hearFriend'>;
  pinned: () => Pick<PinnedPanels, 'has' | 'point' | 'button' | 'scroll' | 'usable' | 'guest'>;
  field: PanelGuestOptions['field'];
  blurRoomField: () => void;
  /** A screen of this PC was pressed or scrolled. */
  screenTouched: () => void;
}

/** A moving pointer is told of at most this often. */
const POINTER_MS = 33;

export function createScreenLink(opts: ScreenLinkOptions) {
  const shared = new SharedElements(opts.elements, opts.connected);
  // What the friend can use of ours: the room's windows, and a panel that stands as a screen.
  const usable = {
    guest: (id: string, input: GuestInput): boolean => opts.pinned().guest(id, input) || shared.guest(id, input),
    usable: (id: string): boolean => opts.pinned().usable(id) || shared.usable(id),
  };
  const guest = createPanelGuest({ peerId: opts.peerId, remoteName: opts.remoteName, send: opts.send, shared: usable, field: opts.field, scene: opts.scene, say: opts.say });

  let pointerHit: ScreenHit | null = null;
  let pointerDirty = false;
  let lastPointerTxMs = 0;

  function flushPointer(nowMs: number, force = false): void {
    if (!pointerDirty || (!force && nowMs - lastPointerTxMs < POINTER_MS)) return;
    pointerDirty = false;
    lastPointerTxMs = nowMs;
    const hit = pointerHit;
    opts.send({
      type: 'pointer',
      peer_id: opts.peerId(),
      visible: hit !== null,
      u: hit?.u ?? 0,
      v: hit?.v ?? 0,
      screen_owner_peer_id: hit?.screen === 'local' ? opts.peerId() : opts.remotePeerId(),
      // A friend's one screen from an older build has no id of its own.
      ...(hit?.id ? { screen_id: hit.id } : {}),
    });
    // Never warp the physical mouse while merely hovering in flatscreen 2D Chrome.
    if (hit && (opts.scene().inVR || opts.scene().isFlatDraggingScreen)) {
      opts.controls().input(hit, { action: 'move' });
    }
  }

  return {
    /** Our panels that the friend is shown. */
    shared,

    /** What the scene tells of our pointer, trigger and stick on a screen. */
    events: {
      onScreenPointer(hit: ScreenHit | null): void {
        const pinned = opts.pinned();
        if (hit?.screen === 'local' && pinned.has(hit.id)) pinned.point(hit.id, hit.u, hit.v);
        else pinned.point(null);
        const visibilityChanged = (hit === null) !== (pointerHit === null);
        pointerHit = hit;
        pointerDirty = true;
        guest.pointer(hit);
        if (hit?.screen === 'local') opts.controls().focus(hit.id);
        if (visibilityChanged) flushPointer(performance.now(), true);
      },
      onScreenButton(hit: ScreenHit, button: 'left' | 'right', down: boolean): void {
        // A panel of the wrist menu: pressed here, not on a computer.
        const pinned = opts.pinned();
        if (hit.screen === 'local' && pinned.has(hit.id)) {
          if (button === 'left') pinned.button(hit.id, hit.u, hit.v, down);
          return;
        }
        if (down && hit.screen === 'local') {
          opts.blurRoomField();
          if (!opts.scene().inVR && document.activeElement instanceof HTMLElement) document.activeElement.blur();
          opts.controls().focus(hit.id);
          opts.screenTouched();
        }
        opts.controls().input(hit, { action: down ? 'down' : 'up', button });
        if (button === 'left') guest.button(hit, down);
      },
      onScreenScroll(hit: ScreenHit, dy: number): void {
        const pinned = opts.pinned();
        if (hit.screen === 'local' && pinned.has(hit.id)) return pinned.scroll(hit.id, dy);
        if (hit.screen === 'local') opts.screenTouched();
        opts.controls().input(hit, { action: 'scroll', dy });
        guest.scroll(hit, dy);
      },
    },
    /** The screen our pointer is on. */
    pointed: (): ScreenHit | null => pointerHit,
    /** The field of the friend's that what we say is typed into. */
    remoteField: guest.target,
    /** Tells the friend where our pointer now is. */
    flushPointer: (nowMs: number): void => flushPointer(nowMs),

    /** The friend's pointer, or their use of a panel; false for any other message. */
    receive(msg: ControlMessage): boolean {
      if (msg.type !== 'pointer') return guest.receive(msg);
      opts.scene().updateRemotePointer(msg.visible, msg.u, msg.v, msg.screen_owner_peer_id, opts.peerId(), msg.screen_id);
      return true;
    },
    /** The friend's screens changed. */
    show(list: readonly FriendScreen[]): void {
      guest.show(list);
      opts.controls().hearFriend(list);
    },

    /** Once a frame, after the elements were updated. */
    update(worldMs: number): void {
      if (shared.update(worldMs)) opts.controls().share();
      guest.update();
    },
    peerLeft: (): void => {
      guest.peerLeft();
      // Their PC is no longer heard: ours is, when it waited.
      opts.controls().hearFriend([], true);
    },
    dispose(): void {
      shared.dispose();
      guest.dispose();
    },
  };
}
