/**
 * `lobby_debug`: how the page is now and what happened in it lately (diag/debugLog.ts), for a coding agent that
 * looks into a surprise. Only an agent that connected by itself is offered it: a session with a `?tag=` is one
 * the page started, the hosted agent's or a persona's, which is there to play and not to debug the page.
 *
 * What it gives is picked field by field. Never add what was said or written (chat, titles, waiting requests,
 * notes, instructions), nor anything that opens something (tags, tokens, links, variables).
 */
import { debugEvent, debugEvents, debugView } from '../../diag/debugLog.ts';
import { BUILD_ID } from '../../live/hotUpdate.ts';
import { HOSTED_AGENT_ID, type AgentInfo, type AgentSessions } from '../../world/agentChat.ts';
import type { AcpRecord } from '../acp/records.ts';
import type { MinimalAcpHost } from '../acp/slots.ts';
import type { McpSession, McpToolDefinition, McpToolProvider, McpToolResult, MinimalStorage } from '../contracts.ts';

const DEFAULT_EVENTS = 100;
const MAX_EVENTS = 300;
/** The newest of the conversation records, and of the ids of those deleted. */
const MAX_RECORDS = 60;
const MAX_FORGOTTEN = 100;

export const DEBUG_TOOL: McpToolDefinition = {
  name: 'lobby_debug',
  description:
    'For a coding agent that looks into how the lobby page behaves; it changes nothing and puts no puppet of you into the room. Gives a snapshot (build, open and kept conversations, agents, puppets and which agent each is the body of, and under room how many entities were found with nothing but an id since the page loaded: refused, dropped, repaired, replaced and the latest of them, all zero when the room is kept as it should be) and the latest events (bodies and puppets made, waiting and removed with the reason, conversations opened and closed, agent processes, persona delete and reset, room.shell for each such entity). Holds ids, names and states only, never what was said.',
  inputSchema: {
    type: 'object',
    properties: {
      since: { type: 'integer', minimum: 0, description: 'The "next" of an earlier answer: only events after it, oldest first. Left out: the newest.' },
      limit: { type: 'integer', minimum: 1, maximum: MAX_EVENTS, description: `How many events at most; ${DEFAULT_EVENTS} when left out.` },
      snapshot: { type: 'boolean', description: 'false: events only.' },
    },
    additionalProperties: false,
  },
};

/** Writes down what changed of the conversations and of the agents that connected by themselves. */
export function createDebugRecorder(): { sessions(now: AgentSessions | null): void; agents(now: readonly AgentInfo[]): void } {
  let open = new Map<string, { name: string; state: string }>();
  let front: string | null = null;
  let agents = new Map<string, string>();
  return {
    sessions(now) {
      const next = new Map((now?.open ?? []).map((o) => [o.key, { name: o.name ?? '', state: o.paused ? 'paused' : o.state }]));
      for (const [key, is] of next) {
        const was = open.get(key);
        if (!was) debugEvent('conversation.opened', { key, ...is });
        else if (was.name !== is.name || was.state !== is.state) debugEvent('conversation.changed', { key, ...is });
      }
      for (const [key, was] of open) if (!next.has(key)) debugEvent('conversation.closed', { key, name: was.name });
      open = next;
      const inFront = now?.front ?? null;
      if (inFront !== front) debugEvent('conversation.front', { key: inFront });
      front = inFront;
    },
    agents(now) {
      const next = new Map(now.filter((a) => a.id !== HOSTED_AGENT_ID).map((a) => [a.id, a.name]));
      for (const [id, name] of next) {
        const was = agents.get(id);
        if (was === undefined) debugEvent('agent.listed', { id, name });
        else if (was !== name) debugEvent('agent.renamed', { id, name, was });
      }
      for (const [id, name] of agents) if (!next.has(id)) debugEvent('agent.unlisted', { id, name });
      agents = next;
    },
  };
}

export interface DebugToolOptions {
  storage: Pick<MinimalStorage, 'list'>;
  acp: Pick<MinimalAcpHost, 'sessions' | 'instanceOf' | 'putAway'>;
  agents: () => AgentInfo[];
}

async function snapshot({ storage, acp, agents }: DebugToolOptions): Promise<Record<string, unknown>> {
  const sessions = acp.sessions;
  const open = (sessions?.open ?? []).map((o) => ({
    key: o.key,
    name: o.name,
    state: o.state,
    instance_of: acp.instanceOf(o.key)?.id,
    home: o.home,
    ...(o.paused ? { paused: true } : {}),
  }));
  const records = ((await storage.list('sessions')) as AcpRecord[]).sort((a, b) => b.updated_ms - a.updated_ms);
  const kept = records.filter((r) => !r.forgotten);
  const forgotten = records.filter((r) => r.forgotten);
  return {
    conversations: { front: sessions?.front ?? null, open },
    agents: agents().map((a) => ({ id: a.id, name: a.name, client: a.client, listening: a.listening, silent: a.silent, task: a.task?.status })),
    bodies: debugView('bodies'),
    puppets: debugView('puppets'),
    // Entities found with nothing but an id, and what was done about each (world/shell.ts): all zero is right.
    room: debugView('room'),
    persona_instances_put_away: acp.putAway().map((p) => ({ instance: p.instance, persona: p.persona.id, name: p.name })),
    records: {
      kept_total: kept.length,
      kept: kept.slice(0, MAX_RECORDS).map((r) => ({
        id: r.id,
        source: r.source,
        key: r.key,
        persona: r.persona?.id,
        nth: r.nth,
        archived: r.archived,
        prompted: r.prompted,
        paused: r.paused,
        updated_ms: r.updated_ms,
      })),
      forgotten_total: forgotten.length,
      forgotten: forgotten.slice(0, MAX_FORGOTTEN).map((r) => r.id),
    },
  };
}

export function createDebugTool(options: DebugToolOptions): McpToolProvider {
  const mayLook = (session: McpSession): boolean => session.tag === undefined;
  return {
    tools: (session) => (mayLook(session) ? [DEBUG_TOOL] : []),
    async call(session, name, args): Promise<McpToolResult> {
      if (name !== DEBUG_TOOL.name || !mayLook(session)) return { content: [{ type: 'text', text: 'you are not offered this tool' }], isError: true };
      const since = typeof args['since'] === 'number' && args['since'] >= 0 ? Math.floor(args['since']) : undefined;
      const limit = typeof args['limit'] === 'number' ? Math.min(MAX_EVENTS, Math.max(1, Math.floor(args['limit']))) : DEFAULT_EVENTS;
      const out = {
        build: BUILD_ID,
        now_ms: Date.now(),
        ...(args['snapshot'] === false ? {} : await snapshot(options)),
        ...debugEvents(limit, since),
      };
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    },
  };
}
