import { describe, expect, it, vi } from 'vitest';
import { parseGame } from '../games/folder/gameFile.ts';
import { hashAsset } from './assets/chunkCodec.ts';
import { inspectAsset } from './assets/inspect.ts';
import { assetRefs } from './assets/worldAssets.ts';
import { Program } from '../ui/openui/program.ts';
import { windowLibrary } from '../ui/openui/windowLibrary.ts';
import { listPhysicsEngines } from './physics/registry.ts';
import { createInlineSandbox } from './rules/fakeSandbox.testhelper.ts';
import { createRulesHost } from './rules/rulesHost.ts';
import { RULES_MAX_SOURCE_BYTES, type RulesHost } from './rules/types.ts';
import { createWorldStore } from './worldStore.ts';
import { fromBase64 } from '../shared/bytes.ts';

// The games that come with the repository as files (games/<folder>/, docs/AGENT-WORLD-GUIDE.md, "The games
// folder"). Only this test reads them; the page gets them from the player's own games folder.
const gameFiles = import.meta.glob<string>('../../../games/*/game.json', { eager: true, import: 'default', query: '?raw' });
const scripts = import.meta.glob<string>('../../../games/*/*.js', { eager: true, import: 'default', query: '?raw' });
const folders = Object.keys(gameFiles).map((path) => path.split('/').at(-2)!).sort();
/** The models, pictures and sounds that games bring, as `data:` addresses. */
const assetFiles = import.meta.glob<string>('../../../games/*/**/*.{glb,png,jpg,wav,ogg,mp3}', { eager: true, import: 'default', query: '?inline' });
const open = (folder: string) =>
  parseGame(folder, gameFiles[`../../../games/${folder}/game.json`]!, async (path, as) => {
    const file = (as ? assetFiles : scripts)[`../../../games/${folder}/${path}`];
    if (file === undefined) throw new Error(`${folder} has no ${path}`);
    return as ? file.slice(file.indexOf(',') + 1) : file;
  });
const bytesOf = (data_b64: string): Uint8Array => fromBase64(data_b64);

const FRAME_MS = 1000 / 72;
type Hand = { pos: [number, number, number]; rot: [number, number, number, number] };

/** An empty room in which a game of the folder was started, as its switch on the menu does. */
async function started(folder: string, vars: Record<string, number> = {}) {
  const { game } = await open(folder);
  const store = createWorldStore({ localPeerId: 0, engines: listPhysicsEngines, send: () => undefined });
  const said: string[] = [];
  const windows: Array<[string, Record<string, unknown>]> = [];
  const hand: { right: Hand | null } = { right: null };
  /** The entities whose sound was started, in order. */
  const played: string[] = [];
  store.subscribe((change) => {
    if (change.kind === 'event' && change.event.name === 'play') played.push(change.event.id!);
  });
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
  return { game, store, host, said, windows, hand, played, frames, loaded };
}

describe('the games in games/', () => {
  it('are there', () => expect(folders).toContain('bucket-blitz'));

  it.each(folders)('%s is a game the folder reader takes, with nothing left out', async (folder) => {
    const { game, problems } = await open(folder);
    expect(problems).toEqual([]);
    expect(game.tag).toMatch(/^g-/);
    expect(new TextEncoder().encode(game.script).length).toBeLessThanOrEqual(RULES_MAX_SOURCE_BYTES);
  });

  it.each(folders)('%s brings every asset its things use, as a file the room takes', async (folder) => {
    const { game, store, host } = await started(folder);
    const brought = new Map<string, string>();
    for (const { data_b64 } of game.assets ?? []) brought.set(await hashAsset(bytesOf(data_b64)), inspectAsset(bytesOf(data_b64)).kind);
    const used = [...store.entities()].flatMap((entity) => [...assetRefs(entity)]);
    for (const [hash, kind] of used) expect(brought.get(hash), `${hash} (${kind})`).toBe(kind);
    expect(new Set(used.map(([hash]) => hash)).size).toBe(brought.size);
    host.dispose();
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
  const RING = 0.3;
  const SPEED = 0.22;
  const BUCKETS = 6;
  const FALL_S = Math.sqrt((2 * (1.48 - 1.1)) / 9.81);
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
    Array.from({ length: BUCKETS }, (_, i) => angleOf(store, i) + SPEED * 2 * Math.PI * FALL_S).some((a) => Math.abs(Math.atan2(Math.sin(a), Math.cos(a))) < 0.05);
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
    expect(base[2]).toBeCloseTo(0.75, 2);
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
    // The button is heard for the start and for each ball, the table for each catch.
    expect(game.played.filter((id) => id === 'bb-button')).toHaveLength(4);
    expect(game.played.filter((id) => id === 'bb-table')).toHaveLength(3);
    expect(host.list()[0]).toMatchObject({ state: 'running', vars: { best: 3 }, log: [] });
    host.dispose();
  });

  it('a ball let go between two buckets misses and goes back, and the round ends when the time is up', async () => {
    const game = await started('bucket-blitz', { balls: 3, seconds: 5 });
    const { store, host, said, windows, frames } = game;
    await slap(game);
    // Half a bucket's spacing after one is due, none is.
    for (let i = 0; i < 400 && !bucketComing(store); i++) await frames(1);
    await frames(Math.round((1 / (BUCKETS * SPEED) / 2) * 72));
    await slap(game);
    // It bounces on the table, rolls off its edge into the funnel, inside the glass, and is taken up the tube again.
    const base = store.get('bb-base')!.pos;
    let lowest = Infinity;
    let farthest = 0;
    for (let i = 0; i < 72 * 8; i++) {
      await frames(1);
      const at = store.get('bb-ball-0')!.pos;
      lowest = Math.min(lowest, at[1]);
      // While it is in the case and not yet in the tube behind it.
      if (at[2] - base[2] > -0.5) farthest = Math.max(farthest, Math.hypot(at[0] - base[0], at[2] - base[2]));
    }
    expect(lowest).toBeLessThan(0.75);
    expect(farthest).toBeLessThanOrEqual(0.5);
    expect(said.at(-1)).toBe('Time is up: 0 of 3 in the buckets.');
    expect(board(windows)).toContain('0 of 3. Slap the button to play again.');
    // Every ball is back in the chute.
    const chute = store.get('bb-chute')!.pos;
    for (let i = 0; i < 12; i++) expect(store.get(`bb-ball-${i}`)!.pos).toEqual(chute);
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
    const { store, host, windows, played, frames } = await started('bucket-blitz', { balls: 2 });
    store.emit({ name: 'bb-slap', peer_id: 1 });
    await frames(30);
    expect(board(windows)).toContain('Slap the red button as a bucket comes round.');
    expect(played).toEqual(['bb-button']);
    store.emit({ name: 'bb-slap', peer_id: 1 });
    await frames(6);
    const chute = store.get('bb-chute')!.pos;
    expect(store.get('bb-ball-0')!.pos[1]).toBeLessThan(chute[1]);
    host.dispose();
  });
});

describe('Block Pyramid', () => {
  it('builds its blocks, fires from the launcher where it points, counts what fell and builds again', async () => {
    const { store, host, frames, windows } = await started('block-pyramid', { rows: 4 });
    /** As the board last said it: what else it says is written again by itself. */
    const score = () => windows.map(([, { code }]) => String(code)).filter((code) => code.includes('Knocked down')).at(-1);
    const blocks = () => [...store.entities()].filter(({ id }) => /^bp-\d/.test(id));
    await vi.waitFor(async () => (await frames(4), expect(blocks()).toHaveLength(30)));
    // Ahead of the player, who looks along -z.
    expect(Math.max(...blocks().map(({ pos }) => pos[2]))).toBeLessThan(-3.5);
    const ball = () => [...store.entities()].filter(({ id }) => id.startsWith('bp-ball-'));
    store.emit({ name: 'use', id: 'bp-launcher', peer_id: 1, data: { x: 1, y: 1.2, z: 2, qx: 0, qy: Math.SQRT1_2, qz: 0, qw: Math.SQRT1_2 } });
    await frames(6);
    expect(host.list()[0]!.log).toEqual([]);
    expect(ball()).toHaveLength(1);
    // Turned a quarter to the left.
    expect(ball()[0]!.pos[0]).toBeLessThan(0.6);
    expect(ball()[0]!.pos[2]).toBeCloseTo(2, 5);

    const gone = blocks().slice(0, 7);
    for (const { id, pos } of gone) store.update(id, { pos: [pos[0] + 2, 0.1, pos[2]] });
    await frames(90);
    expect(host.list()[0]!.vars.best).toBe(7);
    expect(score()).toContain('Knocked down: 7 of 30');
    store.emit({ name: 'bp-again' });
    await vi.waitFor(async () => (await frames(20), expect(ball()).toHaveLength(0), expect(blocks()).toHaveLength(30)), 5000);
    await frames(90);
    expect(score()).toContain('Knocked down: 0 of 30');
    expect(host.list()[0]!.log).toEqual([]);
    host.dispose();
  });
});
