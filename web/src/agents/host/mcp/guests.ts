/**
 * The puppets of T3 Code threads (docs/AGENT-LAYERS.md, "Guests"). A thread that gives its id when it takes a
 * puppet is called by its title, also after a retitle, keeps the puppet until it is settled, and what a player says to the puppet goes to the thread as a message.
 * Here is what that asks of T3 Code; the hub (sessions.ts) keeps who the guests are.
 */
import type { GuestThread, StoredGuest } from '../../../minimalBridge/contracts.ts';
import { MAX_AGENT_NAME_CHARS } from '../../../world/agentChat.ts';
import { readThreadState } from '../t3/threadState.ts';
import type { CallT3 } from '../t3/watcher.ts';
import { ONLY_NEW } from './instructions.ts';
import { playerTitle, type PlayerSide } from '../../../ui/guest.ts';

export type { GuestThread, StoredGuest };

/** How long a puppet shows that a message is on its way to an answer. */
export const AWAIT_REPLY_MS = 10 * 60_000;
/** How often each thread is looked at, so that its puppet says soon when the work starts and ends. */
export const GUEST_CHECK_MS = 5_000;
/** A message just sent has this long to start a run before an idle thread means there is nothing to wait for. */
export const RUN_START_MS = 15_000;
export const THREAD_ID_RE = /^[A-Za-z0-9:._-]{1,128}$/;
/** How long `agent_set_name` waits for the title before it answers; the next look brings it then. */
export const TITLE_WAIT_MS = 3_000;
/** What a thread's puppet is called while its title cannot be read and it gave no name. */
export const UNTITLED_GUEST = 'T3 thread';

export interface ThreadLook {
  state: 'over' | 'working' | 'idle';
  title?: string;
}

/** A thread's title as a puppet's name: cut to size, at a word where one ends late enough. */
export function guestName(title: string): string {
  const clean = title.replace(/[\p{C}\s]+/gu, ' ').trim();
  if (clean.length <= MAX_AGENT_NAME_CHARS) return clean;
  let cut = '';
  // By character, so that half of an emoji is not left.
  for (const char of clean) {
    if (cut.length + char.length >= MAX_AGENT_NAME_CHARS) break;
    cut += char;
  }
  const word = clean.charAt(cut.length) === ' ' ? cut.length : cut.lastIndexOf(' ');
  return `${(word >= MAX_AGENT_NAME_CHARS / 2 ? cut.slice(0, word) : cut).trimEnd()}…`;
}

export interface ThreadLink {
  send(thread: GuestThread, message: string): Promise<void>;
  settle(thread: GuestThread): Promise<void>;
  look(thread: GuestThread): Promise<ThreadLook>;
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
    async settle(thread) {
      await (await open())('t3_thread_organize', { ...target(thread), action: 'settle' });
    },
    async look(thread) {
      const text = await (await open())('t3_thread_read', { ...target(thread), limit: 1, maxCharsPerItem: 200 });
      const reply: unknown = JSON.parse(text);
      const read = isObject(reply) ? reply['thread'] : null;
      if (isObject(read) && (read['settled'] === true || read['archived'] === true)) return { state: 'over' };
      const { phase } = readThreadState(text);
      const title = isObject(read) && typeof read['title'] === 'string' ? guestName(read['title']) : '';
      return { state: phase === 'working' ? 'working' : 'idle', ...(title ? { title } : {}) };
    },
  };
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** What the thread is sent when a player speaks to its puppet. */
export function guestMessage(name: string, thread: GuestThread, said: string, pointingAt?: string, player: PlayerSide = 'mine'): string {
  const environment = thread.environment_id !== undefined ? `, environment_id ${JSON.stringify(thread.environment_id)}` : '';
  return [
    `[VR lobby] ${capital(playerTitle(player))}, said to your puppet: ${JSON.stringify(said)}${pointingAt !== undefined ? ` (pointing at ${JSON.stringify(pointingAt)})` : ''}`,
    `Answer through the puppet, ${JSON.stringify(name)}: first call agent_set_name with thread_id ${JSON.stringify(thread.thread_id)}${environment}, then chat_say a few words at once and do what was asked. Another chat_say is optional: ${ONLY_NEW}.`,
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
