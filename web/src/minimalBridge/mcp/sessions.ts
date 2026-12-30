/**
 * What the MCP sessions share, which the legacy bridge's hub did: who the agents are and whether they
 * are still there, the player's requests that wait for one (`lobby_next_request`), and what happened in
 * the world since it was last asked (`world_events`).
 */
import { HOSTED_AGENT_ID, type AgentInfo, type AgentRef } from '../../world/agentChat.ts';
import type { PlayerRequest } from '../../world/agentLink.ts';
import type { McpSession } from '../contracts.ts';
import type { ChatStore } from './chat.ts';
import {
  AGENT_QUIET_MS,
  AGENT_SILENT_MS,
  MAX_EVENTS,
  MAX_MORE_PICTURES,
  MAX_QUEUED_REQUESTS,
  MAX_REQUEST_CHARS,
  RECOUNT_MS,
} from './limits.ts';
import type { McpLifecycle } from './server.ts';
import { cut } from './text.ts';

/** A session of an agent that the page itself runs (acp/), told apart by its `?tag=`. */
export interface HostedIdentity {
  /** The key of its conversation. */
  convo: string;
  /** What that conversation is heard as. */
  name?: string;
}

/** Who makes a call. */
export interface Caller extends AgentRef {
  /** Only of the hosted agent. */
  convo?: string;
}

export type PlayerMessage = PlayerRequest & { to?: string };

/** Why a request is not the player's: a rule set woke the agent with it. */
export interface Wake {
  rules: string;
  convo?: string;
}

/** The agent the page hosts, as the requests reach it. */
export interface HostedControl {
  ask(request: PlayerMessage, wake?: Wake): void;
  /** A command for the lobby itself goes there, whichever agent was chosen. */
  isCommand?(text: string): boolean;
}

/** A request on its way to an agent. */
export interface Delivery {
  request: PlayerMessage;
  rules?: string;
  /** Its line in the conversation. */
  line: number;
}

export interface WorldEvents {
  events: unknown[];
  /** Lost since the last drain. */
  dropped: number;
  remaining: number;
}

export interface LobbyHubOptions {
  chat: ChatStore;
  now?: () => number;
  hosted?: (session: McpSession) => HostedIdentity | null;
  control?: () => HostedControl | null;
  onAgents?: (agents: AgentInfo[]) => void;
  /** A session is over, and what was kept for it can go. */
  onClosed?: (session: McpSession) => void;
}

export interface LobbyHub extends McpLifecycle {
  readonly chat: ChatStore;
  caller(session: McpSession): Caller;
  isHosted(session: McpSession): boolean;
  rename(session: McpSession, name: string): void;
  /** The hosted agent as it is listed (first), or none. */
  setHosted(agent: AgentInfo | null): void;
  agents(): AgentInfo[];
  /** What the player typed or said: into the conversation, and on to the agent it is for. */
  playerRequest(request: PlayerMessage): void;
  /** A rule set asks an agent to take a turn. */
  wake(wake: { text: string; rules: string; peer_id: number; at_ms: number; to?: string; convo?: string }): void;
  /** The next request for `agent`, or null after `timeoutMs` or once `signal` aborts. */
  nextRequest(agent: string, timeoutMs: number, signal: AbortSignal): Promise<Delivery | null>;
  /** It was handed to an agent: its line says to whom. */
  taken(agent: Caller, delivery: Delivery): void;
  /** It could not be handed over after all: first in line again. */
  putBack(delivery: Delivery): void;
  hasRequests(): boolean;
  worldEvent(event: unknown): void;
  hasEvents(): boolean;
  drainEvents(max: number): WorldEvents;
  dispose(): void;
}

interface Agent {
  id: string;
  name: string;
  client?: string;
}

interface Seen {
  open: number;
  at: number;
}

interface Waiter {
  agent: string;
  resolve: (delivery: Delivery) => void;
}

const sessionKey = (session: McpSession): string => `${session.bridge}\u0000${session.id}`;
const RULES_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const CONVO_KEY = /^c\d{1,9}$/;
const MAX_PICTURE_CHARS = 2 * 1024 * 1024;

/** `request` as it is passed on: the text cut to size, and only the parts that are sound. Null without a text. */
function sanitize(request: PlayerMessage, now: number): PlayerMessage | null {
  const text = cut(request.text.trim(), MAX_REQUEST_CHARS);
  if (!text) return null;
  const pictures = [request.picture, ...(request.more_pictures ?? [])]
    .filter((p) => p !== undefined)
    .filter((p) => p.mime === 'image/jpeg' && p.data_b64.length <= MAX_PICTURE_CHARS && /^[A-Za-z0-9+/=]+$/.test(p.data_b64))
    .slice(0, 1 + MAX_MORE_PICTURES);
  const { pointing_at, to, head, source } = request;
  return {
    text,
    peer_id: request.peer_id,
    at_ms: request.at_ms || now,
    ...(pointing_at !== undefined ? { pointing_at: cut(pointing_at, 64) } : {}),
    ...(to ? { to: cut(to, 64) } : {}),
    ...(head ? { head } : {}),
    ...(source ? { source } : {}),
    ...(pictures.length > 0 ? { picture: pictures[0] } : {}),
    ...(pictures.length > 1 ? { more_pictures: pictures.slice(1) } : {}),
  };
}

export function createLobbyHub(options: LobbyHubOptions): LobbyHub {
  const { chat, now = Date.now } = options;
  const agents = new Map<string, Agent>();
  const seen = new Map<string, Seen>();
  let serial = 0;
  let hosted: AgentInfo | null = null;
  let announced = '[]';
  let queue: Delivery[] = [];
  const waiting: Waiter[] = [];
  let events: unknown[] = [];
  let dropped = 0;

  const list = (): AgentInfo[] => {
    const out: AgentInfo[] = hosted ? [hosted] : [];
    for (const [key, agent] of agents) {
      const activity = seen.get(key);
      const open = activity?.open ?? 0;
      const idle = now() - (activity?.at ?? now());
      if (open === 0 && idle >= AGENT_QUIET_MS) continue;
      const listening = waiting.some((w) => w.agent === agent.id);
      out.push({
        id: agent.id,
        name: agent.name,
        ...(agent.client ? { client: agent.client } : {}),
        listening,
        ...(open === 0 && idle >= AGENT_SILENT_MS && !listening ? { silent: true as const } : {}),
      });
    }
    return out;
  };

  const announce = (): void => {
    const all = list();
    const text = JSON.stringify(all);
    if (text === announced) return;
    announced = text;
    options.onAgents?.(all);
  };

  const recount = setInterval(announce, RECOUNT_MS);

  const isHosted = (session: McpSession): boolean => !!options.hosted?.(session);

  const admit = (session: McpSession, client?: string): Agent => {
    const key = sessionKey(session);
    let agent = agents.get(key);
    if (!agent) {
      serial++;
      agent = { id: `a${serial}`, name: `Guest ${serial}`, ...(client ? { client: cut(client, 40) } : {}) };
      agents.set(key, agent);
      if (!seen.has(key)) seen.set(key, { open: 0, at: now() });
      announce();
    }
    return agent;
  };

  const referenceOf = (id: string): AgentRef | null => {
    if (hosted?.id === id) return { id, name: hosted.name };
    const agent = [...agents.values()].find((a) => a.id === id);
    return agent ? { id, name: agent.name } : null;
  };

  const lost = (delivery: Delivery): void => chat.amend(delivery.line, (m) => ({ ...m, undelivered: true }));

  /** To the caller that has waited longest and may have it. */
  const handOver = (delivery: Delivery): boolean => {
    const { to } = delivery.request;
    const at = waiting.findIndex((w) => to === undefined || w.agent === to);
    if (at < 0) return false;
    waiting.splice(at, 1)[0].resolve(delivery);
    return true;
  };

  const deliver = (raw: PlayerMessage, wake?: Wake): void => {
    const request = sanitize(raw, now());
    if (!request) return;
    const control = options.control?.();
    if (control) {
      const command = request.source === 'voice' && control.isCommand?.(request.text) === true;
      if (command || request.to === undefined || request.to === HOSTED_AGENT_ID) {
        control.ask(request, wake);
        return;
      }
    }
    const target = request.to === undefined ? undefined : referenceOf(request.to);
    // Better lost in plain sight than done by an agent the player did not choose.
    const undelivered = target === null;
    const line = chat.add({
      from: 'player',
      text: request.text,
      ...(target !== undefined ? { agent: target ?? { id: request.to!, name: 'someone who has left' } } : {}),
      ...(request.source === 'voice' ? { spoken: true as const } : {}),
      ...(undelivered ? { undelivered: true as const } : {}),
      ...(request.picture ? { picture: true as const } : {}),
      ...(wake ? { rules: wake.rules } : {}),
    });
    if (undelivered) return;
    const delivery: Delivery = { request, line, ...(wake ? { rules: wake.rules } : {}) };
    if (handOver(delivery)) return;
    queue.push(delivery);
    if (queue.length > MAX_QUEUED_REQUESTS) lost(queue.shift()!);
  };

  return {
    chat,
    isHosted,
    caller(session) {
      const identity = options.hosted?.(session);
      if (identity) {
        const name = identity.name ?? hosted?.name ?? 'Assistant';
        return { id: HOSTED_AGENT_ID, name, convo: identity.convo };
      }
      const { id, name } = admit(session);
      return { id, name };
    },
    initialized(session, client) {
      if (!isHosted(session)) admit(session, client);
    },
    activity(session, delta) {
      const key = sessionKey(session);
      const activity = seen.get(key) ?? { open: 0, at: now() };
      seen.set(key, { open: Math.max(0, activity.open + delta), at: now() });
      announce();
    },
    closed(session) {
      const key = sessionKey(session);
      const agent = agents.get(key);
      agents.delete(key);
      seen.delete(key);
      if (agent) {
        queue = queue.filter((d) => {
          if (d.request.to !== agent.id) return true;
          lost(d);
          return false;
        });
        announce();
      }
      options.onClosed?.(session);
    },
    rename(session, name) {
      if (isHosted(session)) return;
      admit(session).name = name;
      announce();
    },
    setHosted(agent) {
      hosted = agent;
      announce();
    },
    agents: list,
    playerRequest: (request) => deliver(request),
    wake(wake) {
      if (!RULES_NAME.test(wake.rules)) return;
      const convo = wake.convo !== undefined && CONVO_KEY.test(wake.convo) ? wake.convo : undefined;
      const { text, peer_id, at_ms, to } = wake;
      deliver({ text, peer_id, at_ms, ...(to !== undefined ? { to } : {}) }, { rules: wake.rules, ...(convo ? { convo } : {}) });
    },
    nextRequest(agent, timeoutMs, signal) {
      if (signal.aborted) return Promise.resolve(null);
      const at = queue.findIndex((d) => d.request.to === undefined || d.request.to === agent);
      if (at >= 0) return Promise.resolve(queue.splice(at, 1)[0]);
      if (timeoutMs <= 0) return Promise.resolve(null);
      return new Promise((resolve) => {
        const done = (delivery: Delivery | null): void => {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          const place = waiting.indexOf(waiter);
          if (place >= 0) waiting.splice(place, 1);
          announce();
          resolve(delivery);
        };
        const waiter: Waiter = { agent, resolve: done };
        const abort = (): void => done(null);
        const timer = setTimeout(abort, timeoutMs);
        signal.addEventListener('abort', abort, { once: true });
        waiting.push(waiter);
        announce();
      });
    },
    taken(agent, delivery) {
      chat.amend(delivery.line, (m) => ({ ...m, taken_by: { id: agent.id, name: agent.name } }));
    },
    putBack(delivery) {
      if (!handOver(delivery)) queue.unshift(delivery);
    },
    hasRequests: () => queue.length > 0,
    worldEvent(event) {
      events.push(event);
      if (events.length > MAX_EVENTS) {
        events.shift();
        dropped++;
      }
    },
    hasEvents: () => events.length > 0,
    drainEvents(max) {
      const taken = events.slice(0, max);
      events = events.slice(taken.length);
      const out = { events: taken, dropped, remaining: events.length };
      dropped = 0;
      return out;
    },
    dispose() {
      clearInterval(recount);
      queue = [];
      events = [];
      agents.clear();
      seen.clear();
    },
  };
}
