/**
 * The puppets of this player's T3 Code threads, as the friend is told of them: like a persona that runs here, with
 * its body, and granted, so that the friend faces it and speaks by the same voice messages (voiceRelay.ts). The two
 * players trust each other with this, so nothing is asked. No new message: a friend's page that hears personas
 * hears these.
 */

export const THREAD_PREFIX = 'guest:';

export interface ThreadPuppets {
  /** Those that stand in the room now; `agent`: whom a request for it names. */
  list: () => Array<{ agent: string; name: string; body: string }>;
  say: (agent: string, text: string) => void;
}

export function threadState(threads: ThreadPuppets | undefined) {
  const list = threads?.list() ?? [];
  return {
    running: list.map((t) => ({ id: `${THREAD_PREFIX}${t.agent}`, name: t.name, rev: 0, bodies: [t.body] })),
    granted: list.map((t) => ({ id: `${THREAD_PREFIX}${t.agent}`, rev: 0 })),
    /** Differs where the friend has to be told again. */
    key: list.map((t) => `${t.agent} ${t.name} ${t.body}`).join(';'),
  };
}

/** The agent of the thread puppet that `id` of a voice message names, or none. */
export function threadOf(threads: ThreadPuppets | undefined, id: string): string | undefined {
  if (!id.startsWith(THREAD_PREFIX)) return undefined;
  return threads?.list().find((t) => `${THREAD_PREFIX}${t.agent}` === id)?.agent;
}
