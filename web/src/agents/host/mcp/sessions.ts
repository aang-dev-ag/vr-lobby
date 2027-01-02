/**
 * What the MCP sessions share: who the agents are and whether they
 * are still there, the player's requests that wait for one (`chat_next`), and what happened in
 * the world since it was last asked (`world_get_events`).
 *
 * A program that has the lobby among its MCP servers connects whether it means to or not, so a session
 * is an agent of the room only once it has joined: named itself, spoken, or asked for the player. A T3
 * Code thread that gives its id is called by its title and keeps its puppet until it is settled (guests.ts). Which of them the player talks to (`agent_set_lead`)
 * and how a task stands (`agent_set_task`) is kept here too.
 */
import { HOSTED_AGENT_ID, type AgentInfo, type AgentRef, type AgentTask } from '../../../world/agentChat.ts';
import type { PlayerRequest } from '../../../world/agentLink.ts';
import type { McpSession, StoredAgentName } from '../../../minimalBridge/contracts.ts';
import type { ChatStore } from './chat.ts';
import { AWAIT_REPLY_MS, GUEST_CHECK_MS, RUN_START_MS, TITLE_WAIT_MS, UNTITLED_GUEST, guestMessage, sendFailure, type GuestOptions, type GuestThread, type StoredGuest } from './guests.ts';
import {
  AGENT_QUIET_MS,
  AGENT_SILENT_MS,
  HAND_OVER_AFTER_MS,
  HAND_OVER_CHECK_MS,
  MAX_EVENTS,
  MAX_MORE_PICTURES,
  MAX_NOTE_CHARS,
  MAX_QUEUED_REQUESTS,
  MAX_REQUEST_CHARS,
  MAX_THREAD_CHARS,
  RECOUNT_MS,
  REPLY_FOR_MS,
} from './limits.ts';
import type { McpLifecycle } from './server.ts';
import { cut } from './text.ts';
import { playerName, type PlayerSide } from '../../../ui/guest.ts';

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

/**
 * `player`: who of the two said or did it; absent where neither did, as for a timer (ui/guest.ts). `own`: this
 * page's player typed or said it themself, to their agents (`ownWords`), which alone calls the Assistant.
 */
export type PlayerMessage = PlayerRequest & { to?: string; player?: PlayerSide; own?: true };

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
  /**
   * What the player said to the puppet of `from`, an agent that did not take it, while this one leads.
   * `line`: where the conversation has it already.
   */
  handOver?(request: PlayerMessage, from: AgentRef, line: number): void;
}

/** A request on its way to an agent. */
export interface Delivery {
  request: PlayerMessage;
  rules?: string;
  /** Its line in the conversation. */
  line: number;
  /** When the player said it. */
  at: number;
  /** The agent whose puppet it was said to, when it went to the agents that lead instead. */
  for_task?: AgentRef;
}

/** What a call of `agent_set_task` changes. */
export interface TaskChange {
  status?: AgentTask['status'];
  thread?: string;
  note?: string;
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
  /** Without it, a thread's puppet is one like any other. */
  guests?: GuestOptions;
  /** The names the agents gave themselves, kept so that a session that outlives the page is who it was. */
  names?: { stored: readonly StoredAgentName[]; save: (names: StoredAgentName[]) => void };
}

/** So many names are kept, the ones given last: a session whose bridge was closed never says that it ended. */
export const MAX_KEPT_NAMES = 32;

export interface LobbyHub extends McpLifecycle {
  readonly chat: ChatStore;
  /** Who the session is. With `joins`, it acts in the room from now on, and so is somebody there. */
  caller(session: McpSession, joins?: boolean): Caller;
  isHosted(session: McpSession): boolean;
  /**
   * `agent_set_name`: the session joins under this name; with `thread`, as that T3 Code thread's puppet, which
   * is called by the thread's title, so `name` only stands in while that cannot be read. Returns the name.
   */
  rename(session: McpSession, name: string | undefined, thread?: GuestThread): Promise<string>;
  /** True once, for one that has a puppet and still goes by a number. */
  askName(agent: string): boolean;
  /** The session speaks: it has joined, and nothing is waited for from it now. */
  spoke(agent: string): void;
  /** The player put the puppet of `agent` away: a thread's puppet goes for good, and the thread is settled. */
  putAway(agent: string): void;
  /** Lets go of the guests whose thread was settled. Runs by itself. */
  checkGuests(): Promise<void>;
  /** `agent_set_task`: the session says how the task of `of` stands (an id or a name), or its own. Throws what is wrong with it. */
  task(session: McpSession, of: string | undefined, change: TaskChange): AgentRef & AgentTask;
  /** `agent_set_lead`: the session is one of those the player talks to, or no longer is. */
  lead(session: McpSession, on: boolean): AgentRef & { lead: boolean; leads: AgentRef[] };
  /** Throws where `agent` may not use `chat_say` now: others lead, and its player did not speak to it. */
  maySay(agent: string): void;
  /** Whether the player said something to the task `agent` that it has not taken yet. */
  spokenTo(agent: string): boolean;
  /** Passes on what an agent did not take in time. Runs by itself every few seconds. */
  handOverLate(): void;
  /** The hosted agent as it is listed (first), or none. */
  setHosted(agent: AgentInfo | null): void;
  agents(): AgentInfo[];
  /** What the player typed or said: into the conversation, and on to the agent it is for. */
  playerRequest(request: PlayerMessage): void;
  wake(wake: { text: string; rules: string; peer_id: number; player?: PlayerSide; at_ms: number; to?: string; convo?: string }): void;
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
  /** It has joined. Until then it is a connection, and nobody to the player. */
  shown: boolean;
  /** The T3 Code thread it is the puppet of. */
  thread?: GuestThread;
  /** Its name is its thread's title. */
  titled?: true;
  /** It was told to name itself. */
  askedName?: true;
  /** When the player's latest message was sent to its thread, while no answer has come. */
  awaiting?: number;
  /** Whether its thread had a run under way at the last look; absent while the thread cannot be read. */
  running?: boolean;
  task?: AgentTask;
  /** Its player spoke to it: until then it may answer, also where other agents lead. */
  maySpeakUntil?: number;
  /** It has asked what the player says (`chat_next`). */
  asked?: true;
  /** Its bridge was lost: it is nobody in the room until its session is heard from again. */
  away?: true;
}

interface Seen {
  open: number;
  at: number;
}

interface Waiter {
  agent: string;
  /** It takes only what is addressed to it. */
  ownOnly: boolean;
  resolve: (delivery: Delivery) => void;
}

const sessionKey = (session: McpSession): string => `${session.bridge}\u0000${session.id}`;
const RULES_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const CONVO_KEY = /^c\d{1,9}$/;
const MAX_PICTURE_CHARS = 2 * 1024 * 1024;
const failure = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });

/** `request` as it is passed on: the text cut to size, and only the parts that are sound. Null without a text. */
/** A request as a line of the conversation: the friend's begins with their name. */
export const lineOf = (request: PlayerMessage): string => (request.player === 'friend' ? `${playerName('friend') || 'The other player'}: ${request.text}` : request.text);

function sanitize(request: PlayerMessage, now: number): PlayerMessage | null {
  const text = cut(request.text.trim(), MAX_REQUEST_CHARS);
  if (!text) return null;
  const pictures = [request.picture, ...(request.more_pictures ?? [])]
    .filter((p) => p !== undefined)
    .filter((p) => p.mime === 'image/jpeg' && p.data_b64.length <= MAX_PICTURE_CHARS && /^[A-Za-z0-9+/=]+$/.test(p.data_b64))
    .slice(0, 1 + MAX_MORE_PICTURES);
  const { pointing_at, to, head, source, player } = request;
  return {
    text,
    peer_id: request.peer_id,
    at_ms: request.at_ms || now,
    ...(pointing_at !== undefined ? { pointing_at: cut(pointing_at, 64) } : {}),
    ...(to ? { to: cut(to, 64) } : {}),
    ...(head ? { head } : {}),
    ...(source ? { source } : {}),
    ...(player ? { player } : {}),
    ...(pictures.length > 0 ? { picture: pictures[0] } : {}),
    ...(pictures.length > 1 ? { more_pictures: pictures.slice(1) } : {}),
  };
}

export function createLobbyHub(options: LobbyHubOptions): LobbyHub {
  const { chat, now = Date.now } = options;
  const agents = new Map<string, Agent>();
  const seen = new Map<string, Seen>();
  // Not a number that stored lines name: a new agent's window would show an earlier one's.
  let serial = chat.highestGuest;
  let hosted: AgentInfo | null = null;
  let announced = '[]';
  let queue: Delivery[] = [];
  const waiting: Waiter[] = [];
  let events: unknown[] = [];
  let dropped = 0;
  /** The ids of the sessions that said they are the ones the player talks to (`agent_set_lead`). */
  let leads: string[] = [];

  const byId = (id: string): Agent | undefined => [...agents.values()].find((a) => a.id === id);
  /** Whether `id` is a task of the agents that lead: there are such, and it is none of them. The hosted agent never is. */
  const led = (id: string): boolean => leads.length > 0 && !leads.includes(id) && byId(id) !== undefined;

  for (const guest of options.guests?.stored ?? []) {
    const { session, name, ...thread } = guest;
    serial++;
    agents.set(session, { id: `a${serial}`, name, shown: true, thread });
  }

  /** What each session called itself, the last named last. */
  const known = new Map<string, string>((options.names?.stored ?? []).map((n) => [n.session, n.name]));
  const keepName = (key: string, name: string | null): void => {
    if (name === null && !known.has(key)) return;
    known.delete(key);
    if (name !== null) known.set(key, name);
    options.names?.save([...known].slice(-MAX_KEPT_NAMES).map(([session, kept]) => ({ session, name: kept })));
  };

  const storedGuests = (): StoredGuest[] => [...agents].flatMap(([session, a]) => (a.thread ? [{ ...a.thread, name: a.name, session }] : []));
  const saveGuests = (): void => options.guests?.save(storedGuests());

  /** A thread's puppet: there for as long as the thread is, and waiting only for an answer it owes. */
  const guestInfo = (agent: Agent, key: string): AgentInfo => {
    const activity = seen.get(key);
    const busy = (activity?.open ?? 0) > 0 || (activity !== undefined && now() - activity.at < AGENT_SILENT_MS);
    const owes = agent.awaiting !== undefined && now() - agent.awaiting < AWAIT_REPLY_MS;
    const working = owes || agent.running === true;
    // What the thread itself does counts; only where it cannot be read, whether it was heard from lately.
    const quiet = !owes && !(agent.running ?? busy);
    return { id: agent.id, name: agent.name, thread: true, listening: false, ...(working ? { working: true as const } : {}), ...(quiet ? { silent: true as const } : {}), ...(agent.task ? { task: agent.task } : {}) };
  };

  const list = (): AgentInfo[] => {
    const out: AgentInfo[] = hosted ? [hosted] : [];
    for (const [key, agent] of agents) {
      if (!agent.shown) continue;
      if (agent.thread) {
        out.push(guestInfo(agent, key));
        continue;
      }
      const activity = seen.get(key);
      const open = activity?.open ?? 0;
      const idle = now() - (activity?.at ?? now());
      if (agent.away || (open === 0 && idle >= AGENT_QUIET_MS)) continue;
      const listening = waiting.some((w) => w.agent === agent.id);
      out.push({
        id: agent.id,
        name: agent.name,
        ...(agent.client ? { client: agent.client } : {}),
        listening,
        ...(open === 0 && idle >= AGENT_SILENT_MS && !listening ? { silent: true as const } : {}),
        ...(agent.task ? { task: agent.task } : {}),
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
  const handingOver = setInterval(() => handOverLate(), HAND_OVER_CHECK_MS);

  const isHosted = (session: McpSession): boolean => !!options.hosted?.(session);
  /**
   * A process the page started (its session has a `tag`). It is a conversation of the hosted agent or nobody: while
   * that conversation is not in the room (put away, or not back yet after a reload), never a guest with a number.
   */
  const isOwn = (session: McpSession): boolean => session.tag !== undefined;

  const admit = (session: McpSession, client?: string): Agent => {
    const key = sessionKey(session);
    let agent = agents.get(key);
    if (!agent) {
      serial++;
      // A session from before the page was loaded again is called what it called itself.
      agent = { id: `a${serial}`, name: known.get(key) ?? `Agent ${serial}`, shown: false, ...(client ? { client: cut(client, 40) } : {}) };
      agents.set(key, agent);
      if (!seen.has(key)) seen.set(key, { open: 0, at: now() });
    }
    // Heard from again.
    delete agent.away;
    return agent;
  };

  /** From now on it is an agent of the room. */
  const appear = (session: McpSession): Agent => {
    const agent = admit(session);
    if (!agent.shown) {
      agent.shown = true;
      announce();
    }
    return agent;
  };

  const referenceOf = (id: string): AgentRef | null => {
    if (hosted?.id === id) return { id, name: hosted.name };
    const agent = byId(id);
    return agent ? { id, name: agent.name } : null;
  };

  const lost = (delivery: Delivery): void => chat.amend(delivery.line, (m) => ({ ...m, undelivered: true }));

  /** To the caller that has waited longest and may have it. */
  const toWaiter = (delivery: Delivery): boolean => {
    const { to } = delivery.request;
    const at = waiting.findIndex((w) => (to === undefined ? !w.ownOnly : w.agent === to));
    if (at < 0) return false;
    waiting.splice(at, 1)[0].resolve(delivery);
    return true;
  };

  /** What was said to a thread's puppet goes to the thread: nothing waits here to be asked for. */
  const steer = (agent: Agent, thread: GuestThread, delivery: Delivery): void => {
    const to = { id: agent.id, name: agent.name };
    agent.awaiting = now();
    announce();
    const message = guestMessage(agent.name, thread, delivery.request.text, delivery.request.pointing_at, delivery.request.player);
    options.guests!.link.send(thread, message).then(
      () => chat.amend(delivery.line, (m) => ({ ...m, taken_by: to })),
      (error: unknown) => {
        delete agent.awaiting;
        lost(delivery);
        chat.add({ from: 'agent', text: sendFailure(error), agent: to });
        announce();
      },
    );
  };

  /** The guest is gone, with what was kept of it. */
  const drop = (id: string): GuestThread | undefined => {
    for (const [key, agent] of agents) {
      if (agent.id !== id || !agent.thread) continue;
      agents.delete(key);
      seen.delete(key);
      leads = leads.filter((lead) => lead !== id);
      saveGuests();
      announce();
      return agent.thread;
    }
    return undefined;
  };

  /** Its thread as it is now: gone once that is settled, and called by the title it has by now. */
  const checkGuest = async (agent: Agent): Promise<void> => {
    // Not reached now is not settled: it is looked at again.
    const is = await options.guests!.link.look(agent.thread!).catch(() => undefined);
    if (byId(agent.id) !== agent) return;
    if (is?.state === 'over') {
      drop(agent.id);
      return;
    }
    if (is === undefined) delete agent.running;
    else agent.running = is.state === 'working';
    if (is?.title !== undefined) {
      agent.titled = true;
      if (agent.name !== is.title) {
        agent.name = is.title;
        saveGuests();
      }
    }
    if (is?.state === 'idle' && agent.awaiting !== undefined && now() - agent.awaiting > RUN_START_MS) delete agent.awaiting;
    announce();
  };

  let checking = false;
  const checkGuests = async (): Promise<void> => {
    if (checking || !options.guests) return;
    checking = true;
    try {
      for (const agent of [...agents.values()]) if (agent.thread) await checkGuest(agent);
    } finally {
      checking = false;
    }
  };
  const guestCheck = setInterval(() => void checkGuests(), GUEST_CHECK_MS);

  /** The guest of `thread`, under the session that now speaks for it. */
  const joinThread = (session: McpSession, thread: GuestThread): Agent => {
    const key = sessionKey(session);
    const before = [...agents].find(([, a]) => a.thread?.thread_id === thread.thread_id && a.thread.environment_id === thread.environment_id);
    if (before && before[0] !== key) {
      agents.delete(before[0]);
      seen.set(key, seen.get(key) ?? { open: 0, at: now() });
      seen.delete(before[0]);
      agents.set(key, before[1]);
    }
    const agent = before?.[1] ?? admit(session);
    agent.thread = thread;
    return agent;
  };

  const enqueue = (delivery: Delivery): void => {
    if (toWaiter(delivery)) return;
    queue.push(delivery);
    if (queue.length > MAX_QUEUED_REQUESTS) lost(queue.shift()!);
  };

  /**
   * Passes what was said to the puppet of `from` on to the agents that lead: to the hosted one where
   * there is one, else to whichever of them asks first, as what is said to nobody goes. False where
   * nobody else leads, or it was not the player's.
   */
  const passOn = (delivery: Delivery, from: AgentRef): boolean => {
    const control = options.control?.();
    const hostedTakes = control?.handOver !== undefined;
    const another = hostedTakes || leads.some((lead) => lead !== from.id);
    if (leads.length === 0 || !another || delivery.rules !== undefined || delivery.for_task) return false;
    if (hostedTakes) {
      control.handOver!(delivery.request, from, delivery.line);
      return true;
    }
    const { to: _to, ...request } = delivery.request;
    enqueue({ ...delivery, request, for_task: from });
    return true;
  };

  /**
   * What was said to a task that has not taken it in a minute goes to the agents that lead, so that it
   * is not lost with a task that does not listen. So does what was said to one of them that never asks
   * what the player says, where another one takes it.
   */
  function handOverLate(): void {
    if (leads.length === 0) return;
    const hostedTakes = options.control?.()?.handOver !== undefined;
    const taken = hostedTakes || leads.some((id) => byId(id)?.asked);
    const due = (d: Delivery): Agent | undefined => {
      const { to } = d.request;
      if (to === undefined || d.rules !== undefined || d.for_task || now() - d.at < HAND_OVER_AFTER_MS) return undefined;
      const agent = byId(to);
      if (!agent) return undefined;
      return led(to) || (taken && leads.includes(to) && !agent.asked) ? agent : undefined;
    };
    for (const delivery of [...queue]) {
      const agent = due(delivery);
      if (!agent) continue;
      const at = queue.indexOf(delivery);
      queue.splice(at, 1);
      delete agent.maySpeakUntil;
      if (!passOn(delivery, { id: agent.id, name: agent.name })) queue.splice(at, 0, delivery);
    }
  }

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
      // The friend's lines say so: they are carried to a successor and into its notes as what was said.
      text: lineOf(request),
      ...(target !== undefined ? { agent: target ?? { id: request.to!, name: 'an agent that has left' } } : {}),
      ...(request.source === 'voice' ? { spoken: true as const } : {}),
      ...(undelivered ? { undelivered: true as const } : {}),
      ...(request.picture ? { picture: true as const } : {}),
      ...(wake ? { rules: wake.rules } : {}),
    });
    if (undelivered) return;
    const delivery: Delivery = { request, line, at: now(), ...(wake ? { rules: wake.rules } : {}) };
    const guest = request.to === undefined ? undefined : byId(request.to);
    if (guest?.thread && options.guests && !wake) {
      guest.maySpeakUntil = now() + AWAIT_REPLY_MS;
      steer(guest, guest.thread, delivery);
      return;
    }
    // Said to a task's puppet: that task may answer, or, where it is finished, the agents that lead get it.
    const task = request.to !== undefined && !wake && led(request.to) ? byId(request.to) : undefined;
    if (task?.task?.status === 'finished') {
      delete task.maySpeakUntil;
      if (passOn(delivery, { id: task.id, name: task.name })) return;
    } else if (task) {
      task.maySpeakUntil = now() + REPLY_FOR_MS;
    }
    enqueue(delivery);
  };

  return {
    chat,
    isHosted,
    caller(session, joins) {
      const identity = options.hosted?.(session);
      if (identity) {
        const name = identity.name ?? hosted?.name ?? 'Agent';
        return { id: HOSTED_AGENT_ID, name, convo: identity.convo };
      }
      if (isOwn(session)) return { id: HOSTED_AGENT_ID, name: hosted?.name ?? 'Agent' };
      const agent = admit(session);
      if (joins && !agent.shown) {
        agent.shown = true;
        announce();
      }
      return { id: agent.id, name: agent.name };
    },
    initialized(session, client) {
      if (!isHosted(session) && !isOwn(session)) admit(session, client);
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
      keepName(key, null);
      // A thread's puppet outlives the session: the thread comes back under another.
      if (agent?.thread) {
        agents.set(`thread:${agent.thread.environment_id ?? ''}:${agent.thread.thread_id}`, agent);
        saveGuests();
        announce();
      } else if (agent) {
        leads = leads.filter((lead) => lead !== agent.id);
        const own = queue.filter((d) => d.request.to === agent.id);
        queue = queue.filter((d) => d.request.to !== agent.id);
        // What was said to an agent that has ended goes to the agents that lead.
        for (const d of own) if (!passOn(d, { id: agent.id, name: agent.name })) lost(d);
        announce();
      }
      options.onClosed?.(session);
    },
    away(session) {
      const key = sessionKey(session);
      const agent = agents.get(key);
      if (!agent) return;
      // What it had asked was given up with the connection.
      seen.set(key, { open: 0, at: now() });
      // A thread's puppet stays, as when its session ends.
      if (!agent.thread) agent.away = true;
      announce();
    },
    async rename(session, name, thread) {
      if (isHosted(session) || isOwn(session)) return name ?? UNTITLED_GUEST;
      const agent = thread ? joinThread(session, thread) : admit(session);
      // A thread that comes back keeps its title over what it says now.
      if (!thread) agent.name = name ?? agent.name;
      else if (!agent.titled) agent.name = name ?? (agent.shown ? agent.name : UNTITLED_GUEST);
      agent.shown = true;
      if (agent.thread) saveGuests();
      // A thread is kept as a guest, by its thread.
      keepName(sessionKey(session), agent.thread ? null : agent.name);
      announce();
      if (thread && options.guests) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<void>((resolve) => void (timer = setTimeout(resolve, TITLE_WAIT_MS)));
        await Promise.race([checkGuest(agent), late]);
        clearTimeout(timer);
      }
      return agent.name;
    },
    askName(id) {
      const agent = byId(id);
      if (!agent || !agent.shown || agent.thread || agent.askedName || !/^Agent \d+$/.test(agent.name)) return false;
      agent.askedName = true;
      return true;
    },
    spoke(id) {
      const agent = byId(id);
      if (!agent) return;
      agent.shown = true;
      delete agent.awaiting;
      announce();
    },
    putAway(id) {
      const thread = drop(id);
      if (!thread) return;
      options.guests?.link.settle(thread).catch((error: unknown) => {
        chat.add({ from: 'agent', text: `The thread was not settled. ${sendFailure(error)}`, agent: { id, name: 'T3 Code' } });
      });
    },
    checkGuests,
    task(session, of, change) {
      const thread = change.thread?.trim();
      if (thread !== undefined && (!thread || thread.length > MAX_THREAD_CHARS || /\p{C}/u.test(thread))) {
        throw failure('invalid', `thread has 1 to ${MAX_THREAD_CHARS} characters and no control characters`);
      }
      const note = change.note?.trim();
      if (note !== undefined && (!note || note.length > MAX_NOTE_CHARS)) throw failure('invalid', `note has 1 to ${MAX_NOTE_CHARS} characters`);
      if (change.status === undefined && thread === undefined && note === undefined) throw failure('invalid', 'give status, note or thread');
      const writer = appear(session);
      let agent = writer;
      if (of !== undefined) {
        const named = [...agents.values()].filter((a) => a.name === of);
        const found = byId(of) ?? (named.length === 1 ? named[0] : undefined);
        if (!found && named.length > 1) {
          throw failure('invalid', `more than one agent session is called "${of}": give the id that agent_set_name returned to it`);
        }
        if (!found) {
          throw failure('not_found', `no agent session has the id or the name "${of}": it names itself with agent_set_name, and is gone when its session has ended`);
        }
        agent = found;
      }
      agent.shown = true;
      const before = agent.task;
      const kept = thread ?? before?.thread;
      agent.task = { status: change.status ?? before?.status ?? 'working', ...(kept !== undefined ? { thread: kept } : {}) };
      const own = { id: agent.id, name: agent.name };
      // A note is a line of that agent's conversation: neither shown over its head nor said aloud.
      if (thread !== undefined && thread !== before?.thread) chat.add({ from: 'agent', text: `Thread: ${thread}`, agent: own });
      if (note !== undefined) chat.add({ from: 'agent', text: agent === writer ? note : `${writer.name}: ${note}`, agent: own });
      announce();
      return { ...own, ...agent.task };
    },
    lead(session, on) {
      const agent = appear(session);
      leads = leads.filter((lead) => lead !== agent.id);
      if (on) leads.push(agent.id);
      // With whom it leads: the others that said so, and the agent the page hosts.
      const all = [...(hosted && leads.length > 0 ? [hosted.id] : []), ...leads].map(referenceOf).filter((ref) => ref !== null);
      return { id: agent.id, name: agent.name, lead: on, leads: all };
    },
    maySay(agent) {
      if (!led(agent) || now() < (byId(agent)?.maySpeakUntil ?? 0)) return;
      throw failure(
        'not_allowed',
        'Nothing was shown or said. Another agent talks to the player here, and you speak only when spoken to: after the player faces your puppet and speaks to it, take what they said with chat_next and answer with chat_say within 5 minutes. What you have to tell otherwise goes into a note of agent_set_task, or to the agent that started you.',
      );
    },
    spokenTo: (agent) => led(agent) && queue.some((d) => d.request.to === agent),
    handOverLate,
    setHosted(agent) {
      hosted = agent;
      announce();
    },
    agents: list,
    playerRequest: (request) => deliver(request),
    wake(wake) {
      if (!RULES_NAME.test(wake.rules)) return;
      const convo = wake.convo !== undefined && CONVO_KEY.test(wake.convo) ? wake.convo : undefined;
      const { text, peer_id, player, at_ms, to } = wake;
      deliver({ text, peer_id, at_ms, ...(player ? { player } : {}), ...(to !== undefined ? { to } : {}) }, { rules: wake.rules, ...(convo ? { convo } : {}) });
    },
    nextRequest(agent, timeoutMs, signal) {
      if (signal.aborted) return Promise.resolve(null);
      const asking = byId(agent);
      if (asking) {
        asking.asked = true;
        asking.shown = true;
      }
      // A task takes only what is said to it: the rest is for the agents that lead.
      const ownOnly = led(agent);
      const at = queue.findIndex((d) => (d.request.to === undefined ? !ownOnly : d.request.to === agent));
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
        const waiter: Waiter = { agent, ownOnly, resolve: done };
        const abort = (): void => done(null);
        const timer = setTimeout(abort, timeoutMs);
        signal.addEventListener('abort', abort, { once: true });
        waiting.push(waiter);
        announce();
      });
    },
    taken(agent, delivery) {
      // It took what its player said to it: the time it may answer in starts anew.
      const task = delivery.request.to === agent.id && delivery.rules === undefined && !delivery.for_task && led(agent.id) ? byId(agent.id) : undefined;
      if (task) task.maySpeakUntil = now() + REPLY_FOR_MS;
      chat.amend(delivery.line, (m) => ({ ...m, taken_by: { id: agent.id, name: agent.name } }));
    },
    putBack(delivery) {
      if (!toWaiter(delivery)) queue.unshift(delivery);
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
      clearInterval(handingOver);
      clearInterval(guestCheck);
      queue = [];
      events = [];
      agents.clear();
      seen.clear();
    },
  };
}
