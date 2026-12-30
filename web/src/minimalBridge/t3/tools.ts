/**
 * The tools a hosted conversation asks to be told about T3 Code threads with. They are offered only
 * while the bridge has an endpoint for T3 Code, and only to the player's own agent and assistant: what
 * a thread says is the player's, and a persona may be talked to by the friend.
 */
import { WorldError } from '../../world/types.ts';
import type { McpSession, McpToolDefinition, McpToolProvider, McpToolResult } from '../contracts.ts';
import type { ThreadWatcher } from './watcher.ts';

const schema = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const THREAD_ID = { type: 'string', description: 'The threadId as T3 Code gives it.' };

const THREAD_TOOLS: McpToolDefinition[] = [
  {
    name: 'thread_watch',
    description:
      'Be woken when a T3 Code thread ends its turn, fails or waits for an answer or approval, also after later turns. Call it for each thread you start or send to, then end your turn: do not wait or poll. Reports what the thread is doing now.',
    inputSchema: schema({ thread_id: THREAD_ID, environment_id: { type: 'string', description: 'Only for a thread on a linked environment.' } }, ['thread_id']),
  },
  {
    name: 'thread_unwatch',
    description: 'Stops watching one T3 Code thread, or all of yours with all: true.',
    inputSchema: schema({ thread_id: THREAD_ID, all: { type: 'boolean' } }),
  },
  {
    name: 'thread_watches',
    description: 'Lists the T3 Code threads you are watching, with the error of one that cannot be read.',
    inputSchema: schema({}),
  },
];

export const isThreadTool = (name: string): boolean => THREAD_TOOLS.some((t) => t.name === name);

/** What the opening prompt says about watching, or empty when there is nothing to watch with. */
export function aboutThreads(watcher: ThreadWatcher, convo: string): string {
  if (!watcher.available()) return '';
  const watched = watcher.list(convo).map((w) => w.thread_id);
  const now = watched.length ? ` You are watching: ${watched.join(', ')}.` : '';
  return `After you start a T3 Code thread or send it a message, call thread_watch: the lobby wakes you when it needs the player or is done.${now}`;
}

async function carryOut(watcher: ThreadWatcher, convo: string, name: string, args: Record<string, unknown>): Promise<unknown> {
  const threadId = args['thread_id'];
  if (threadId !== undefined && typeof threadId !== 'string') throw new WorldError('invalid', 'thread_id must be a string');
  switch (name) {
    case 'thread_watch': {
      const environment = args['environment_id'];
      if (threadId === undefined) throw new WorldError('invalid', 'give the thread_id');
      if (environment !== undefined && typeof environment !== 'string') throw new WorldError('invalid', 'environment_id must be a string');
      const state = await watcher.watch(convo, threadId, environment);
      return { watching: threadId, title: state.title, now: state.phase, ...(state.excerpt ? { latest_message: state.excerpt } : {}) };
    }
    case 'thread_unwatch': {
      const all = args['all'] === true;
      if (all === (threadId !== undefined)) throw new WorldError('invalid', 'give either "thread_id" or "all": true');
      return { dropped: watcher.unwatch(convo, threadId) };
    }
    case 'thread_watches':
      return { watching: watcher.list(convo).map((w) => ({ thread_id: w.thread_id, title: w.title, ...(w.error !== undefined ? { error: w.error } : {}) })) };
    default:
      throw new WorldError('invalid', `unknown thread tool "${name}"`);
  }
}

export function createThreadTools(watcher: ThreadWatcher, instanceOf: (session: McpSession) => { convo: string } | null): McpToolProvider {
  const failed = (text: string): McpToolResult => ({ content: [{ type: 'text', text }], isError: true });
  return {
    tools: (session) => (watcher.available() && instanceOf(session) ? THREAD_TOOLS : []),
    async call(session, name, args) {
      const instance = instanceOf(session);
      if (!instance) return failed('this conversation cannot watch threads');
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await carryOut(watcher, instance.convo, name, args)) }] };
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        const message = error instanceof Error ? error.message : String(error);
        return failed(`${typeof code === 'string' ? code : 'internal'}: ${message}`);
      }
    },
  };
}
