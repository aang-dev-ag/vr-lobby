import { describe, expect, it } from 'vitest';
import { isControlMessage } from '../protocol/controlMessages.ts';
import {
  ConsoleFlow,
  carryOverChoices,
  LAUNCH_COUNTDOWN_MS,
  describeTv,
  layoutShelf,
  ownership,
  parseChoices,
  sanitizeGames,
  serializeChoices,
  splitByChoice,
  type GameEntry,
  type TvInput,
} from './library.ts';

const portal: GameEntry = { appId: 620, name: 'Portal 2' };
const alyx: GameEntry = { appId: 546560, name: 'Half-Life: Alyx' };
const beat: GameEntry = { appId: 620980, name: 'Beat Saber' };

describe('sanitizeGames', () => {
  it('accepts helper and wire shapes, dropping junk and duplicates', () => {
    expect(
      sanitizeGames([
        { id: 620, name: ' Portal 2 ' },
        { app_id: 546560, name: 'Half-Life: Alyx' },
        { id: 620, name: 'again' },
        { id: -1, name: 'bad' },
        { id: 1.5, name: 'bad' },
        { id: '440', name: 'string id' },
        null,
        { id: 7, name: '' },
      ]),
    ).toEqual([portal, alyx, { appId: 7, name: 'App 7' }]);
    expect(sanitizeGames('nope')).toEqual([]);
  });

  it('caps the library size and name length', () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, name: 'x'.repeat(400) }));
    const out = sanitizeGames(many);
    expect(out).toHaveLength(200);
    expect(out[0].name).toHaveLength(128);
  });
});

describe('layoutShelf', () => {
  it('shows every game, the ones both players have first, in the same order on both sides', () => {
    const mine = [portal, beat, alyx, { appId: 9, name: 'Aircar' }];
    const theirs = [alyx, { appId: 1, name: 'Zed' }, beat];
    expect(layoutShelf(mine, theirs).map((g) => [g.name, g.shared])).toEqual([
      ['Beat Saber', true],
      ['Half-Life: Alyx', true],
      ['Aircar', false],
      ['Portal 2', false],
    ]);
    expect(layoutShelf(theirs, mine).map((g) => g.name)).toEqual(['Beat Saber', 'Half-Life: Alyx', 'Zed']);
    expect(layoutShelf([...mine].reverse(), theirs)).toEqual(layoutShelf(mine, theirs));
  });

  it("does not wait for the other player's games, and leaves none out", () => {
    expect(layoutShelf([portal, beat], null).map((g) => [g.name, g.shared])).toEqual([
      ['Beat Saber', false],
      ['Portal 2', false],
    ]);
    const many = Array.from({ length: 120 }, (_, i) => ({ appId: i + 1, name: `Game ${i}` }));
    expect(layoutShelf(many, null)).toHaveLength(120);
  });
});

describe('shelf choices', () => {
  it('holds back every game the player has not answered for', () => {
    const choices = parseChoices('{"620":1,"546560":0}');
    expect(splitByChoice([portal, alyx, beat], choices)).toEqual({
      approved: [portal],
      declined: [alyx],
      undecided: [beat],
    });
    expect(splitByChoice([portal], parseChoices('')).approved).toEqual([]);
  });

  it('asks again about games approved when a friend only saw the shared ones', () => {
    const carried = carryOverChoices(parseChoices('{"620":1,"546560":0}'));
    const split = splitByChoice([portal, alyx], carried);
    expect(split).toEqual({ approved: [], undecided: [portal], declined: [alyx] });
  });

  it('round-trips and ignores junk', () => {
    const choices = parseChoices('{"620":1,"546560":0,"x":1,"-4":1,"7":"yes"}');
    expect([...choices]).toEqual([
      [620, true],
      [546560, false],
    ]);
    expect([...parseChoices(serializeChoices(choices))]).toEqual([...choices]);
    expect(parseChoices('[1,2]').size).toBe(0);
    expect(parseChoices('not json').size).toBe(0);
  });
});

describe('ownership', () => {
  it('tells who has a game, and when that is not known yet', () => {
    expect(ownership(620, [portal], [portal])).toBe('both');
    expect(ownership(620, [portal], [alyx])).toBe('only-local');
    expect(ownership(620, [alyx], [portal])).toBe('only-remote');
    expect(ownership(620, [portal], null)).toBe('friend-unknown');
    expect(ownership(620, null, [portal])).toBe('self-unknown');
    expect(ownership(620, [alyx], null)).toBe('none');
  });
});

describe('ConsoleFlow', () => {
  const cart = { owner: 0, ...portal };

  it('launches once, after the countdown, only when both have the game', () => {
    const flow = new ConsoleFlow();
    flow.insert(cart, true, true);
    expect(flow.step(1000, 'both')).toBeNull();
    expect(flow.secondsLeft(1000)).toBe(3);
    expect(flow.step(1000 + LAUNCH_COUNTDOWN_MS - 1, 'both')).toBeNull();
    expect(flow.step(1000 + LAUNCH_COUNTDOWN_MS, 'both')).toBe(620);
    expect(flow.launched).toBe(true);
    expect(flow.step(99_999, 'both')).toBeNull();
  });

  it('starts a game only we have on this PC, when we pushed it in', () => {
    for (const own of ['only-local', 'friend-unknown'] as const) {
      const flow = new ConsoleFlow();
      flow.insert(cart, true, true);
      expect(flow.step(0, own)).toBeNull();
      expect(flow.step(LAUNCH_COUNTDOWN_MS, own)).toBe(620);
      expect(flow.launchedAlone).toBe(true);
    }
  });

  it('never lets a friend start something here that they do not have', () => {
    const flow = new ConsoleFlow();
    flow.insert(cart, true, false);
    expect(flow.step(0, 'only-local')).toBeNull();
    expect(flow.armed).toBe(false);
    expect(flow.step(10_000, 'both')).toBeNull();
    expect(flow.launched).toBe(false);

    // The same while their list is not known: refused when the countdown ends.
    flow.eject();
    flow.insert(cart, true, false);
    expect(flow.step(0, 'friend-unknown')).toBeNull();
    expect(flow.step(LAUNCH_COUNTDOWN_MS, 'friend-unknown')).toBeNull();
    expect(flow.step(99_999, 'both')).toBeNull();
    expect(flow.launched).toBe(false);
  });

  it('starts nothing here for a game only the friend has', () => {
    for (const byLocal of [true, false]) {
      const flow = new ConsoleFlow();
      flow.insert(cart, true, byLocal);
      expect(flow.step(0, 'only-remote')).toBeNull();
      expect(flow.step(99_999, 'only-remote')).toBeNull();
    }
  });

  it("launches for both when the friend's library arrives during the countdown", () => {
    const flow = new ConsoleFlow();
    flow.insert(cart, true, false);
    expect(flow.step(0, 'friend-unknown')).toBeNull();
    expect(flow.armed).toBe(true);
    expect(flow.step(LAUNCH_COUNTDOWN_MS, 'both')).toBe(620);
    expect(flow.launchedAlone).toBe(false);
  });

  it("is not restarted or taken over by the friend's report of the same cartridge", () => {
    const flow = new ConsoleFlow();
    flow.insert(cart, true, true);
    flow.step(0, 'only-local');
    flow.insert(cart, true, false);
    expect(flow.step(LAUNCH_COUNTDOWN_MS, 'only-local')).toBe(620);
    flow.insert(cart, true, false);
    expect(flow.step(99_999, 'both')).toBeNull();
  });

  it('cancels when the cartridge is pulled out during the countdown', () => {
    const flow = new ConsoleFlow();
    flow.insert(cart, true, true);
    flow.step(0, 'both');
    flow.eject();
    expect(flow.step(LAUNCH_COUNTDOWN_MS + 1, 'both')).toBeNull();
    expect(flow.cart).toBeNull();
  });

  it('does not launch from a state re-sync, and a re-sync does not disturb a launch', () => {
    const flow = new ConsoleFlow();
    flow.insert(cart, false, false);
    expect(flow.step(0, 'both')).toBeNull();
    expect(flow.step(60_000, 'both')).toBeNull();

    flow.insert(cart, true, true);
    flow.step(100, 'both');
    flow.insert(cart, false, false);
    expect(flow.step(100 + LAUNCH_COUNTDOWN_MS, 'both')).toBe(620);
    flow.insert(cart, false, false);
    expect(flow.launched).toBe(true);
  });
});

describe('describeTv', () => {
  const base = (over: Partial<TvInput>): TvInput => ({
    nowMs: 0,
    flow: new ConsoleFlow(),
    local: [portal, alyx],
    remote: [portal],
    friendName: 'Sam',
    friendConnected: true,
    canLaunchHere: true,
    launchProblem: null,
    focus: null,
    ...over,
  });

  it('says where a game only one player has will start', () => {
    const own = ownership(alyx.appId, [portal, alyx], [portal]);
    const mine = new ConsoleFlow();
    mine.insert({ owner: 0, ...alyx }, true, true);
    mine.step(0, own);
    expect(describeTv(base({ flow: mine })).detail).toContain('on your PC only in 3');
    mine.step(LAUNCH_COUNTDOWN_MS, own);
    expect(describeTv(base({ flow: mine })).detail).toContain('Started on your PC');

    const byFriend = new ConsoleFlow();
    byFriend.insert({ owner: 0, ...alyx }, true, false);
    byFriend.step(0, own);
    expect(describeTv(base({ flow: byFriend }))).toMatchObject({ tone: 'warn' });
    expect(describeTv(base({ flow: byFriend })).detail).toContain('put it in the console yourself');

    const theirs = new ConsoleFlow();
    theirs.insert({ owner: 1, ...beat }, true, true);
    theirs.step(0, 'only-remote');
    expect(describeTv(base({ flow: theirs, remote: [beat] })).detail).toContain('Sam has to put it in the console');
  });

  it('counts down and then reports the launch', () => {
    const flow = new ConsoleFlow();
    flow.insert({ owner: 1, ...portal }, true, true);
    flow.step(0, 'both');
    expect(describeTv(base({ flow, nowMs: 500 })).detail).toContain('in 3');
    flow.step(LAUNCH_COUNTDOWN_MS, 'both');
    expect(describeTv(base({ flow })).detail).toContain('Launched for both of you');
    expect(describeTv(base({ flow, launchProblem: 'nope' }))).toMatchObject({ tone: 'warn', detail: 'nope' });
  });

  it('guides the player when idle', () => {
    expect(describeTv(base({ local: null, remote: null })).detail).toContain('Game Shelf');
    expect(describeTv(base({})).detail).toContain('You both have 1');
    expect(describeTv(base({ remote: [beat] })).detail).toContain('no games in common');
    expect(describeTv(base({ focus: { owner: 0, held: true, ...portal } })).detail).toContain('Drop it on the console');
  });
});

describe('game shelf control messages', () => {
  it('validates game_library', () => {
    expect(isControlMessage({ type: 'game_library', peer_id: 0, games: [{ app_id: 620, name: 'Portal 2' }] })).toBe(true);
    expect(isControlMessage({ type: 'game_library', peer_id: 0, games: [] })).toBe(true);
    expect(isControlMessage({ type: 'game_library', peer_id: 0, games: [{ app_id: 0, name: 'x' }] })).toBe(false);
    expect(isControlMessage({ type: 'game_library', peer_id: 0, games: [{ app_id: 5 }] })).toBe(false);
    expect(
      isControlMessage({
        type: 'game_library',
        peer_id: 0,
        games: Array.from({ length: 201 }, (_, i) => ({ app_id: i + 1, name: 'x' })),
      }),
    ).toBe(false);
  });

  it('validates game_art', () => {
    expect(isControlMessage({ type: 'game_art', app_id: 620, jpeg_b64: 'AAECAw==' })).toBe(true);
    expect(isControlMessage({ type: 'game_art', app_id: 620, jpeg_b64: '"><script>' })).toBe(false);
    expect(isControlMessage({ type: 'game_art', app_id: 620, jpeg_b64: 'A'.repeat(40_001) })).toBe(false);
  });

  it('validates cartridge', () => {
    const ok = { type: 'cartridge', peer_id: 1, owner_peer_id: 0, app_id: 620, state: 'console', launch: true };
    expect(isControlMessage(ok)).toBe(true);
    const { launch: _, ...held } = { ...ok, state: 'held', hand: 'left' };
    expect(isControlMessage(held)).toBe(true);
    expect(isControlMessage({ ...ok, state: 'thrown' })).toBe(false);
    expect(isControlMessage({ ...ok, hand: 'foot' })).toBe(false);
    expect(isControlMessage({ ...ok, app_id: 1.5 })).toBe(false);
  });
});
