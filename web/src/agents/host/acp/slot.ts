/** One open conversation, an instance in the room (docs/AGENT-LAYERS.md), and how it looks to the page. */
import type { HostedAgent } from '../../../agentUi/types.ts';
import type { Persona } from '../../../persona/messages.ts';
import { instanceName } from '../../../persona/instances.ts';
import type { AgentRef, OpenConvo, SessionState } from '../../agentChat.ts';
import type { AgentReply } from '../../agentLink.ts';
import type { ExecChannel } from './client.ts';
import type { Waiting } from './records.ts';
import type { AcpSession } from './session.ts';
import type { PlayerSide } from '../../../ui/guest.ts';

/** The id of the hosted agent among the room's agents (`HOSTED_AGENT_ID` of agents/agentChat.ts). */
export const HOSTED_ID = 'acp';

/** A conversation of a persona: it runs while the persona stands in the room, and is kept for the next time. */
export interface PersonaTalk {
  id: string;
  /** The digest of the persona as it is: a changed one starts a new conversation. */
  version: string;
  name: string;
  instructions: string;
  model?: string | undefined;
  effort?: string | undefined;
  color?: string | undefined;
  /**
   * The permission mode its owner allowed it, by the agent's id of it; null: as chosen for its agent. One
   * given as it is counts for its owner's turns only; a function asks the approvals, also for the friend's.
   */
  mode: string | null | (() => string | null);
  /** The persona itself, kept with the instance so that it comes back as it was spawned. */
  recipe?: Persona | undefined;
}

export interface Slot {
  /** Without one, it is an instance of the plain persona of its agent. */
  persona?: PersonaTalk;
  key: string;
  /** Which of its persona's instances in the room it is. */
  nth: number;
  /** The name the player gave it, over the one it has by its persona. */
  label?: string;
  /** As `AcpRecord.place`. */
  place?: string;
  source: string;
  /** The agent's process, or null between processes and while it is parked. */
  session: AcpSession | null;
  /** Of a process, to take it up again after the connection to the bridge was lost. */
  channel: ExecChannel | null;
  /** The agent's id of the conversation, once known. */
  acpId: string | null;
  /** It was opened as a new one. */
  fresh: boolean;
  title: string;
  prompted: boolean;
  paused: boolean;
  /** A turn was stopped or failed, so Resume should ask the agent to continue. */
  interrupted: boolean;
  /** Its process was given up while it sat in the background; it comes back when it is chosen. */
  parked: boolean;
  waiting: Waiting[];
  /** Who of the two the running turn is from, or the last one. */
  player?: PlayerSide | undefined;
  /** What was asked in the running turn or the last one, with what was asked in those that were stopped for it. */
  asked?: string;
  /** The request of the running turn or the last one. */
  running?: Waiting;
  usedAt: number;
  activeAt: number;
  launching: Promise<boolean> | null;
  /** Why no process could be had. */
  failure: { code: string; message: string } | null;
  lastReply: AgentReply | null;
  restartFailedAt: number | null;
  onlyWhenTold: boolean;
  seen: HostedAgent['status'] | null;
  pastTold: boolean;
  /** When it last changed, for the list. */
  updatedMs: number;
}

export function newSlot(key: string, source: string, acpId: string | null): Slot {
  const now = Date.now();
  return {
    key,
    nth: 1,
    source,
    session: null,
    channel: null,
    acpId,
    fresh: acpId === null,
    title: '',
    prompted: acpId !== null,
    paused: false,
    interrupted: false,
    parked: false,
    waiting: [],
    usedAt: now,
    activeAt: now,
    launching: null,
    failure: null,
    lastReply: null,
    restartFailedAt: null,
    onlyWhenTold: false,
    seen: null,
    pastTold: false,
    updatedMs: now,
  };
}

/** Not yet anything to come back to. */
export const isUntouched = (s: Slot): boolean => s.fresh && !s.prompted && s.waiting.length === 0;
/** A blank conversation of an agent goes again when the player turns elsewhere; a persona was stood up. */
export const isBlank = (s: Slot): boolean => !s.persona && isUntouched(s);

export function viewOf(slot: Slot): HostedAgent {
  const name = slot.session?.view().name ?? slot.source;
  const bare = (status: HostedAgent['status']): HostedAgent => ({ name, status, provider_id: slot.source });
  let agent: HostedAgent;
  if (slot.launching && (!slot.session || slot.session.status === 'error')) agent = bare('starting');
  else if (slot.parked) agent = bare('idle');
  else if (slot.session) agent = slot.session.view();
  else if (slot.failure) agent = { ...bare('error'), error: slot.failure };
  else agent = bare('stopped');
  if (slot.paused) agent.paused = true;
  return agent;
}

export const isBusy = (status: HostedAgent['status']): boolean => status === 'working' || status === 'waiting-permission' || status === 'starting';

/** Its process is gone, or never came up, and nothing is being done about it. */
export function isDown(slot: Slot): boolean {
  const status = viewOf(slot).status;
  return slot.launching === null && (status === 'error' || status === 'stopped');
}

export function stateOf(slot: Slot): SessionState {
  const status = viewOf(slot).status;
  if (status === 'working') return 'working';
  if (status === 'waiting-permission') return 'asking';
  if (status === 'starting') return 'starting';
  return status === 'idle' ? 'ready' : 'error';
}

/** The persona it is an instance of. */
export const personaOf = (s: Pick<Slot, 'persona' | 'source'>): string => s.persona?.id ?? `plain:${s.source}`;

/** What it is called: by its persona, never by what its agent makes of the conversation. */
export const nameOf = (s: Slot): string => s.label ?? instanceName(s.persona?.name ?? viewOf(s).name, s.nth);

export function openConvo(slot: Slot, title: string): OpenConvo {
  return {
    key: slot.key,
    id: slot.acpId,
    name: nameOf(slot),
    title,
    state: stateOf(slot),
    home: slot.place ?? `instance:${slot.key}`,
    ...(slot.persona ? { persona: true } : {}),
    ...(slot.persona?.color ? { color: slot.persona.color } : {}),
    ...(slot.paused ? { paused: true as const } : {}),
  };
}

export const agentRef = (slot: Slot): AgentRef => ({ id: HOSTED_ID, name: nameOf(slot) });
