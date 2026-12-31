import { describe, expect, it } from 'vitest';
import type { PlayerMessage } from '../mcp/sessions.ts';
import type { Summoned } from '../personas.ts';
import { CALLING, SUMMON_WAIT_MS, callsAssistant, createSummoner } from './summon.ts';

const words = (text: string, more: Partial<PlayerMessage> = {}): PlayerMessage => ({ text, peer_id: 1, player: 'mine', at_ms: 0, source: 'typed', own: true, ...more });

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function world(answers: Summoned[], standing = false, sleep?: (ms: number) => Promise<void>) {
  const state = { empty: !standing, clock: 0 };
  const asked: number[] = [];
  const delivered: string[] = [];
  const lost: Array<[string, string]> = [];
  const said: string[] = [];
  const summoner = createSummoner({
    empty: () => state.empty,
    summon: async (waitedMs) => (asked.push(waitedMs), answers.shift() ?? { wait: true }),
    deliver: (r) => delivered.push(r.text),
    lost: (r, why) => lost.push([r.text, why]),
    say: (text) => said.push(text),
    now: () => state.clock,
    sleep: sleep ?? (async (ms) => void (state.clock += ms)),
  });
  return { state, asked, delivered, lost, said, summoner };
}

describe('what may call the Assistant', () => {
  it('is only what the owner said themself, on their own page, to nobody by name', () => {
    expect(callsAssistant(words('hello'))).toBe(true);
    expect(callsAssistant(words('hello', { source: 'voice' }))).toBe(true);
    // A window's or a script's text, a press, a wake, a timer: none carries the stamp.
    expect(callsAssistant({ ...words('hello'), own: undefined } as unknown as PlayerMessage)).toBe(false);
    // The friend, also where something stamped it by mistake.
    expect(callsAssistant(words('hello', { player: 'friend' }))).toBe(false);
    expect(callsAssistant({ ...words('hello'), player: undefined } as unknown as PlayerMessage)).toBe(false);
    // Said to one guest by name.
    expect(callsAssistant(words('hello', { to: 'a1' }))).toBe(false);
  });

  it('leaves everything else to go the usual way, and asks for nothing', async () => {
    const w = world([{ up: Promise.resolve(null) }]);
    expect(w.summoner.takes(words('hi', { player: 'friend' }))).toBe(false);
    expect(w.summoner.takes({ ...words('hi'), own: undefined } as unknown as PlayerMessage)).toBe(false);
    expect(w.summoner.takes(words('hi', { to: 'a1' }))).toBe(false);
    await settle();
    expect(w.asked).toEqual([]);
    expect(w.said).toEqual([]);
  });

  it('is not called while somebody stands in the room', async () => {
    const w = world([{ up: Promise.resolve(null) }], true);
    expect(w.summoner.takes(words('hi'))).toBe(false);
    await settle();
    expect(w.asked).toEqual([]);
  });
});

describe('the words that called it', () => {
  it('reach it once it stands, with what was said meanwhile, in order', async () => {
    let stands: (why: string | null) => void = () => {};
    const w = world([{ up: new Promise((resolve) => (stands = resolve)) }]);
    expect(w.summoner.takes(words('one'))).toBe(true);
    await settle();
    expect(w.said).toEqual([CALLING]);
    // It is being started, so the room is not empty any more: what its owner says next still waits its turn.
    w.state.empty = false;
    expect(w.summoner.takes(words('two'))).toBe(true);
    // What the friend says meanwhile goes the usual way.
    expect(w.summoner.takes(words('three', { player: 'friend' }))).toBe(false);
    expect(w.delivered).toEqual([]);
    stands(null);
    await settle();
    expect(w.delivered).toEqual(['one', 'two']);
    expect(w.asked).toHaveLength(1);
    expect(w.lost).toEqual([]);
  });

  it('are listed as not delivered, with the reason, when it cannot come', async () => {
    const w = world([{ why: 'Your bridge offers no agent.' }, { why: 'Still none.' }]);
    w.summoner.takes(words('one'));
    await settle();
    expect(w.lost).toEqual([['one', 'Your bridge offers no agent.']]);
    expect(w.delivered).toEqual([]);
    expect(w.said).toEqual([]);
    // The next words try again.
    w.summoner.takes(words('two'));
    await settle();
    expect(w.lost.map(([text]) => text)).toEqual(['one', 'two']);
  });

  it('are listed as not delivered when it does not start', async () => {
    const w = world([{ up: Promise.resolve('Not started: the agent did not answer.') }]);
    w.summoner.takes(words('one'));
    await settle();
    expect(w.lost).toEqual([['one', 'Not started: the agent did not answer.']]);
  });

  it('go to the one that comes back after a reload, and no Assistant is called', async () => {
    const w = world([], false, () => new Promise((resolve) => setTimeout(resolve, 2)));
    expect(w.summoner.takes(words('one'))).toBe(true);
    await settle();
    // The one that stood there is back.
    w.state.empty = false;
    await vi_wait(() => w.delivered.length === 1);
    expect(w.delivered).toEqual(['one']);
    expect(w.asked.length).toBeGreaterThan(0);
    expect(w.said).toEqual([]);
    expect(w.lost).toEqual([]);
  });

  it('are not kept for ever where nobody comes back', async () => {
    const w = world(Array.from({ length: 1000 }, () => ({ wait: true }) as Summoned));
    w.summoner.takes(words('one'));
    await vi_wait(() => w.lost.length === 1);
    expect(w.lost[0][1]).toContain('still coming back');
    expect(w.state.clock).toBeGreaterThan(SUMMON_WAIT_MS);
  });

  it('are dropped with the bridge', async () => {
    let stands: (why: string | null) => void = () => {};
    const w = world([{ up: new Promise((resolve) => (stands = resolve)) }]);
    w.summoner.takes(words('one'));
    await settle();
    w.summoner.dispose();
    stands(null);
    await settle();
    expect(w.delivered).toEqual([]);
    expect(w.summoner.takes(words('two'))).toBe(false);
  });
});

async function vi_wait(done: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(done()).toBe(true);
}

describe('the one way in', () => {
  const sources = import.meta.glob<string>(['../../**/*.ts', '!../../**/*.test.ts', '!../../**/*.testhelper.ts'], { query: '?raw', import: 'default', eager: true });
  /** The files that have `needle`, and how often. */
  const uses = (needle: string): Record<string, number> =>
    Object.fromEntries(
      Object.entries(sources)
        .map(([path, text]) => [new URL(path, 'file:///minimalBridge/assistant/').pathname.slice(1), text.split(needle).length - 1] as const)
        .filter(([, count]) => count > 0),
    );

  it('is the page’s own request box and talk control, and nothing else marks words as the owner’s own', () => {
    // The mark is made in one place, which only those two send through (main.ts).
    expect(uses('asOwnWords(')).toEqual({ 'world/requestPicture.ts': 1 });
    expect(uses('requestPicture.send(')).toEqual({ 'main.ts': 2 });
    expect(uses('ownWords()')).toEqual({ 'minimalBridge/adapter.ts': 1 });
    // It is not part of anything that is sent on: not to the friend's page, the bridge or an agent.
    expect(uses('.own ===')).toEqual({ 'minimalBridge/assistant/summon.ts': 1 });
  });

  it('is asked only where the page takes a request of its own player', () => {
    expect(uses('.takes(')).toEqual({ 'minimalBridge/hosts.ts': 1 });
    expect(uses('.summon(')).toEqual({ 'minimalBridge/hosts.ts': 1, 'minimalBridge/assistant/summon.ts': 1 });
    expect(uses('summoned: true')).toEqual({ 'minimalBridge/personas.ts': 1 });
  });
});
