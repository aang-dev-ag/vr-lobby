import type { AgentStatus, HostedAgent, Permission } from './types.ts';

/** How much of a running answer the page shows: its newest part. */
export const LIVE_REPLY_MAX = 2000;

const STATUS_TEXT: Readonly<Record<AgentStatus, string>> = {
  starting: 'starting…',
  idle: 'ready',
  working: 'working…',
  'waiting-permission': 'waiting for your answer',
  error: 'stopped by an error',
  stopped: 'stopped',
};

/** How the hosted agent is, in words, with what it is doing. */
export function hostedStatusText(agent: HostedAgent): string {
  if (agent.paused) {
    if (agent.status === 'working' || agent.status === 'waiting-permission' || agent.status === 'starting') return 'stopping…';
    if (agent.status === 'idle') return 'paused';
  }
  const text = STATUS_TEXT[agent.status];
  return agent.activity && agent.status === 'working' ? `${text} ${agent.activity}` : text;
}

/** A turn is under way that can be stopped. */
export function canStop(agent: HostedAgent): boolean {
  return !agent.paused && (agent.status === 'working' || agent.status === 'waiting-permission');
}

/** The conversation was paused and is ready to be resumed. */
export function canResume(agent: HostedAgent): boolean {
  return agent.paused === true && agent.status === 'idle';
}

/** It has ended, and only the player can have it started again. Never together with `canStop`. */
export function canRestart(agent: HostedAgent): boolean {
  return agent.status === 'error' || agent.status === 'stopped';
}

/** Whether auto-approve can be switched: there is an agent that could ask something. */
export function canAutoApprove(agent: HostedAgent): boolean {
  return agent.status === 'idle' || canStop(agent);
}

/**
 * The player's choice of a permission mode (`mode`, the agent's id of it), their switch where there are no
 * modes to choose, or their answer to the confirmation `id`. `permissionId`: the waiting question they want
 * allowed with it.
 */
export interface AutoApproveWish {
  on: boolean;
  id?: string;
  permissionId?: string;
  mode?: string;
}

/** What the host asks before it answers in the player's place. The words are the host's own, never the agent's. */
export interface AutoApproveAsk {
  heading: string;
  title: string;
  /** What waits now, in the agent's words. */
  detail: string[];
  buttons: Array<{ key: 'on' | 'on-waiting' | 'cancel'; label: string; wish: AutoApproveWish }>;
}

export function autoApproveAsk(agent: HostedAgent): AutoApproveAsk | null {
  if (!agent.confirm) return null;
  const { id } = agent.confirm;
  const waiting: Permission | undefined = agent.permission;
  const buttons: AutoApproveAsk['buttons'] = [{ key: 'on', label: 'Turn on', wish: { on: true, id } }];
  // As auto-approve itself does: once, or not at all.
  if (waiting?.options.some((o) => o.kind === 'allow_once')) {
    buttons.push({ key: 'on-waiting', label: 'Turn on and allow this', wish: { on: true, id, permissionId: waiting.id } });
  }
  buttons.push({ key: 'cancel', label: 'Cancel', wish: { on: false } });
  return {
    heading: agent.confirm.title ? 'Permissions' : 'Auto-approve',
    // The mode's own question, or that of a bridge that has only the one switch.
    title: agent.confirm.title ?? 'The agent will run commands and change files without asking you. Turn on?',
    detail: waiting ? [`A question is waiting: ${waiting.title}`, ...waiting.detail] : [],
    buttons,
  };
}

/** Which question is before the player, the host's own or the agent's: another one means other buttons in the same place. */
export function askKey(agent: HostedAgent | null): string | null {
  const waiting = agent?.permission?.id;
  if (agent?.confirm) return `confirm ${agent.confirm.id} ${waiting ?? ''}`;
  return waiting ?? null;
}

/**
 * What the hosted agent is saying right now, put together from the pieces. Only while its turn runs: the
 * finished answer is a message of the conversation. Thinking aloud shows until the answer goes on.
 */
export class LiveReply {
  text = '';
  /** `text` is it thinking aloud. */
  thought = false;
  private turn: number | null = null;

  /** True when there is something else to show now. */
  add(piece: { turn: number; text: string; done: boolean; thought?: boolean }): boolean {
    const before = this.text;
    const wasThought = this.thought;
    const thought = piece.thought === true;
    if (piece.turn !== this.turn || thought !== this.thought) this.text = '';
    this.turn = piece.turn;
    this.thought = thought;
    if (piece.done) {
      this.text = '';
      this.thought = false;
    } else {
      this.text = (this.text + piece.text).slice(-LIVE_REPLY_MAX);
    }
    return this.text !== before || this.thought !== wasThought;
  }

  clear(): void {
    this.text = '';
    this.thought = false;
    this.turn = null;
  }
}

/**
 * Whether the panel changed while the player could not see it, for the dot on the wrist menu. What it
 * looked like when this page first heard of it is not news, nor is the same panel again after a
 * reconnect, nor its state: a running timer would light the dot for good.
 */
export class PanelNews {
  unread = false;
  private known: string | null = null;

  /** A panel arrived (or null: there is none). `seen`: it is open in front of the player. */
  arrived(panel: unknown, seen: boolean): void {
    // The revision is the bridge's count, which starts again with it.
    const next = JSON.stringify(panel ?? null, (key, value: unknown) => (key === 'revision' ? undefined : value));
    if (this.known !== null && next !== this.known && !seen) this.unread = true;
    this.known = next;
  }

  opened(): void {
    this.unread = false;
  }
}
