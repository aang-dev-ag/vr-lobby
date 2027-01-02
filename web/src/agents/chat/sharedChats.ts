/** Conversations that one player lets the other read: the friend's, as windows in the room, and the telling of ours. */
import { Group, type Scene } from 'three';
import type { Session } from '../../app/feature.ts';
import type { ControlMessage } from '../../protocol/controlMessages.ts';
import { ChatShareSender } from './chatShare.ts';
import type { ScenePanel } from '../../ui/scenePanel.ts';
import type { ChatWindows } from './chatWindow.ts';
import type { FriendChatWindows } from './friendChatWindows.ts';

type WindowMessage = Extract<ControlMessage, { type: 'chat_window' }>;
/** After a failed fetch, it is not tried again sooner than this. */
const RETRY_MS = 30_000;

export interface SharedChatsDeps {
  session: Session;
  scene: Scene;
  /** The player's own conversation windows. */
  own: Pick<ChatWindows, 'sharedNow' | 'applyScroll'>;
  onLink: (href: string, label: string) => void;
}

export function createSharedChats({ session, scene, own, onLink }: SharedChatsDeps) {
  /** The friend's, where they put them: what draws them is fetched with their first. */
  let theirs: FriendChatWindows | null = null;
  const group = new Group();
  group.name = 'friend-windows';
  scene.add(group);
  /** What they told before that was here. */
  let told: WindowMessage[] = [];
  let triedAt = -Infinity;
  let disposed = false;
  const fetchWindows = (): void => {
    if (theirs || performance.now() - triedAt < RETRY_MS) return;
    triedAt = performance.now();
    import('./friendChatWindows.ts').then((module) => {
      if (disposed || theirs) return;
      theirs = new module.FriendChatWindows({ onLink });
      group.add(theirs.group);
      for (const msg of told.splice(0)) theirs.apply(msg, session.friendName);
    }, (err: unknown) => console.warn('[vr-lobby] the windows of the friend are not available:', err));
  };
  const windows: ScenePanel & { readonly group: Group; update(): void } = {
    group,
    intersect: (origin, direction, holding) => theirs?.intersect(origin, direction, holding) ?? null,
    aim: (origin, direction) => theirs?.aim(origin, direction) ?? null,
    clearAim: () => theirs?.clearAim(),
    press: () => theirs?.press() ?? false,
    release: () => theirs?.release(),
    scroll: (dy) => theirs?.scroll(dy),
    update() {
      if (theirs) theirs.update();
      else if (told.length > 0) fetchWindows();
    },
  };
  const sender = new ChatShareSender();

  return {
    windows,
    peerArrived: (): void => sender.reset(),
    /** False when the message is not about conversations. */
    receive(msg: ControlMessage): boolean {
      if (msg.type === 'chat_window') {
        if (msg.peer_id === session.localPeerId) return true;
        if (theirs) theirs.apply(msg, session.friendName);
        else {
          told.push(msg);
          fetchWindows();
        }
        return true;
      }
      if (msg.type === 'chat_scroll') {
        if (msg.owner === session.localPeerId && msg.peer_id !== session.localPeerId) own.applyScroll(msg.key, msg.up);
        return true;
      }
      return false;
    },
    /** Only the windows whose button says "shared", and only while they show here. */
    share(): void {
      if (session.remotePeerId === session.localPeerId) return;
      const now = performance.now();
      sender.tick(now, own.sharedNow(), session.localPeerId, session.localName, (msg) => session.send(msg));
      // Scrolling the other player's window scrolls it for them as well.
      for (const { key, up } of theirs?.takeScrolls(now) ?? []) {
        session.send({ type: 'chat_scroll', peer_id: session.localPeerId, owner: session.remotePeerId, key, up });
      }
    },
    peerLeft(): void {
      told = [];
      theirs?.clear();
      sender.reset();
    },
    dispose(): void {
      disposed = true;
      theirs?.dispose();
      group.removeFromParent();
    },
  };
}
