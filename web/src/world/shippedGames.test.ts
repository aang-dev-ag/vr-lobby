import { describe, expect, it } from 'vitest';
import { parseGame } from '../minimalBridge/games/gameFile.ts';
import { Program } from '../ui/openui/program.ts';
import { windowLibrary } from '../ui/openui/windowLibrary.ts';
import { listPhysicsEngines } from './physics/registry.ts';
import { createInlineSandbox } from './rules/fakeSandbox.testhelper.ts';
import { createRulesHost } from './rules/rulesHost.ts';
import { RULES_MAX_SOURCE_BYTES, type RulesHost } from './rules/types.ts';
import { createWorldStore } from './worldStore.ts';

// The games that come with the repository as files (games/<folder>/, docs/AGENT-WORLD-GUIDE.md, "The games
// folder"). Only this test reads them; the page gets them from the player's own games folder.
const gameFiles = import.meta.glob<string>('../../../games/*/game.json', { eager: true, import: 'default', query: '?raw' });
const scripts = import.meta.glob<string>('../../../games/*/*.js', { eager: true, import: 'default', query: '?raw' });
const folders = Object.keys(gameFiles).map((path) => path.split('/').at(-2)!).sort();
const open = (folder: string) =>
  parseGame(folder, gameFiles[`../../../games/${folder}/game.json`]!, async (path) => {
    const text = scripts[`../../../games/${folder}/${path}`];
    if (text === undefined) throw new Error(`${folder} has no ${path}`);
    return text;
  });

const FRAME_MS = 1000 / 72;
type Hand = { pos: [number, number, number]; rot: [number, number, number, number] };

/** An empty room in which a game of the folder was started, as its switch on the menu does. */
async function started(folder: string, vars: Record<string, number> = {}) {
  const { game } = await open(folder);
  const store = createWorldStore({ localPeerId: 0, engines: listPhysicsEngines, send: () => undefined });
  const said: string[] = [];
  const windows: Array<[string, Record<string, unknown>]> = [];
  const hand: { right: Hand | null } = { right: null };
  let now = 0;
  const host: RulesHost = createRulesHost({
    store,
    drive: (id, pos, rot) => (store.setPose(id, pos, rot), true),
    players: () => ({ local: { peer_id: 0, name: 'Host', head: { pos: [0, 1.5, 1.95], rot: [0, 0, 0, 1] }, hands: { left: null, right: hand.right } }, remote: null }),
    window: async (op, args) => void windows.push([op, args]),
    say: (text) => said.push(text),
    createSandbox: createInlineSandbox,
    peerReady: () => false,
    now: () => now,
  });
  const frames = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i++) {
      host.update((now += FRAME_MS));
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  const loaded = await host.load({ name: game.name, script: game.script, vars: { ...game.vars, ...vars } });
  await frames(12);
  return { game, store, host, said, windows, hand, frames, loaded };
}

describe('the games in games/', () => {
  it('are there', () => expect(folders).toContain('bucket-blitz'));

  it.each(folders)('%s is a game the folder reader takes, with nothing left out', async (folder) => {
    const { game, problems } = await open(folder);
    expect(problems).toEqual([]);
    expect(game.tag).toMatch(/^g-/);
    expect(new TextEncoder().encode(game.script).length).toBeLessThanOrEqual(RULES_MAX_SOURCE_BYTES);
  });

  it.each(folders)('%s builds itself in an empty room, all of it under its tag, and runs without an error', async (folder) => {
    const { game, store, host, windows, frames } = await started(folder);
    await frames(72);
    expect(host.list()[0]).toMatchObject({ name: game.name, state: 'running', log: [] });
    expect(store.size).toBeGreaterThan(0);
    for (const { id, tags } of store.entities()) expect(tags, id).toContain(game.tag);
    // Its windows are written in the language of the page, with nothing left out.
    for (const [op, args] of windows) {
      if (op !== 'show') continue;
      const program = new Program({ library: windowLibrary, root: 'Window' });
      expect(program.load(args.code as string).problems, String(args.id)).toEqual([]);
    }
    host.dispose();
  });
});

describe('Bucket Blitz', () => {
  const RING = 0.26;
  const SPEED = 0.3;
  const FALL_S = Math.sqrt((2 * (1.47 - 1.09 - 0.02)) / 9.81);
  const turn = (rot: readonly number[]) => 2 * Math.atan2(rot[1]!, rot[3]!);

  /** How far round the table a bucket is from the chute, seen in the machine's own frame. */
  function angleOf(store: Awaited<ReturnType<typeof started>>['store'], i: number): number {
    const base = store.get('bb-base')!;
    const bucket = store.get(`bb-bucket-${i}`)!;
    const yaw = turn(base.rot);
    const [dx, dz] = [bucket.pos[0] - base.pos[0], bucket.pos[2] - base.pos[2]];
    return Math.atan2(dx * Math.cos(yaw) - dz * Math.sin(yaw), dx * Math.sin(yaw) + dz * Math.cos(yaw));
  }
  /** Whether a ball let go now would meet a bucket. */
  const bucketComing = (store: Awaited<ReturnType<typeof started>>['store']) =>
    Array.from({ length: 8 }, (_, i) => angleOf(store, i) + SPEED * 2 * Math.PI * FALL_S).some((a) => Math.abs(Math.atan2(Math.sin(a), Math.cos(a))) < 0.05);
  const onButton = (store: Awaited<ReturnType<typeof started>>['store']): Hand => ({ pos: [...store.get('bb-button')!.pos] as Hand['pos'], rot: [0, 0, 0, 1] });
  const board = (windows: Array<[string, Record<string, unknown>]>) => windows.map(([, args]) => String(args.code)).join('\n');

  async function slap(game: Awaited<ReturnType<typeof started>>) {
    game.hand.right = onButton(game.store);
    await game.frames(4);
    game.hand.right = null;
    await game.frames(4);
  }

  it('stands in front of the player who started it, within reach, and turns its buckets', async () => {
    const { store, frames, host } = await started('bucket-blitz');
    const base = store.get('bb-base')!.pos;
    expect(base[0]).toBeCloseTo(0, 2);
    expect(base[2]).toBeCloseTo(0.9, 2);
    const button = store.get('bb-button')!.pos;
    expect(Math.hypot(button[0], button[2] - 1.95)).toBeLessThan(0.6);
    const before = angleOf(store, 0);
    await frames(36);
    const moved = angleOf(store, 0) - before;
    expect(Math.atan2(Math.sin(moved), Math.cos(moved))).toBeCloseTo(SPEED * Math.PI, 0);
    const bucket = store.get('bb-bucket-0')!.pos;
    expect(Math.hypot(bucket[0] - base[0], bucket[2] - base[2])).toBeCloseTo(RING, 2);
    host.dispose();
  });

  it('a slap starts the round, and a ball let go as a bucket comes round is caught: all of them is the jackpot', async () => {
    const game = await started('bucket-blitz', { balls: 3 });
    const { store, host, said, windows, frames } = game;
    await slap(game);
    expect(board(windows)).toContain('"0 / 3"');
    for (let sunk = 0; sunk < 3; sunk++) {
      for (let i = 0; i < 400 && !bucketComing(store); i++) await frames(1);
      await slap(game);
      await frames(40);
    }
    await frames(30);
    expect(said.at(-1)).toMatch(/^Jackpot! All 3 balls/);
    expect(board(windows)).toContain('"3 / 3"');
    expect(host.list()[0]).toMatchObject({ state: 'running', vars: { best: 3 }, log: [] });
    host.dispose();
  });

  it('a ball let go between two buckets misses and goes back, and the round ends when the time is up', async () => {
    const game = await started('bucket-blitz', { balls: 3, seconds: 5 });
    const { store, host, said, windows, frames } = game;
    await slap(game);
    // Half a bucket's spacing after one is due, none is.
    for (let i = 0; i < 400 && !bucketComing(store); i++) await frames(1);
    await frames(Math.round((1 / (8 * SPEED) / 2) * 72));
    await slap(game);
    await frames(72 * 6);
    expect(said.at(-1)).toBe('Time is up: 0 of 3 in the buckets.');
    expect(board(windows)).toContain('0 of 3. Slap the button to play again.');
    // Every ball is back in the chute.
    const chute = store.get('bb-chute')!.pos;
    for (let i = 0; i < 6; i++) expect(store.get(`bb-ball-${i}`)!.pos).toEqual(chute);
    host.dispose();
    // A whole round is played out, which takes a slower computer 7 seconds.
  }, 20_000);

  it('plays where the players have moved and turned it to', async () => {
    const game = await started('bucket-blitz', { balls: 1 });
    const { store, host, said, frames } = game;
    const yaw = Math.PI / 2;
    for (const { id, pos } of [...store.entities()]) {
      store.update(id, { pos: [pos[0] * Math.cos(yaw) + pos[2] * Math.sin(yaw) + 1, pos[1], pos[2] * Math.cos(yaw) - pos[0] * Math.sin(yaw)], rot: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)] });
    }
    await frames(6);
    const base = store.get('bb-base')!.pos;
    const bucket = store.get('bb-bucket-0')!.pos;
    expect(Math.hypot(bucket[0] - base[0], bucket[2] - base[2])).toBeCloseTo(RING, 2);
    await slap(game);
    for (let i = 0; i < 400 && !bucketComing(store); i++) await frames(1);
    await slap(game);
    await frames(60);
    expect(said.at(-1)).toMatch(/^Jackpot!/);
    host.dispose();
  });

  it('the buttons of its board do what the red button does', async () => {
    const { store, host, windows, frames } = await started('bucket-blitz', { balls: 2 });
    store.emit({ name: 'bb-slap', peer_id: 1 });
    await frames(30);
    expect(board(windows)).toContain('Slap the red button as a bucket comes round.');
    store.emit({ name: 'bb-slap', peer_id: 1 });
    await frames(6);
    const chute = store.get('bb-chute')!.pos;
    expect(store.get('bb-ball-0')!.pos[1]).toBeLessThan(chute[1]);
    host.dispose();
  });
});
