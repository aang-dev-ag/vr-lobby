import { describe, expect, it } from 'vitest';
import { isControlMessage } from '../protocol/packets.ts';
import {
  ConsoleFlow,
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
  it('shows only games both players have, sorted by name, identically on both sides', () => {
    const mine = [portal, beat, alyx];
    const theirs = [alyx, { appId: 1, name: 'Zed' }, beat];
    expect(layoutShelf(mine, theirs).map((g) => [g.name, g.shared])).toEqual([
      ['Beat Saber', true],
      ['Half-Life: Alyx', true],
    ]);
    expect(layoutShelf(theirs, mine).map((g) => g.name)).toEqual(['Beat Saber', 'Half-Life: Alyx']);
    expect(layoutShelf([...mine].reverse(), theirs)).toEqual(layoutShelf(mine, theirs));
    expect(layoutShelf(mine, theirs, 1)).toHaveLength(1);
  });

  it('shows nothing until the other player has loaded their games', () => {
    expect(layoutShelf([portal, beat], null)).toEqual([]);
    expect(layoutShelf([portal, beat], [])).toEqual([]);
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
    flow.insert(cart, true);
    expect(flow.step(1000, 'both')).toBeNull();
    expect(flow.secondsLeft(1000)).toBe(3);
    expect(flow.step(1000 + LAUNCH_COUNTDOWN_MS - 1, 'both')).toBeNull();
    expect(flow.step(1000 + LAUNCH_COUNTDOWN_MS, 'both')).toBe(620);
    expect(flow.launched).toBe(true);
    expect(flow.step(99_999, 'both')).toBeNull();
  });

  it('never launches a game only one player has, even if the other gets it later', () => {
    const flow = new ConsoleFlow();
    flow.insert(cart, true);
    expect(flow.step(0, 'only-local')).toBeNull();
    expect(flow.armed).toBe(false);
    expect(flow.step(10_000, 'both')).toBeNull();
    expect(flow.step(20_000, 'both')).toBeNull();
    expect(flow.launched).toBe(false);
  });

  it("waits for the friend's library, then launches", () => {
    const flow = new ConsoleFlow();
    flow.insert(cart, true);
    expect(flow.step(0, 'friend-unknown')).toBeNull();
    expect(flow.armed).toBe(true);
    expect(flow.step(5000, 'both')).toBeNull();
    expect(flow.step(5000 + LAUNCH_COUNTDOWN_MS, 'both')).toBe(620);
  });

  it('cancels when the cartridge is pulled out during the countdown', () => {
    const flow = new ConsoleFlow();
    flow.insert(cart, true);
    flow.step(0, 'both');
    flow.eject();
    expect(flow.step(LAUNCH_COUNTDOWN_MS + 1, 'both')).toBeNull();
    expect(flow.cart).toBeNull();
  });

  it('does not launch from a state re-sync, and a re-sync does not disturb a launch', () => {
    const flow = new ConsoleFlow();
    flow.insert(cart, false);
    expect(flow.step(0, 'both')).toBeNull();
    expect(flow.step(60_000, 'both')).toBeNull();

    flow.insert(cart, true);
    flow.step(100, 'both');
    flow.insert(cart, false);
    expect(flow.step(100 + LAUNCH_COUNTDOWN_MS, 'both')).toBe(620);
    flow.insert(cart, false);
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

  it('explains why a game only one player has is not launching', () => {
    const flow = new ConsoleFlow();
    flow.insert({ owner: 0, ...alyx }, true);
    flow.step(0, ownership(alyx.appId, [portal, alyx], [portal]));
    const tv = describeTv(base({ flow }));
    expect(tv.tone).toBe('warn');
    expect(tv.detail).toContain('Only you have this game');
    expect(tv.detail).toContain('Sam');
  });

  it('counts down and then reports the launch', () => {
    const flow = new ConsoleFlow();
    flow.insert({ owner: 1, ...portal }, true);
    flow.step(0, 'both');
    expect(describeTv(base({ flow, nowMs: 500 })).detail).toContain('in 3');
    flow.step(LAUNCH_COUNTDOWN_MS, 'both');
    expect(describeTv(base({ flow })).detail).toContain('Launched for both of you');
    expect(describeTv(base({ flow, launchProblem: 'nope' }))).toMatchObject({ tone: 'warn', detail: 'nope' });
  });

  it('guides the player when idle', () => {
    expect(describeTv(base({ local: null, remote: null })).detail).toContain('Game Shelf');
    expect(describeTv(base({})).detail).toContain('1 VR game in common');
    expect(describeTv(base({ remote: [beat] })).headline).toBe('No VR games in common');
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
    expect(isControlMessage({ ...ok, state: 'held', hand: 'left', launch: undefined })).toBe(true);
    expect(isControlMessage({ ...ok, state: 'thrown' })).toBe(false);
    expect(isControlMessage({ ...ok, hand: 'foot' })).toBe(false);
    expect(isControlMessage({ ...ok, app_id: 1.5 })).toBe(false);
  });
});
