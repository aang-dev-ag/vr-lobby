/** Conversations that one player lets the other read: the friend's, as windows in the room, and the telling of ours. */
import type { Scene } from 'three';
import type { Session } from '../../app/feature.ts';
import type { ControlMessage } from '../../protocol/controlMessages.ts';
import { ChatShareSender } from './chatShare.ts';
import { FriendChatWindows, type ChatWindows } from './chatWindow.ts';

export interface SharedChatsDeps {
  session: Session;
  scene: Scene;
  /** The player's own conversation windows. */
  own: Pick<ChatWindows, 'sharedNow' | 'applyScroll'>;
  onLink: (href: string, label: string) => void;
}

export function createSharedChats({ session, scene, own, onLink }: SharedChatsDeps) {
  /** The friend's, where they put them. */
  const windows = new FriendChatWindows({ onLink });
  scene.add(windows.group);
  const sender = new ChatShareSender();

  return {
    windows,
    peerArrived: (): void => sender.reset(),
    /** False when the message is not about conversations. */
    receive(msg: ControlMessage): boolean {
      if (msg.type === 'chat_window') {
        if (msg.peer_id !== session.localPeerId) windows.apply(msg, session.friendName);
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
      for (const { key, up } of windows.takeScrolls(now)) {
        session.send({ type: 'chat_scroll', peer_id: session.localPeerId, owner: session.remotePeerId, key, up });
      }
    },
    peerLeft(): void {
      windows.clear();
      sender.reset();
    },
    dispose: (): void => windows.dispose(),
  };
}
