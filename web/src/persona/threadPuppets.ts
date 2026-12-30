/**
 * The puppets of this player's agents that are no personas (T3 Code threads, and programs that connected by
 * themselves), as the friend is told of them: like a persona that runs here, with its body, and granted, so that the
 * friend faces it and speaks by the same voice messages (voiceRelay.ts). The two players trust each other, so nothing
 * is asked. No new message: a friend's page that hears personas hears these.
 */

export const THREAD_PREFIX = 'guest:';
/** An agent that is no thread. A page from before it lists such a one under the wrong kind, and speaks to it all the same. */
export const AGENT_PREFIX = 'agent:';

export interface ThreadPuppets {
  /** Those that stand in the room now; `agent`: whom a request for it names. */
  list: () => Array<{ agent: string; name: string; body: string; thread?: boolean }>;
  say: (agent: string, text: string) => void;
}

const idOf = (t: { agent: string; thread?: boolean }): string => `${t.thread === false ? AGENT_PREFIX : THREAD_PREFIX}${t.agent}`;

export function threadState(threads: ThreadPuppets | undefined) {
  const list = threads?.list() ?? [];
  return {
    running: list.map((t) => ({ id: idOf(t), name: t.name, rev: 0, bodies: [t.body] })),
    granted: list.map((t) => ({ id: idOf(t), rev: 0 })),
    /** Differs where the friend has to be told again. */
    key: list.map((t) => `${t.agent} ${t.name} ${t.body}`).join(';'),
  };
}

/** The agent of the puppet that `id` of a voice message names, or none. */
export function threadOf(threads: ThreadPuppets | undefined, id: string): string | undefined {
  return threads?.list().find((t) => idOf(t) === id)?.agent;
}
