/**
 * The puppets of T3 Code threads (docs/AGENT-LAYERS.md, "Guests"). A thread that names itself when it takes a
 * puppet keeps it until it is settled, and what a player says to the puppet goes to the thread as a message.
 * Here is what that asks of T3 Code; the hub (sessions.ts) keeps who the guests are.
 */
import type { GuestThread, StoredGuest } from '../contracts.ts';
import { readThreadState } from '../t3/threadState.ts';
import type { CallT3 } from '../t3/watcher.ts';
import { ONLY_NEW } from './instructions.ts';
import { playerTitle, type PlayerSide } from '../../ui/guest.ts';

export type { GuestThread, StoredGuest };

/** How long a puppet shows that a message is on its way to an answer. */
export const AWAIT_REPLY_MS = 10 * 60_000;
/** How often each thread is looked at, so that its puppet says soon when the work starts and ends. */
export const GUEST_CHECK_MS = 5_000;
/** A message just sent has this long to start a run before an idle thread means there is nothing to wait for. */
export const RUN_START_MS = 15_000;
export const THREAD_ID_RE = /^[A-Za-z0-9:._-]{1,128}$/;

export interface ThreadLink {
  send(thread: GuestThread, message: string): Promise<void>;
  settle(thread: GuestThread): Promise<void>;
  /** Stops the run under way; does nothing to an idle thread. */
  interrupt(thread: GuestThread, reason: string): Promise<void>;
  /** `over`: settled or archived, so its puppet leaves. `working`: a run of it is under way. */
  look(thread: GuestThread): Promise<'over' | 'working' | 'idle'>;
}

export interface GuestOptions {
  stored: readonly StoredGuest[];
  save: (guests: StoredGuest[]) => void;
  link: ThreadLink;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const target = (thread: GuestThread): Record<string, string> => ({
  threadId: thread.thread_id,
  ...(thread.environment_id !== undefined ? { environmentId: thread.environment_id } : {}),
});

export function createThreadLink(options: { endpoint: () => string | null; open: (endpoint: string) => Promise<CallT3> }): ThreadLink {
  const open = async (): Promise<CallT3> => {
    const endpoint = options.endpoint();
    if (endpoint === null) throw new Error('the bridge has no endpoint "t3" for T3 Code');
    return options.open(endpoint);
  };
  return {
    async send(thread, message) {
      await (await open())('t3_thread_send', { ...target(thread), message, mode: 'auto' });
    },
    async interrupt(thread, reason) {
      await (await open())('t3_thread_interrupt', { ...target(thread), reason });
    },
    async settle(thread) {
      await (await open())('t3_thread_organize', { ...target(thread), action: 'settle' });
    },
    async look(thread) {
      const text = await (await open())('t3_thread_read', { ...target(thread), limit: 1, maxCharsPerItem: 200 });
      const reply: unknown = JSON.parse(text);
      const read = isObject(reply) ? reply['thread'] : null;
      if (isObject(read) && (read['settled'] === true || read['archived'] === true)) return 'over';
      return readThreadState(text).phase === 'working' ? 'working' : 'idle';
    },
  };
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** What the thread is sent when a player speaks to its puppet. */
export function guestMessage(name: string, thread: GuestThread, said: string, pointingAt?: string, player: PlayerSide = 'mine'): string {
  const environment = thread.environment_id !== undefined ? `, environment_id ${JSON.stringify(thread.environment_id)}` : '';
  return [
    `[VR lobby] ${capital(playerTitle(player))}, said to your puppet: ${JSON.stringify(said)}${pointingAt !== undefined ? ` (pointing at ${JSON.stringify(pointingAt)})` : ''}`,
    `Answer through the puppet: first call lobby_set_name with name ${JSON.stringify(name)}, thread_id ${JSON.stringify(thread.thread_id)}${environment}, then lobby_say a few words at once and do what was asked. Another lobby_say is optional: ${ONLY_NEW}.`,
  ].join('\n');
}

/** Why a message did not reach a thread, in words for the player. */
export function sendFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('mode_escalation_denied') || /answered 40[13]\b/.test(message)) {
    return 'Not sent: the lobby may not write to this thread. Its T3 Code sign-in needs full access (minimal-bridge/README.md).';
  }
  return `Not sent: T3 Code could not be reached (${message.slice(0, 120)}).`;
}
