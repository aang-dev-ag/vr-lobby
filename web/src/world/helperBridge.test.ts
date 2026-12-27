import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBridgeAnswer } from '../screen/desktopAgent';
import type { AgentLinkState, AgentPairing } from './agentLink';
import { HelperBridge, bridgeNeedsHelper, helperBridgeText } from './helperBridge';

const TOKEN = 'a'.repeat(43);
const URL = 'ws://127.0.0.1:47810/page';
const GOOD: AgentBridgeAnswer = { on: true, ok: true, running: true, started: true, url: URL, token: TOKEN, message: '' };

function setup(over: { optedIn?: boolean; link?: AgentLinkState; fromHelper?: boolean; ready?: boolean; linked?: boolean } = {}) {
  const s = {
    on: true,
    optedIn: over.optedIn ?? true,
    link: over.link ?? ('off' as AgentLinkState),
    saved: over.fromHelper ?? false,
    asked: [] as boolean[],
    pairs: [] as AgentPairing[],
    refused: [] as string[],
  };
  const helper = {
    state: 'ready',
    bridgeReady: over.ready ?? true,
    bridgeLinked: over.linked ?? true,
    requestBridge(on: boolean): boolean {
      if (this.bridgeReady) s.asked.push(on);
      return this.bridgeReady;
    },
  };
  const bridge: HelperBridge = new HelperBridge({
    isOn: () => s.on,
    optedIn: () => s.optedIn,
    linkState: () => s.link,
    helper,
    fromHelper: s.saved,
    saveFromHelper: (v) => (s.saved = v),
    onPair: (pairing) => {
      s.pairs.push(pairing);
      link('connecting');
    },
    onRefused: (stage) => s.refused.push(stage),
    onChange: () => {},
  });
  const link = (state: AgentLinkState): void => {
    s.link = state;
    bridge.linkChanged(state);
  };
  return { s, helper, bridge, link };
}

describe('bridgeNeedsHelper', () => {
  const base = { on: true, optedIn: true, refused: false, fromHelper: false, link: 'off' as AgentLinkState };

  it('never needs it when the agent is off or the player does not use the helper', () => {
    for (const fromHelper of [true, false]) {
      expect(bridgeNeedsHelper({ ...base, fromHelper, on: false })).toBe(false);
      expect(bridgeNeedsHelper({ ...base, fromHelper, optedIn: false })).toBe(false);
      expect(bridgeNeedsHelper({ ...base, fromHelper, refused: true })).toBe(false);
    }
  });

  it('leaves a pairing entered by hand alone while it works or may still', () => {
    const need = (link: AgentLinkState, fromHelper = false) => bridgeNeedsHelper({ ...base, link, fromHelper });
    expect([need('connected'), need('connecting')]).toEqual([false, false]);
    expect([need('off'), need('unreachable'), need('unauthorized')]).toEqual([true, true, true]);
    // A bridge that the helper started ends with the helper.
    expect([need('connected', true), need('connecting', true)]).toEqual([true, true]);
  });
});

describe('HelperBridge', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('asks for the bridge, pairs with it and keeps the helper', () => {
    const { s, bridge, link } = setup();
    bridge.starting(20_000);
    expect(bridge.stage).toBe('helper');
    bridge.helperConnected();
    expect(bridge.stage).toBe('asked');
    bridge.answered(GOOD);
    expect(s.pairs).toEqual([{ url: URL, token: TOKEN }]);
    expect(bridge.stage).toBe('paired');
    link('connected');
    expect([bridge.stage, bridge.needed, s.saved, s.asked]).toEqual(['idle', true, true, [true]]);
  });

  it('lets the helper go when the bridge that answers was started by hand', () => {
    const { s, bridge, link } = setup({ link: 'unauthorized' });
    bridge.helperConnected();
    bridge.answered({ ...GOOD, started: false });
    link('connected');
    expect([s.pairs.length, bridge.needed, s.saved]).toEqual([1, false, false]);
  });

  it('after a reload it asks again but leaves the working connection alone', () => {
    const { s, bridge } = setup({ link: 'connected', fromHelper: true });
    bridge.helperConnected();
    bridge.answered(GOOD);
    expect([s.asked, s.pairs, bridge.stage, bridge.needed]).toEqual([[true], [], 'idle', true]);
  });

  it('asks again after the helper has restarted, and after the bridge has gone away', () => {
    const { s, helper, bridge, link } = setup({ link: 'connected', fromHelper: true });
    // An update of the helper takes the bridge with it.
    helper.state = 'error';
    bridge.helperLost();
    link('connecting');
    link('unreachable');
    expect([bridge.stage, s.asked]).toEqual(['waiting', []]);
    helper.state = 'ready';
    bridge.helperConnected();
    bridge.answered(GOOD);
    link('connected');
    expect([s.asked, s.pairs.length]).toEqual([[true], 1]);
    // The bridge crashes while the helper stays.
    link('connecting');
    expect(s.asked).toEqual([true]);
    link('unreachable');
    expect(s.asked).toEqual([true, true]);
  });

  it('does not go round in circles with a bridge it cannot get into', () => {
    for (const [state, why] of [['unreachable', '--origin'], ['unauthorized', 'another pairing token']] as const) {
      const { s, bridge, link } = setup();
      bridge.helperConnected();
      bridge.answered(GOOD);
      link(state);
      expect([bridge.stage, bridge.needed, s.saved, s.refused]).toEqual(['failed', false, false, ['failed']]);
      expect(bridge.message).toContain(why);
      link(state);
      expect(s.asked).toEqual([true, false]);
    }
  });

  it('gives up when there is nothing linked, the helper is too old, fails or stays silent', () => {
    const no = { ...GOOD, ok: false, url: '', token: '', message: 'Node is gone' };
    const unlinked = setup({ linked: false });
    unlinked.bridge.helperConnected();
    unlinked.bridge.answered(no);
    expect([unlinked.bridge.stage, unlinked.bridge.needed]).toEqual(['unlinked', false]);

    const old = setup({ ready: false });
    old.bridge.helperConnected();
    expect([old.s.refused, old.bridge.needed]).toEqual([['old'], false]);
    // Updated meanwhile.
    old.helper.bridgeReady = true;
    old.bridge.helperConnected();
    expect(old.bridge.stage).toBe('asked');

    const failed = setup();
    failed.bridge.helperConnected();
    failed.bridge.answered(no);
    expect(helperBridgeText(failed.bridge.stage, failed.bridge.message)).toContain('Node is gone');

    const silent = setup();
    silent.bridge.helperConnected();
    vi.advanceTimersByTime(21_000);
    expect(silent.s.refused).toEqual(['failed']);
  });

  it('accepts a bridge on this computer only', () => {
    for (const bad of [{ url: 'ws://192.168.0.2:47810/page' }, { url: 'wss://evil.example/page' }, { url: '' }, { token: '' }]) {
      const { s, bridge } = setup();
      bridge.helperConnected();
      bridge.answered({ ...GOOD, ...bad });
      expect([s.pairs, bridge.stage]).toEqual([[], 'failed']);
    }
  });

  it('a pairing entered by hand wins over an answer that comes later', () => {
    const { s, bridge, link } = setup({ fromHelper: true });
    bridge.helperConnected();
    bridge.pairedByHand();
    link('connecting');
    bridge.answered(GOOD);
    link('connected');
    expect([s.pairs, s.saved, bridge.needed]).toEqual([[], false, false]);
  });

  it('ignores answers after the agent was turned off', () => {
    const { s, bridge } = setup();
    bridge.helperConnected();
    s.on = false;
    bridge.reset();
    bridge.answered(GOOD);
    bridge.helperConnected();
    expect([s.pairs, s.asked, bridge.stage]).toEqual([[], [true], 'idle']);
    // Turned on again: the answer to "off" is not one to "on".
    s.on = true;
    bridge.helperConnected();
    bridge.answered({ ...GOOD, on: false, url: '', token: '' });
    expect(bridge.stage).toBe('asked');
  });

  it('says that it waits when the helper does not come', () => {
    const { bridge } = setup();
    bridge.starting(20_000);
    vi.advanceTimersByTime(20_000);
    expect([bridge.stage, bridge.needed]).toEqual(['waiting', true]);
  });
});
