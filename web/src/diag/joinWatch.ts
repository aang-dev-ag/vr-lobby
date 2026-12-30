/**
 * Follows a friend's way into the room, from the moment their page reaches the lobby to the first pose or
 * voice packet from it, and says in the page's status where that stands. "Connected" is said once
 * something arrives over the connection, not before; a join that takes too long is said to, with the step
 * it is stuck at. It also knows whether the connection is alive (net/newcomer.ts), and writes down what
 * happens (diag/connectionLog.ts).
 */
import { ago, type ConnectionLog } from './connectionLog.ts';
import { linkAlive, type CallerEvent } from '../net/newcomer.ts';

/** A join that is not done after this is said to be slow: a direct link is usually up within a few seconds, a relayed one within ten. */
export const JOIN_SLOW_MS = 15_000;
/** It is said again this many times, each `JOIN_SLOW_MS` later, and then left standing. */
export const JOIN_SLOW_REPEATS = 8;

export const STATUS_TOGETHER = 'Connected: your friend is here (direct P2P WebRTC)';
export const STATUS_LINK_UP = 'Almost there: the direct link is up, waiting for your friend’s page to send…';
export const STATUS_LINKING = 'Your friend is joining: setting up the direct link…';
export const STATUS_HELD = 'Someone else dialled the lobby while your friend is connected. They wait; your friend keeps their place.';

type Heard = 'pose' | 'voice' | 'message';

export interface JoinWatchPeer {
  readonly connectionState: string;
  readonly linked: boolean;
  /** Each data channel's state by its name; `none` for one that is not there. */
  channelStates(): Record<string, string>;
}

export interface JoinWatchOptions {
  log: ConnectionLog;
  status: (text: string, state?: 'idle' | 'connecting' | 'connected') => void;
  peer: () => JoinWatchPeer | null;
  /** The build before this one handed over a connection that was together already. */
  together?: boolean;
  /** Milliseconds on a clock that only goes forward. */
  now?: () => number;
  setTimeout?: (run: () => void, ms: number) => unknown;
  clearTimeout?: (timer: unknown) => void;
}

export function createJoinWatch(opts: JoinWatchOptions) {
  const now = opts.now ?? (() => performance.now());
  const later = opts.setTimeout ?? ((run, ms) => setTimeout(run, ms));
  const cancel = opts.clearTimeout ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const { log } = opts;

  let together = opts.together === true;
  /** When the friend's page reached the lobby, while they are not in yet. */
  let joiningSince: number | null = null;
  let helloSeen = together;
  let lastHeardMs = together ? now() : -Infinity;
  const last: Record<Heard, number | null> = { pose: null, voice: null, message: null };
  const first: Record<Heard, boolean> = { pose: together, voice: together, message: together };
  let voicePackets = 0;
  let waiting = false;
  let slowTimer: unknown = null;
  let slowSaid = 0;
  let channels: Record<string, string> = {};

  /** The step a join is at, for one that is not done. */
  function stage(): string {
    const peer = opts.peer();
    if (!helloSeen) return 'their page reached the lobby but has not answered yet';
    const state = peer?.connectionState ?? 'new';
    if (state === 'new' || state === 'connecting') return 'the direct link between your two networks is not up yet';
    if (state !== 'connected') return `the direct link is ${state}`;
    if (!peer?.linked) return 'the direct link is up, but its channels have not opened';
    return 'the direct link is up, but nothing arrives from their page';
  }

  function stopSlow(): void {
    if (slowTimer !== null) cancel(slowTimer);
    slowTimer = null;
    slowSaid = 0;
  }

  function slow(): void {
    slowTimer = null;
    if (together || joiningSince === null) return;
    const text = `Your friend has been joining for ${ago(now() - joiningSince)} and is not in yet. Stuck at: ${stage()}.`;
    opts.status(text, 'connecting');
    log.add(`join is slow (${ago(now() - joiningSince)}): ${stage()}`);
    if (++slowSaid < JOIN_SLOW_REPEATS) slowTimer = later(slow, JOIN_SLOW_MS);
  }

  function begin(): void {
    together = false;
    helloSeen = false;
    joiningSince = now();
    for (const kind of ['pose', 'voice', 'message'] as const) first[kind] = false;
    stopSlow();
    slowTimer = later(slow, JOIN_SLOW_MS);
  }

  function arrived(): void {
    if (together || !opts.peer()?.linked) return;
    together = true;
    log.add(`together${joiningSince === null ? '' : ` after ${ago(now() - joiningSince)}`}`);
    joiningSince = null;
    stopSlow();
    opts.status(STATUS_TOGETHER, 'connected');
  }

  const since = (at: number | null): number | null => (at === null ? null : Math.round((now() - at) / 100) / 10);

  return {
    /** The friend's connection is up and something came over it lately: nobody else gets their place. */
    alive: (): boolean => linkAlive({ linked: opts.peer()?.linked === true, lastHeardMs }, now()),

    get together(): boolean {
      return together;
    },

    /** This page opened a lobby or dialled one. */
    started(role: 'host' | 'guest'): void {
      log.add(`session started as ${role}`);
    },

    /** The signalling stream with the friend's page is there: they dialled, or this page reached theirs. */
    reached(role: 'host' | 'guest'): void {
      log.add(role === 'host' ? 'signalling: a page reached the lobby; joining begins' : 'signalling: reached the host’s lobby; joining begins');
      begin();
    },

    /** The signalling stream ended. */
    signallingClosed(reason: string | undefined, linkState: string): void {
      log.add(`signalling stream closed${reason ? ` (${reason})` : ''}; direct link ${linkState}`);
    },

    /** Somebody dialled the host (net/newcomer.ts). */
    caller(event: CallerEvent, caller: number): void {
      const what: Record<CallerEvent, string> = {
        accepted: 'let in: nobody else was there',
        replaced: 'let in, in place of a connection that was not alive',
        held: 'held: the friend’s connection is alive',
        promoted: 'let in after waiting: the friend’s connection went quiet or closed',
        gone: 'left, or gave way to a newer caller, while waiting',
      };
      log.add(`caller #${caller} ${what[event]}`);
      waiting = event === 'held' ? true : event === 'gone' || event === 'promoted' ? false : waiting;
      if (event === 'held') opts.status(STATUS_HELD);
      // The one who waited is gone: what the status said before is true again.
      else if (event === 'gone' && together) opts.status(STATUS_TOGETHER, 'connected');
    },

    /** The friend's page said hello over the signalling. */
    hello(version: number): void {
      helloSeen = true;
      log.add(`hello from the friend’s page (protocol ${version})`);
    },

    /** The direct link changed its state. */
    linkState(state: string): void {
      log.add(`direct link ${state}`);
      if (state === 'connecting' && !together) opts.status(STATUS_LINKING, 'connecting');
      else if (state === 'connected' && !together) {
        if (joiningSince === null) joiningSince = now();
        opts.status(STATUS_LINK_UP, 'connecting');
      } else if (state === 'connected') opts.status(STATUS_TOGETHER, 'connected');
    },

    /** Something came from the friend's page. Called for every packet: it does next to nothing. */
    heard(kind: Heard): void {
      lastHeardMs = last[kind] = now();
      if (!first[kind]) {
        first[kind] = true;
        if (kind !== 'message') log.add(`first ${kind} ${kind === 'pose' ? 'packet' : 'packets'} received`);
      }
      if (!together) arrived();
    },

    /** How many voice packets have been received over this link, as the page counts them once a second. */
    voicePackets(count: number): void {
      if (count > voicePackets) this.heard('voice');
      voicePackets = count;
    },

    /** Once a second: which channels opened or closed since. */
    poll(): void {
      const next = opts.peer()?.channelStates() ?? {};
      for (const name of new Set([...Object.keys(channels), ...Object.keys(next)])) {
        const [was, is] = [channels[name] ?? 'none', next[name] ?? 'none'];
        if (was !== is && (is === 'open' || was === 'open')) log.add(`channel ${name} ${is === 'open' ? 'open' : `closed (${is})`}`);
      }
      channels = next;
    },

    /** The peer was replaced or the session ended: what comes next starts from nothing. */
    reset(why: string): void {
      log.add(why);
      together = false;
      joiningSince = null;
      helloSeen = false;
      lastHeardMs = -Infinity;
      voicePackets = 0;
      waiting = false;
      channels = {};
      for (const kind of ['pose', 'voice', 'message'] as const) {
        first[kind] = false;
        last[kind] = null;
      }
      stopSlow();
    },

    /** Where the connection stands, for an agent's `world_get` and the page's diagnostics. Seconds; null for never. */
    summary() {
      const peer = opts.peer();
      return {
        state: together ? ('together' as const) : joiningSince !== null ? ('joining' as const) : ('alone' as const),
        link: peer?.connectionState ?? 'none',
        alive: this.alive(),
        ...(joiningSince !== null && !together ? { joining_for_s: since(joiningSince), stuck_at: stage() } : {}),
        last_pose_s: since(last.pose),
        last_voice_s: since(last.voice),
        newcomer_waiting: waiting,
        recent: log.recent(6),
      };
    },

    /** The log as text for the player, newest first, under where things stand now. */
    text(): string {
      const s = this.summary();
      const seen = (v: number | null): string => (v === null ? 'never' : `${v} s ago`);
      return log.text([
        `Now: ${s.state}${s.stuck_at ? ` for ${s.joining_for_s} s, stuck at: ${s.stuck_at}` : ''}; direct link ${s.link}${s.alive ? ', alive' : ''}`,
        `Last pose ${seen(s.last_pose_s)}, last voice ${seen(s.last_voice_s)}${s.newcomer_waiting ? '; someone else is waiting to join' : ''}`,
      ]);
    },

    dispose(): void {
      stopSlow();
    },
  };
}

export type JoinWatch = ReturnType<typeof createJoinWatch>;
