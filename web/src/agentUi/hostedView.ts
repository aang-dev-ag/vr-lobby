import type { AgentStatus, HostedAgent } from './types.ts';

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
  const text = STATUS_TEXT[agent.status];
  return agent.activity && agent.status === 'working' ? `${text} ${agent.activity}` : text;
}

/** A turn is under way that can be stopped. */
export function canStop(agent: HostedAgent): boolean {
  return agent.status === 'working' || agent.status === 'waiting-permission';
}

/** It has ended, and only the player can have it started again. Never together with `canStop`. */
export function canRestart(agent: HostedAgent): boolean {
  return agent.status === 'error' || agent.status === 'stopped';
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
