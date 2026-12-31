/**
 * The conversation between the player and their agents, and the list of agents to choose from. Both
 * are kept by the lobby bridge and sent to the page (`acp.agents`, `acp.convo_message` and
 * `acp.chat_history`; the source of truth is bridge/crates/bridge-proto, see bridgeV2.ts).
 * Here: reading them, and putting them into words for the page and for the panel in VR.
 */

export const MAX_AGENT_NAME_CHARS = 24;
/** How much of the conversation the bridge keeps, and the page with it. */
export const MAX_CHAT_MESSAGES = 1000;
/** The id of the agent the bridge hosts itself: it refuses a request while it is busy, others queue theirs. */
export const HOSTED_AGENT_ID = 'acp';
const MAX_ID_CHARS = 64;
const MAX_CLIENT_CHARS = 40;
const MAX_TEXT_CHARS = 4000;

/** An agent session, as the bridge names it. */
export interface AgentRef {
  /** `a1`, `a2`, …; `api` for callers of the bridge's HTTP API. */
  id: string;
  /** `Agent 1` until the agent names itself. */
  name: string;
}

export interface AgentInfo extends AgentRef {
  /** The program, as it introduced itself (`claude-code`). */
  client?: string;
  /** It is the puppet of a T3 Code thread (`lobby_set_name` with `thread_id`). */
  thread?: true;
  /** A puppet of a thread only: the thread is at work, or owes an answer to what was said to it. */
  working?: true;
  /** It is waiting for a request now. */
  listening: boolean;
  /** Not heard from for a minute: thinking for long, or gone without saying so. */
  silent?: true;
  /** What it said of the task it is there for (`lobby_task`): then that is how it is, whatever `listening` says. */
  task?: AgentTask;
}

/** From a bridge that has `agent_tasks`. `thread`: where the task's own conversation is kept, as the agent named it. */
export interface AgentTask {
  status: 'working' | 'finished';
  thread?: string;
}

const MAX_THREAD_CHARS = 80;

function readTask(raw: unknown): AgentTask | null {
  if (!isObject(raw) || (raw.status !== 'working' && raw.status !== 'finished')) return null;
  const thread = typeof raw.thread === 'string' ? oneLine(raw.thread, MAX_THREAD_CHARS) : '';
  return { status: raw.status, ...(thread ? { thread } : {}) };
}

export interface ChatMessage {
  id: number;
  at_ms: number;
  from: 'player' | 'agent';
  text: string;
  /** From an agent: who said it. From the player: whom it was for; absent when for any agent. */
  agent?: AgentRef;
  spoken?: true;
  /** From the player: started by a button of the hosted agent's panel, whose text this is. */
  panel?: true;
  /** From the player, with a picture of what they saw. */
  picture?: true;
  /** From a rule set in the room, by this name, and not from the player. */
  rules?: string;
  /** News from a program, by this name, that woke the agent; not from the player. */
  event?: string;
  /** From the player: the agent that received it. Absent while it waits. */
  taken_by?: AgentRef;
  /** From the player: no agent will get it. */
  undelivered?: true;
  /** From the player, by voice: a command for the lobby itself, and what came of it. No agent gets it. */
  host?: string;
  /** With the hosted agent: the key of the open conversation it is of (`AgentSessions.open`). */
  convo?: string;
  /** Said before the conversation was opened: told again from the agent's record of it. */
  past?: true;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** One line, without control characters: these are shown in a list and drawn on a canvas. */
const oneLine = (text: string, max: number): string => text.replace(/\p{C}+/gu, ' ').trim().slice(0, max);

export function readAgentRef(raw: unknown): AgentRef | null {
  if (!isObject(raw) || typeof raw.id !== 'string' || !raw.id || raw.id.length > MAX_ID_CHARS) return null;
  const name = typeof raw.name === 'string' ? oneLine(raw.name, MAX_AGENT_NAME_CHARS) : '';
  return { id: raw.id, name: name || raw.id };
}

/** The `agents` of an `agents` event. Anything else, as from a bridge that does not name them, is an empty list. */
export function readAgents(raw: unknown): AgentInfo[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const list: AgentInfo[] = [];
  for (const item of raw.slice(0, 64)) {
    const ref = readAgentRef(item);
    if (!ref || seen.has(ref.id)) continue;
    seen.add(ref.id);
    const { client, listening } = item as Record<string, unknown>;
    const program = typeof client === 'string' ? oneLine(client, MAX_CLIENT_CHARS) : '';
    const task = readTask((item as Record<string, unknown>).task);
    list.push({
      ...ref,
      ...(program ? { client: program } : {}),
      ...((item as Record<string, unknown>).thread === true ? { thread: true as const } : {}),
      ...((item as Record<string, unknown>).working === true ? { working: true as const } : {}),
      listening: listening === true,
      ...((item as Record<string, unknown>).silent === true ? { silent: true as const } : {}),
      ...(task ? { task } : {}),
    });
  }
  return list;
}

export function readChatMessage(raw: unknown): ChatMessage | null {
  if (!isObject(raw) || typeof raw.id !== 'number' || !Number.isFinite(raw.id)) return null;
  if (raw.from !== 'player' && raw.from !== 'agent') return null;
  if (typeof raw.text !== 'string') return null;
  const message: ChatMessage = {
    id: raw.id,
    at_ms: typeof raw.at_ms === 'number' && Number.isFinite(raw.at_ms) ? raw.at_ms : 0,
    from: raw.from,
    text: raw.text.slice(0, MAX_TEXT_CHARS),
  };
  const agent = readAgentRef(raw.agent);
  if (agent) message.agent = agent;
  if (typeof raw.convo === 'string' && CONVO_KEY.test(raw.convo)) message.convo = raw.convo;
  if (raw.past === true) message.past = true;
  if (raw.from === 'player') {
    if (raw.spoken === true) message.spoken = true;
    if (raw.panel === true) message.panel = true;
    if (typeof raw.event === 'string') message.event = oneLine(raw.event, MAX_AGENT_NAME_CHARS);
    if (raw.picture === true) message.picture = true;
    if (typeof raw.rules === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(raw.rules)) message.rules = raw.rules;
    const taker = readAgentRef(raw.taken_by);
    if (taker) message.taken_by = taker;
    if (raw.undelivered === true) message.undelivered = true;
    const host = typeof raw.host === 'string' ? oneLine(raw.host, 120) : '';
    if (host) message.host = host;
  }
  return message;
}

/** The `messages` of a `chat_history` event: the latest `MAX_CHAT_MESSAGES`, oldest first. */
export function readChatHistory(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const list: ChatMessage[] = [];
  for (const item of raw.slice(-MAX_CHAT_MESSAGES)) {
    const message = readChatMessage(item);
    if (message) list.push(message);
  }
  return list;
}

/** `chat` with `message` added, or put in the place of the one it replaces (same `id`). */
export function mergeChat(chat: readonly ChatMessage[], message: ChatMessage): ChatMessage[] {
  const at = chat.findIndex((m) => m.id === message.id);
  if (at >= 0) return chat.map((m, i) => (i === at ? message : m));
  return [...chat, message].slice(-MAX_CHAT_MESSAGES);
}

/** For a list to choose from: the name, and the program when the name does not say it. */
export function agentLabel(agent: AgentInfo): string {
  return agent.client && !agent.name.includes(agent.client) ? `${agent.name} (${agent.client})` : agent.name;
}

/**
 * Whether the agent is waiting for the player now, in a word. `hosted`: how the bridge's own agent is
 * (`HostedAgent.status`), whose entry in the list stays when it has ended.
 */
export function agentActivity(agent: AgentInfo, hosted?: string): string {
  if (agent.id === HOSTED_AGENT_ID && (hosted === 'error' || hosted === 'stopped')) return 'not running';
  if (agent.task && !agent.listening) return agent.task.status === 'finished' ? 'finished' : 'working';
  return agent.listening ? 'listening' : agent.silent ? 'silent for a while' : 'busy';
}

// --- The conversations of the hosted agent (bridge: `sessions`), to choose which one to go on with.

export const MAX_SESSIONS = 9;
const MAX_SESSION_TITLE_CHARS = 80;

/** One conversation the hosted agent has kept. `title` is the agent's own word for it: text, never HTML. */
export interface SessionInfo {
  id: string;
  title: string;
  /** When it last changed; 0 when the agent did not say. */
  changedMs: number;
  /** It is open, with an agent process of its own: what that is doing. Absent: not open. */
  state?: SessionState;
}

/** `desktop`: it was handed to the Claude desktop app, and takes nothing here until that lets it go. */
export type SessionState = 'working' | 'asking' | 'starting' | 'ready' | 'error' | 'desktop';
const SESSION_STATES: readonly string[] = ['working', 'asking', 'starting', 'ready', 'error', 'desktop'];

/** What an open conversation is doing, in a word or two; empty for one that is not open. */
export function sessionStateWord(state: SessionState | undefined): string {
  if (state === undefined) return '';
  return { working: 'working', asking: 'asks you', starting: 'starting', ready: 'open', error: 'stopped', desktop: 'on desktop' }[state];
}

/** How the bridge names a conversation while it is open. */
const CONVO_KEY = /^c\d{1,9}$/;

/** A conversation that has an agent of its own at work or waiting: the player can talk to it without a wait. */
export interface OpenConvo {
  key: string;
  /** What the one in the room is called, where that is not the conversation's title. */
  name?: string;
  /** The agent's id of it, once it has one. */
  id: string | null;
  title: string;
  state: SessionState;
  /** It can be handed to the Claude desktop app. */
  canDesktop: boolean;
  /** A persona's: it is not among the agent's own conversations. */
  persona?: boolean;
  /** Optional `#rrggbb` body colour for this instance's puppet. */
  color?: string;
  /** What it is known by after a reload, where its key is its own for good; else it goes by `id`. */
  home?: string;
  /** The player stopped this conversation; queued prompts and wakes wait until it is resumed. */
  paused?: true;
}

export interface AgentSessions {
  /** Newest first. */
  sessions: SessionInfo[];
  /** The one that is open; null for a new one with nothing in it yet. */
  current: string | null;
  /** False: this agent cannot list or reopen them, or is not running. */
  can: boolean;
  /** Those that are open, in the order they were opened. */
  open: OpenConvo[];
  /** The key of the one the player talks to; null from a bridge that does not say. */
  front: string | null;
  /** Those the player has put away: kept, but not in `sessions`. */
  archived: SessionInfo[];
  /** False from a bridge that is older than archiving: it would not answer. */
  canArchive: boolean;
}

/** In a list of conversations to choose from, a persona's is named by the key it is open under. */
export const PERSONA_CHOICE = 'persona:';

/**
 * The conversations to choose from, the running personas' first. With a persona in front it is the chosen one, and
 * there is nothing to put away.
 */
export function withPersonas(all: AgentSessions): AgentSessions {
  const personas = all.open.filter((o) => o.persona);
  if (personas.length === 0) return all;
  const front = personas.find((o) => o.key === all.front);
  return {
    ...all,
    sessions: [...personas.map((o) => ({ id: PERSONA_CHOICE + o.key, title: `Persona: ${o.name ?? o.title}`, changedMs: 0 })), ...all.sessions],
    ...(front ? { current: PERSONA_CHOICE + front.key, canArchive: false } : {}),
  };
}

/** The list as the agent's panel takes it; null when there is none to choose from. */
export function panelSessions(heard: AgentSessions | null) {
  if (!heard?.can) return null;
  const all = withPersonas(heard);
  return {
    items: all.sessions.map((s) => ({ id: s.id, title: s.title, mark: sessionStateWord(s.state) })),
    current: all.current,
    archived: all.archived.map((s) => ({ id: s.id, title: s.title })),
    canArchive: all.canArchive,
  };
}

/** A `sessions` event of the bridge. What is not usable in it is left out. */
export function readSessions(raw: Record<string, unknown>): AgentSessions {
  const rowsOf = (list: unknown): SessionInfo[] => {
    const out: SessionInfo[] = [];
    for (const item of Array.isArray(list) ? list : []) {
      if (out.length >= MAX_SESSIONS) break;
      if (!isObject(item) || typeof item.id !== 'string' || !item.id || item.id.length > 512) continue;
      const title = typeof item.title === 'string' ? item.title.replace(/\s+/g, ' ').trim().slice(0, MAX_SESSION_TITLE_CHARS) : '';
      const changed = typeof item.changed_ms === 'number' && Number.isFinite(item.changed_ms) ? item.changed_ms : 0;
      const state = typeof item.state === 'string' && SESSION_STATES.includes(item.state) ? (item.state as SessionState) : undefined;
      out.push({ id: item.id, title, changedMs: changed, ...(state ? { state } : {}) });
    }
    return out;
  };
  const sessions = rowsOf(raw.sessions);
  const current = typeof raw.current === 'string' && sessions.some((s) => s.id === raw.current) ? raw.current : null;
  const open: OpenConvo[] = [];
  for (const item of Array.isArray(raw.open) ? raw.open : []) {
    if (open.length >= MAX_SESSIONS) break;
    if (!isObject(item) || typeof item.key !== 'string' || !CONVO_KEY.test(item.key) || open.some((o) => o.key === item.key)) continue;
    const title = typeof item.title === 'string' ? item.title.replace(/\s+/g, ' ').trim().slice(0, MAX_SESSION_TITLE_CHARS) : '';
    const state = typeof item.state === 'string' && SESSION_STATES.includes(item.state) ? (item.state as SessionState) : 'ready';
    open.push({
      key: item.key,
      id: typeof item.id === 'string' && item.id.length <= 512 ? item.id : null,
      title,
      state,
      canDesktop: item.can_desktop === true,
      ...(item.persona === true ? { persona: true } : {}),
      ...(typeof item.color === 'string' && /^#[0-9a-f]{6}$/i.test(item.color) ? { color: item.color.toLowerCase() } : {}),
      ...(item.paused === true ? { paused: true as const } : {}),
    });
  }
  const front = typeof raw.front === 'string' && open.some((o) => o.key === raw.front) ? raw.front : null;
  return { sessions, current, can: raw.can === true, open, front, archived: rowsOf(raw.archived).filter((a) => !sessions.some((s) => s.id === a.id)), canArchive: Array.isArray(raw.archived) };
}

/** What to call a conversation. */
export function sessionName(session: SessionInfo): string {
  return session.title || 'Untitled conversation';
}

/** The conversation that is open, in words; null when there is none to speak of. */
export function currentSessionName(all: AgentSessions | null): string | null {
  if (!all?.can) return null;
  const open = all.sessions.find((s) => s.id === all.current);
  return open ? sessionName(open) : 'New conversation';
}

/**
 * Who gets what the player says next, by name. Without a choice that is the agent the bridge hosts, which takes
 * every request that is not for another one, or the only agent there is; with several and no hosted one, whichever
 * asks first.
 */
export function talkTargetName(agents: readonly AgentInfo[], target: AgentRef | null): string {
  if (target) return target.name;
  const hosted = agents.find((a) => a.id === HOSTED_AGENT_ID);
  return hosted?.name ?? (agents.length === 1 ? agents[0].name : 'any agent');
}

/**
 * The choice after `current` when stepping through "any agent" (null) and then each agent, as a
 * single button in VR does. A choice that is no longer in the list steps to "any agent".
 */
export function nextTarget(agents: readonly AgentInfo[], current: string | null): string | null {
  if (current === null) return agents[0]?.id ?? null;
  const at = agents.findIndex((a) => a.id === current);
  return at < 0 ? null : (agents[at + 1]?.id ?? null);
}

export interface ChatLine {
  /** `You`, `You → Builder`, or the agent's name. */
  who: string;
  text: string;
  /** For the player's own lines: where the request is. '' for an agent's line. */
  status: string;
  /** The request did not and will not arrive. */
  failed: boolean;
}

/** A message in words. */
export function chatLine(message: ChatMessage): ChatLine {
  if (message.from === 'agent') {
    return { who: message.agent?.name ?? 'Agent', text: message.text, status: '', failed: false };
  }
  const { agent, taken_by: taker } = message;
  // What a game told an agent is not what the player said.
  const from = message.rules ? `Game “${message.rules}”` : (message.event ?? 'You');
  const who = agent ? `${from} → ${agent.name}` : from;
  // What was said before is told as it was: who received it then is not known.
  if (message.past) return { who: 'You', text: message.text, status: 'earlier', failed: false };
  const how = message.panel ? 'from your panel · ' : message.spoken ? 'spoken · ' : '';
  const said = message.picture ? `${how}with a picture · ` : how;
  if (message.host) return { who: 'You → lobby', text: message.text, status: `${said}${message.host}`, failed: false };
  if (message.undelivered) {
    const why = agent?.id === HOSTED_AGENT_ID ? `${agent.name} is not running, or too many were waiting` : agent ? `${agent.name} is gone` : 'too many were waiting';
    return { who, text: message.text, status: `${said}not delivered: ${why}`, failed: true };
  }
  if (!taker) return { who, text: message.text, status: `${said}waiting to be picked up`, failed: false };
  const by = agent && agent.id === taker.id ? 'received' : `received by ${taker.name}`;
  return { who, text: message.text, status: said + by, failed: false };
}

/** Whether a line was said by, or to, another than the hosted agent: it is of none of its conversations. */
export function ofAnotherAgent(line: Pick<ChatMessage, 'agent' | 'taken_by'>): boolean {
  const named = [line.agent, line.taken_by].filter((a) => a !== undefined);
  return named.length > 0 && named.every((a) => a.id !== HOSTED_AGENT_ID);
}

/**
 * The lines of what one agent's window shows. `convo`: its conversation of the hosted agent. Otherwise `id` is the
 * agent's; a request nobody has taken yet and that names nobody shows with the one that is talked to (`selected`).
 */
export function chatOfAgent(chat: readonly ChatMessage[], who: { convo?: string | undefined; id: string }, selected: boolean, front: string | null): readonly ChatMessage[] {
  // Another agent's lines are not this one's, also where they were once filed under its conversation.
  if (who.convo !== undefined) return chatOf(chat, who.convo, front).filter((m) => !ofAnotherAgent(m));
  return chat.filter((m) => {
    // The hosted agent without conversations of its own: its lines carry a key all the same.
    if (who.id === HOSTED_AGENT_ID && m.convo !== undefined) return true;
    if (m.convo !== undefined) return false;
    if (m.agent?.id === who.id || m.taken_by?.id === who.id) return true;
    return !m.agent && !m.taken_by && selected;
  });
}

/**
 * The lines of one open conversation: its own, and with the one in front those that are of no conversation (the
 * lobby's words, other agents). Without `key` (no hosted agent, or one conversation only) all of them.
 */
export function chatOf(chat: readonly ChatMessage[], key: string | null, front: string | null): readonly ChatMessage[] {
  if (key === null) return chat;
  return chat.filter((m) => (m.convo === undefined ? key === front : m.convo === key));
}
