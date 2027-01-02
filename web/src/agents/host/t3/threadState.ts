/**
 * What `t3_thread_read` of the T3 Code MCP server says about a thread, as far as the watcher cares.
 * Titles and messages are written by other agents and programs: they are cleaned here, and only ever
 * quoted to an agent.
 */

export type ThreadPhase = 'working' | 'needs_you' | 'done' | 'failed' | 'stopped';

export interface ThreadState {
  title: string;
  phase: ThreadPhase;
  /** Differs between two things worth telling: another run, another end, another question. */
  marker: string;
  /** The end of the latest thing the thread's agent said, on one line; '' when there is none. */
  excerpt: string;
}

export const MAX_TITLE_CHARS = 80;
export const MAX_EXCERPT_CHARS = 600;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One line without control characters, so that quoted text cannot pass for a paragraph of the lobby's. */
const oneLine = (text: unknown): string => (typeof text === 'string' ? text.replace(/[\p{C}\s]+/gu, ' ').trim() : '');

function phaseOf(thread: Record<string, unknown>, pending: number): ThreadPhase {
  if (pending > 0) return 'needs_you';
  // A run that is over while another is active is not the end.
  if (typeof thread['activeRunId'] === 'string') return 'working';
  switch (thread['status']) {
    case 'completed':
      return 'done';
    case 'idle':
      // A thread that never ran is idle too.
      return typeof thread['latestRunId'] === 'string' ? 'done' : 'working';
    case 'failed':
      return 'failed';
    case 'interrupted':
    case 'cancelled':
    case 'rolled_back':
      return 'stopped';
    default:
      return 'working';
  }
}

/** Throws on a reply that is not a thread. */
export function readThreadState(reply: string): ThreadState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply);
  } catch {
    throw new Error('T3 Code did not answer with a thread');
  }
  const thread = isObject(parsed) ? parsed['thread'] : null;
  if (!isObject(parsed) || !isObject(thread) || typeof thread['status'] !== 'string') {
    throw new Error('T3 Code did not answer with a thread');
  }
  const pending = typeof thread['pendingRequestCount'] === 'number' ? thread['pendingRequestCount'] : 0;
  const phase = phaseOf(thread, pending);
  const items = Array.isArray(parsed['items']) ? parsed['items'] : [];
  const last = items.filter((i): i is Record<string, unknown> => isObject(i) && i['type'] === 'assistant_message').at(-1);
  const said = oneLine(last?.['text']);
  return {
    title: oneLine(thread['title']).slice(0, MAX_TITLE_CHARS) || 'untitled',
    phase,
    marker: `${oneLine(thread['latestRunId'])}|${phase}|${pending}`,
    excerpt: said.length > MAX_EXCERPT_CHARS ? `…${said.slice(-MAX_EXCERPT_CHARS)}` : said,
  };
}
