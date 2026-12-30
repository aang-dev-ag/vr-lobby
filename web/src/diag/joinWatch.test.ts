import { describe, expect, it } from 'vitest';
import { ConnectionLog } from './connectionLog.ts';
import { JOIN_SLOW_MS, JOIN_SLOW_REPEATS, STATUS_HELD, STATUS_LINKING, STATUS_LINK_UP, STATUS_TOGETHER, createJoinWatch } from './joinWatch.ts';
import { LINK_QUIET_MS } from '../net/newcomer.ts';

function page(together = false) {
  let now = 0;
  let stored: string | null = null;
  const peer = { connectionState: 'new', linked: false, channels: {} as Record<string, string> };
  const said: Array<{ text: string; state: string | undefined }> = [];
  const timers: Array<{ run: () => void; at: number }> = [];
  const log = new ConnectionLog({ read: () => stored, write: (v) => (stored = v) }, () => now);
  const watch = createJoinWatch({
    log,
    status: (text, state) => said.push({ text, state }),
    peer: () => ({ connectionState: peer.connectionState, linked: peer.linked, channelStates: () => peer.channels }),
    together,
    now: () => now,
    setTimeout: (run, ms) => {
      const timer = { run, at: now + ms };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => void timers.splice(timers.indexOf(timer as (typeof timers)[number]), 1),
  });
  /** Lets time pass, with the timers that are due. */
  const pass = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers.splice(timers.indexOf(due), 1);
      now = due.at;
      due.run();
    }
    now = end;
  };
  const up = (): void => {
    peer.connectionState = 'connected';
    peer.linked = true;
    watch.linkState('connected');
  };
  return { watch, peer, said, log, pass, up, last: () => said.at(-1)?.text, whats: () => log.events.map((e) => e.what) };
}

describe('the status of a join', () => {
  it('says "Connected" only once something arrives from the friend’s page', () => {
    const p = page();
    p.watch.reached('host');
    p.watch.hello(2);
    p.peer.connectionState = 'connecting';
    p.watch.linkState('connecting');
    expect(p.said.at(-1)).toEqual({ text: STATUS_LINKING, state: 'connecting' });
    p.up();
    expect(p.said.at(-1)).toEqual({ text: STATUS_LINK_UP, state: 'connecting' });
    expect(p.watch.together).toBe(false);
    expect(p.said.some((s) => s.text.startsWith('Connected'))).toBe(false);
    p.watch.heard('pose');
    expect(p.said.at(-1)).toEqual({ text: STATUS_TOGETHER, state: 'connected' });
    expect(p.watch.together).toBe(true);
    expect(p.watch.summary().state).toBe('together');
  });

  it('takes voice alone for a friend whose page draws nothing', () => {
    const p = page();
    p.watch.reached('guest');
    p.up();
    p.watch.voicePackets(0);
    expect(p.watch.together).toBe(false);
    p.watch.voicePackets(50);
    expect(p.watch.together).toBe(true);
    expect(p.whats()).toContain('first voice packets received');
  });

  it('is not together over a link whose channels are not open', () => {
    const p = page();
    p.watch.reached('host');
    p.peer.connectionState = 'connected';
    p.watch.linkState('connected');
    p.watch.voicePackets(50);
    expect(p.watch.together).toBe(false);
  });

  it('says so, with the step, when a join takes too long', () => {
    const p = page();
    p.watch.reached('host');
    p.pass(JOIN_SLOW_MS - 1);
    expect(p.said).toEqual([]);
    p.pass(1);
    expect(p.last()).toBe('Your friend has been joining for 15 s and is not in yet. Stuck at: their page reached the lobby but has not answered yet.');
    p.watch.hello(2);
    p.peer.connectionState = 'connecting';
    p.pass(JOIN_SLOW_MS);
    expect(p.last()).toContain('for 30 s');
    expect(p.last()).toContain('the direct link between your two networks is not up yet');
    p.peer.connectionState = 'connected';
    p.pass(JOIN_SLOW_MS);
    expect(p.last()).toContain('its channels have not opened');
    p.peer.linked = true;
    p.pass(JOIN_SLOW_MS);
    expect(p.last()).toContain('nothing arrives from their page');
    expect(p.watch.summary()).toMatchObject({ state: 'joining', joining_for_s: 60, stuck_at: 'the direct link is up, but nothing arrives from their page' });
    // It ends by itself, and with the join.
    const before = p.said.length;
    p.pass(JOIN_SLOW_MS * (JOIN_SLOW_REPEATS + 5));
    expect(p.said.length).toBe(before + JOIN_SLOW_REPEATS - 4);
    p.watch.heard('pose');
    expect(p.last()).toBe(STATUS_TOGETHER);
    p.pass(JOIN_SLOW_MS * 3);
    expect(p.last()).toBe(STATUS_TOGETHER);
  });

  it('says nothing of a slow join that was done in time', () => {
    const p = page();
    p.watch.reached('host');
    p.up();
    p.watch.heard('pose');
    p.pass(JOIN_SLOW_MS * 2);
    expect(p.last()).toBe(STATUS_TOGETHER);
  });

  it('says it again when a link that dropped for a moment is back', () => {
    const p = page();
    p.watch.reached('host');
    p.up();
    p.watch.heard('pose');
    p.watch.linkState('disconnected');
    p.watch.linkState('connected');
    expect(p.last()).toBe(STATUS_TOGETHER);
  });

  it('takes over a connection that was together without saying anything', () => {
    const p = page(true);
    p.peer.connectionState = 'connected';
    p.peer.linked = true;
    expect(p.watch.together).toBe(true);
    expect(p.watch.alive()).toBe(true);
    p.watch.heard('pose');
    expect(p.said).toEqual([]);
  });
});

describe('whether the connection is alive', () => {
  it('is, while the link is up and something came lately', () => {
    const p = page();
    p.watch.reached('host');
    p.up();
    expect(p.watch.alive()).toBe(false);
    p.watch.heard('pose');
    expect(p.watch.alive()).toBe(true);
    p.pass(LINK_QUIET_MS - 1);
    expect(p.watch.alive()).toBe(true);
    p.pass(1);
    expect(p.watch.alive()).toBe(false);
    p.watch.heard('message');
    expect(p.watch.alive()).toBe(true);
    p.peer.linked = false;
    expect(p.watch.alive()).toBe(false);
  });

  it('is not, after the peer was replaced', () => {
    const p = page();
    p.watch.reached('host');
    p.up();
    p.watch.heard('pose');
    p.watch.reset('peer replaced');
    expect(p.watch.alive()).toBe(false);
    expect(p.watch.together).toBe(false);
    expect(p.watch.summary()).toMatchObject({ state: 'alone', last_pose_s: null, last_voice_s: null });
  });
});

describe('what is written down', () => {
  it('has the join from the first dial to the first packets, without anything that names anyone', () => {
    const p = page();
    p.watch.started('host');
    p.watch.caller('accepted', 1);
    p.watch.reached('host');
    p.watch.hello(2);
    p.watch.linkState('connecting');
    p.peer.channels = { avatar: 'connecting', control: 'connecting' };
    p.watch.poll();
    p.up();
    p.peer.channels = { avatar: 'open', control: 'open' };
    p.watch.poll();
    p.pass(2000);
    p.watch.heard('pose');
    p.watch.voicePackets(40);
    p.watch.caller('held', 2);
    expect(p.last()).toBe(STATUS_HELD);
    expect(p.watch.summary().newcomer_waiting).toBe(true);
    p.watch.caller('gone', 2);
    p.peer.channels = { avatar: 'closed', control: 'open' };
    p.watch.poll();
    p.watch.signallingClosed('tailcat stream closed', 'connected');
    expect(p.whats()).toEqual([
      'session started as host',
      'caller #1 let in: nobody else was there',
      'signalling: a page reached the lobby; joining begins',
      'hello from the friend’s page (protocol 2)',
      'direct link connecting',
      'direct link connected',
      'channel avatar open',
      'channel control open',
      'first pose packet received',
      'together after 2 s',
      'first voice packets received',
      'caller #2 held: the friend’s connection is alive',
      'caller #2 left, or gave way to a newer caller, while waiting',
      'channel avatar closed (closed)',
      'signalling stream closed (tailcat stream closed); direct link connected',
    ]);
    expect(p.watch.summary()).toMatchObject({ state: 'together', link: 'connected', last_pose_s: 0, last_voice_s: 0, newcomer_waiting: false });
    expect(p.watch.summary().recent[0]).toBe('0 s ago: signalling stream closed (tailcat stream closed); direct link connected');
    expect(p.watch.text().split('\n')[0]).toBe('Now: together; direct link connected, alive');
  });
});
