/**
 * The limits of the MCP server's own state and arguments that no other part of the page enforces.
 * Those of the room come from where the page does (world/types.ts and others).
 */

/** UTF-16 code units in one `chat_say`, as `MAX_SAY_CHARS` of agents/agentLink.ts (schema.test.ts holds them equal). */
export const MAX_SAY_CHARS = 500;
/** As `MAX_REQUEST_CHARS` of agents/agentLink.ts. */
export const MAX_REQUEST_CHARS = 100_000;
/** Pictures that go with a request after the first one. */
export const MAX_MORE_PICTURES = 3;
/** Player requests that wait for an agent, at most. */
export const MAX_QUEUED_REQUESTS = 50;
/** World notices that wait for `world_get_events`, at most. */
export const MAX_EVENTS = 500;
export const DEFAULT_EVENTS = 100;
/** `chat_next` waits this long, in seconds. */
export const MAX_WAIT_S = 300;
export const DEFAULT_WAIT_S = 60;

export const MAX_BEHAVIORS = 64;
export const MAX_SCRIPT_CHARS = 65_536;
export const MAX_ABOUT_CHARS = 300;
export const MAX_BEHAVIOR_VARS = 16;
/** The friend's page is taken to have no behaviors once it has been silent for that long. */
export const FRIEND_TIMEOUT_MS = 4000;

/** An agent that was killed never says goodbye: it stops counting after this long without a sign of life. */
export const AGENT_QUIET_MS = 5 * 60_000;
/** Shorter than that, an agent with no call open is marked as silent: it may be thinking, or gone. */
export const AGENT_SILENT_MS = 60_000;
export const RECOUNT_MS = 30_000;

/** How long a task may answer after its player spoke to it, where other agents lead (`agent_set_lead`). */
export const REPLY_FOR_MS = 5 * 60_000;
/** What was said to an agent that has not taken it by then goes to the agents that lead. */
export const HAND_OVER_AFTER_MS = 60_000;
export const HAND_OVER_CHECK_MS = 5000;
/** A note of `agent_set_task` is as long as a line of the conversation gets on the page. */
export const MAX_NOTE_CHARS = 4000;
export const MAX_THREAD_CHARS = 80;

/** How long the page has for an op; more for what a puppet has to walk to first, and for storing a file. */
export const OP_TIMEOUT_MS = 5000;
export const MOVE_TIMEOUT_MS = 15_000;
export const PUT_TIMEOUT_MS = 30_000;
/** For reading and offering a shared file, which may have 500 MB. */
export const SHARE_TIMEOUT_MS = 300_000;
