/** Conversations that one player lets the other read: the friend's, as windows in the room, and the telling of ours. */
import { Group, type Scene, type Vector3 } from 'three';
import type { Session } from '../../app/feature.ts';
import type { ControlMessage, ControlOf } from '../../protocol/controlMessages.ts';
import type { ScenePanel } from '../../ui/scenePanel.ts';
import type { UiWindow } from '../../ui/window.ts';
import type { ChatShareSender } from './chatShare.ts';
import type { ChatTraceSender } from './chatTraceShare.ts';
import type { ChatWindows } from './chatWindow.ts';
import type { FriendChatWindows } from './friendChatWindows.ts';

type WindowMessage = Extract<ControlMessage, { type: 'chat_window' }>;
type TraceMessage = ControlOf<'chat_trace'>;
/** After a failed fetch, it is not tried again sooner than this. */
const RETRY_MS = 30_000;

export interface SharedChatsDeps {
  session: Session;
  scene: Scene;
  /** The player's own conversation windows. */
  own: Pick<ChatWindows, 'sharedNow' | 'applyScroll'>;
  onLink: (href: string, label: string) => void;
  /** Where a window over that puppet of the friend's may be (`PuppetView.hangPanel`). */
  over: (puppet: string, out: Vector3) => boolean;
}

export function createSharedChats({ session, scene, own, onLink, over }: SharedChatsDeps) {
  /** The friend's, where they put them: what draws them is fetched with their first. */
  let theirs: FriendChatWindows | null = null;
  const group = new Group();
  group.name = 'friend-windows';
  scene.add(group);
  /** What they told before that was here. */
  let told: WindowMessage[] = [];
  let toldTraces: TraceMessage[] = [];
  let triedAt = -Infinity;
  let disposed = false;
  const fetchWindows = (): void => {
    if (theirs || performance.now() - triedAt < RETRY_MS) return;
    triedAt = performance.now();
    import('./friendChatWindows.ts').then((module) => {
      if (disposed || theirs) return;
      theirs = new module.FriendChatWindows({ onLink, over });
      group.add(theirs.group);
      for (const msg of told.splice(0)) theirs.apply(msg, session.friendName);
      for (const msg of toldTraces.splice(0)) theirs.applyTrace(msg);
    }, (err: unknown) => console.warn('[vr-lobby] the windows of the friend are not available:', err));
  };
  const windows: ScenePanel & { readonly group: Group; hanging(): Iterable<UiWindow>; update(head: Vector3): void } = {
    group,
    intersect: (origin, direction, holding) => theirs?.intersect(origin, direction, holding) ?? null,
    aim: (origin, direction) => theirs?.aim(origin, direction) ?? null,
    clearAim: () => theirs?.clearAim(),
    press: () => theirs?.press() ?? false,
    release: () => theirs?.release(),
    scroll: (dy) => theirs?.scroll(dy),
    hanging: () => theirs?.hanging() ?? [],
    update(head) {
      if (theirs) theirs.update(head);
      else if (told.length > 0 || toldTraces.length > 0) fetchWindows();
    },
  };
  const once = <T>(load: () => Promise<T>, set: (v: T) => void): (() => void) => {
    let active = false;
    let done = false;
    return () => {
      if (done || active) return;
      active = true;
      void load().then(
        (v) => {
          done = true;
          active = false;
          set(v);
        },
        () => {
          active = false;
        },
      );
    };
  };
  let sender: ChatShareSender | null = null;
  let traceSender: ChatTraceSender | null = null;
  let peerTakesTrace = false;
  const ensureSender = once(() => import('./chatShare.ts').then((m) => new m.ChatShareSender()), (v) => (sender = v));
  const ensureTraceSender = once(() => import('./chatTraceShare.ts').then((m) => new m.ChatTraceSender()), (v) => (traceSender = v));

  return {
    windows,
    peerArrived(takesTrace = false): void {
      peerTakesTrace = takesTrace;
      sender?.reset();
      traceSender?.reset();
      ensureSender();
      if (takesTrace) ensureTraceSender();
    },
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
      if (msg.type === 'chat_trace') {
        if (msg.peer_id === session.localPeerId) return true;
        if (theirs) theirs.applyTrace(msg);
        else {
          toldTraces.push(msg);
          fetchWindows();
        }
        return true;
      }
      if (msg.type === 'chat_scroll') {
        if (msg.owner === session.localPeerId && msg.peer_id !== session.localPeerId) own.applyScroll(msg.key, msg.up);
        return true;
      }
      if (msg.type === 'chat_older') {
        if (msg.owner === session.localPeerId && msg.peer_id !== session.localPeerId) {
          const found = own.sharedNow().find((w) => w.key === msg.key);
          if (found) sender?.sendOlder(found, msg.before, session.localPeerId, session.localName, (m) => session.send(m));
        }
        return true;
      }
      return false;
    },
    /** Only the windows that are shared, and only while they show here. */
    share(): void {
      if (session.remotePeerId === session.localPeerId) return;
      const now = performance.now();
      const shared = own.sharedNow();
      sender?.tick(now, shared, session.localPeerId, session.localName, (msg) => session.send(msg));
      if (peerTakesTrace) {
        traceSender?.tick(
          now,
          shared.map((w) => ({ key: w.key, trace: w.trace ?? [] })),
          session.localPeerId,
          peerTakesTrace,
          (msg) => session.send(msg),
        );
      }
      // Scrolling the other player's window scrolls it for them only when they enabled shared scroll.
      for (const { key, up } of theirs?.takeScrolls(now) ?? []) {
        session.send({ type: 'chat_scroll', peer_id: session.localPeerId, owner: session.remotePeerId, key, up });
      }
      if (peerTakesTrace) {
        for (const { key, before } of theirs?.takeOlder(now) ?? []) {
          session.send({ type: 'chat_older', peer_id: session.localPeerId, owner: session.remotePeerId, key, before });
        }
      }
    },
    peerLeft(): void {
      peerTakesTrace = false;
      told = [];
      toldTraces = [];
      theirs?.clear();
      sender?.reset();
      traceSender?.reset();
    },
    dispose(): void {
      disposed = true;
      theirs?.dispose();
      group.removeFromParent();
    },
  };
}
