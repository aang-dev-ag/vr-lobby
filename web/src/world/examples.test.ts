import { Quaternion, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import guide from '../../../docs/AGENT-WORLD-GUIDE.md?raw';
import { hashAsset } from './assets/chunkCodec.ts';
import { inspectAsset } from './assets/inspect.ts';
import { assetRefs } from './assets/worldAssets.ts';
import bridgeTools from '../../../bridge/crates/vr-lobby-bridge/assets/tools.json';
import { validateEntitySpec, validatePatch, validatePhysicsConfig } from './messages.ts';
import { listPhysicsEngines } from './physics/registry.ts';
import { createInlineSandbox } from './rules/fakeSandbox.testhelper.ts';
import { createRulesHost } from './rules/rulesHost.ts';
import { checkSetName, parseRules, parseVars } from './rules/tableRules.ts';
import { RULES_MAX_SOURCE_BYTES, type RulesHost } from './rules/types.ts';
import type { EntityPatch, EntitySpec, PhysicsConfig, WorldStore } from './types.ts';
import { createWorldStore } from './worldStore.ts';

// Only this test reads from bridge/, protocol/, and docs/; the page itself must not import from there.
interface Step {
  op: string;
  args: Record<string, unknown>;
  wait_s?: number;
}
const examples = import.meta.glob<{ title: string; steps: Step[] }>('../../../protocol/examples/*.json', {
  eager: true,
  import: 'default',
});

/** The behaviors that come with the bridge: scripts under a header of comment lines (bridge/crates/vr-lobby-bridge/src/behaviors.rs). */
const behaviors = import.meta.glob<string>('../../../bridge/crates/vr-lobby-bridge/assets/behaviors/*.js', { eager: true, import: 'default', query: '?raw' });
const behavior = (name: string): { script: string; vars: Record<string, string | number | boolean> } => {
  const text = behaviors[`../../../bridge/crates/vr-lobby-bridge/assets/behaviors/${name}.js`];
  const [about, vars, ...script] = text.split('\n');
  expect(about).toMatch(/^\/\/ about: \S/);
  return { script: script.join('\n'), vars: JSON.parse(vars.replace(/^\/\/ vars: /, '')) };
};

/** The files `asset_put` steps name, as `data:` addresses. */
const files = import.meta.glob<string>('../../../protocol/examples/assets/*.{glb,png,wav}', {
  eager: true,
  import: 'default',
  query: '?inline',
});
const fileBytes = (file: string): Uint8Array => {
  const url = files[`../../../protocol/examples/${file}`];
  expect(url, file).toMatch(/^data:.*;base64,/);
  return Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), (c) => c.charCodeAt(0));
};

const makeStore = (): WorldStore =>
  createWorldStore({ localPeerId: 0, engines: listPhysicsEngines, send: () => undefined });

/** What the page does with an op (`agentLink.ts`), plus the validator on its own. */
function carryOut(store: WorldStore, { op, args }: Step): void {
  switch (op) {
    case 'spawn':
      validateEntitySpec(args.spec);
      store.spawn(args.spec as EntitySpec);
      break;
    case 'update':
      validatePatch(args.patch);
      store.update(args.id as string, args.patch as EntityPatch);
      break;
    case 'set_physics':
      validatePhysicsConfig(args.physics);
      store.setPhysics(args.physics as PhysicsConfig);
      break;
    case 'remove':
      expect(store.remove(args.id as string), `remove ${String(args.id)}`).toBe(true);
      break;
    case 'clear':
      store.clear();
      break;
    case 'get':
    case 'say':
      break;
    case 'asset_put':
      inspectAsset(fileBytes(args.file as string));
      break;
    case 'play_sound':
      expect(store.get(args.id as string)?.sound).toBeDefined();
      break;
    case 'rules_load': {
      checkSetName(args.name);
      const vars = parseVars(args.vars);
      if (args.script === undefined) parseRules(args.rules, vars);
      else expect(new TextEncoder().encode(args.script as string).length).toBeLessThanOrEqual(RULES_MAX_SOURCE_BYTES);
      break;
    }
    default:
      throw new Error(`unknown op ${op}`);
  }
}

const names = Object.keys(examples).sort();

describe('protocol/examples', () => {
  it('are there', () => expect(names.length).toBeGreaterThan(0));

  it.each(names)('%s works in an empty room', (name) => {
    const store = makeStore();
    for (const step of examples[name].steps) carryOut(store, step);
    expect(store.size).toBeGreaterThan(0);
  });

  it('refer only to assets they have uploaded, by the right hash and kind', async () => {
    for (const name of names) {
      const kinds = new Map<string, string>();
      for (const { op, args } of examples[name].steps) {
        if (op === 'asset_put') {
          const bytes = fileBytes(args.file as string);
          kinds.set(await hashAsset(bytes), inspectAsset(bytes).kind);
        } else if (op === 'spawn') {
          for (const [hash, kind] of assetRefs(args.spec as EntitySpec)) expect(kinds.get(hash), `${name} ${hash}`).toBe(kind);
        }
      }
    }
  });

  it('work one after another in the same room', () => {
    const store = makeStore();
    for (const name of names) for (const step of examples[name].steps) carryOut(store, step);
  });
});

describe('docs/AGENT-WORLD-GUIDE.md', () => {
  const blocks = [...guide.matchAll(/^```json\n(.*?)^```/gms)].map((m) => JSON.parse(m[1]) as unknown);

  it('quotes every example as it is', () => {
    for (const name of names) expect(blocks, name).toContainEqual(examples[name]);
  });

  it('has single steps that work once the examples have run', () => {
    const store = makeStore();
    for (const name of names) for (const step of examples[name].steps) carryOut(store, step);
    const steps = blocks.filter((b): b is Step => typeof b === 'object' && b !== null && 'op' in b);
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) carryOut(store, step);
  });

  it('has curl calls that work, in order', () => {
    const store = makeStore();
    const calls = [...guide.matchAll(/^api (\w+) '(.*?)'$/gms)];
    expect(calls.length).toBeGreaterThan(0);
    for (const [, op, body] of calls) carryOut(store, { op, args: JSON.parse(body) as Step['args'] });
  });
});

/** Moves and turns a whole set about the middle of the room, as its gizmo does. */
function moveSet(store: ReturnType<typeof makeStore>, tag: string, yaw: number, dx: number, dz: number) {
  const turn = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), yaw);
  const moved = (pos: readonly number[]) => {
    const at = new Vector3(...(pos as [number, number, number])).applyQuaternion(turn);
    return [at.x + dx, at.y, at.z + dz] as [number, number, number];
  };
  for (const { id, pos, rot, tags } of [...store.entities()]) {
    if (tags?.includes(tag)) store.update(id, { pos: moved(pos), rot: turn.clone().multiply(new Quaternion(...rot)).toArray() as [number, number, number, number] });
  }
  return moved;
}

const near = (actual: readonly number[], expected: readonly number[]) => expected.forEach((v, i) => expect(actual[i]).toBeCloseTo(v, 1));

describe('the examples with rule sets', () => {
  const FRAME_MS = 1000 / 72;

  /** The room after an example, with a clock of its own and scripts run without their sandbox. */
  async function room(file: string, more: Partial<Parameters<typeof createRulesHost>[0]> = {}) {
    const store = makeStore();
    const said: string[] = [];
    let now = 0;
    const host: RulesHost = createRulesHost({
      store,
      drive: (id, pos, rot) => (store.setPose(id, pos, rot), true),
      players: () => null,
      say: (text) => said.push(text),
      createSandbox: createInlineSandbox,
      peerReady: () => false,
      now: () => now,
      ...more,
    });
    const name = names.find((n) => n.endsWith(file))!;
    for (const step of examples[name].steps) {
      carryOut(store, step);
      if (step.op === 'rules_load') await host.load(step.args);
    }
    const frames = async (count: number): Promise<void> => {
      for (let i = 0; i < count; i++) {
        host.update((now += FRAME_MS));
        await new Promise((r) => setTimeout(r, 0));
      }
    };
    await frames(1);
    return { store, host, said, frames };
  }

  it('07: counts goals but not a carried ball, puts it back, and starts again after five', async () => {
    const { store, host, said, frames } = await room('07-goal-rules.json');
    const board = () => store.get('hoop-score')!.label!.text;
    const score = async () => {
      store.update('hoop-ball', { pos: [1.6, 0.6, -1.4] });
      store.emit({ name: 'enter', id: 'hoop', other: 'hoop-ball' });
      await frames(1);
    };
    await score();
    expect(board()).toBe('1');
    expect(store.get('hoop-ball')!.pos).toEqual([0.45, 0.98, 1]);
    store.emit({ name: 'grab', id: 'hoop-ball', peer_id: 0 });
    await score();
    expect(board()).toBe('1');
    store.emit({ name: 'release', id: 'hoop-ball', peer_id: 0 });
    for (let i = 0; i < 3; i++) await score();
    expect(board()).toBe('4');
    expect(said).toEqual([]);
    await score();
    expect(board()).toBe('0');
    expect(said).toHaveLength(1);
    expect(host.list()[0]).toMatchObject({ state: 'running', vars: { score: 0, held: false }, log: [] });
    host.dispose();
  });

  it('07: a set the players moved takes the ball\'s place with it', async () => {
    const { store, frames } = await room('07-goal-rules.json');
    const moved = moveSet(store, 'g-hoop', Math.PI / 2, 1, 0);
    store.update('hoop-ball', { pos: [0, 0.5, 0] });
    store.emit({ name: 'enter', id: 'hoop', other: 'hoop-ball' });
    await frames(1);
    near(store.get('hoop-ball')!.pos, moved([0.45, 0.98, 1]));
  });

  it('09: a board the players moved and turned is played on where it is now', async () => {
    const { store, host, frames } = await room('09-oxo-puppets.json');
    await host.load({ ...examples[names.find((n) => n.endsWith('09-oxo-puppets.json'))!].steps.at(-1)!.args, vars: { x: 'player', o: 'player', turn: 'x', moves: 0, over: false } });
    await frames(2);
    const moved = moveSet(store, 'g-oxo', Math.PI / 2, 1, 0);
    store.update('oxo-x1', { pos: moved([-0.14, 0.95, 1.06]) });
    store.emit({ name: 'release', id: 'oxo-x1', peer_id: 0 });
    await frames(3);
    near(store.get('oxo-x1')!.pos, moved([-0.14, 0.93, 1.06]));
    // Somewhere off the board: it goes back to its square, on the moved board.
    store.update('oxo-x2', { pos: [0, 1, 0] });
    store.emit({ name: 'release', id: 'oxo-x2', peer_id: 0 });
    await frames(3);
    near(store.get('oxo-x2')!.pos, moved([-0.34, 0.93, 1.1]));
  });

  it('08: the planets go round, except one that is held', async () => {
    const { store, host, frames } = await room('08-orbit-script.json');
    const radius = (id: string) => Math.hypot(store.get(id)!.pos[0], store.get(id)!.pos[2] - 0.8);
    const angle = (id: string) => Math.atan2(store.get(id)!.pos[2] - 0.8, store.get(id)!.pos[0]);
    await frames(72);
    expect(radius('orbit-one')).toBeCloseTo(0.2, 3);
    expect(angle('orbit-one')).toBeGreaterThan(angle('orbit-three'));
    expect(angle('orbit-three')).toBeGreaterThan(0.5);
    store.emit({ name: 'grab', id: 'orbit-one', peer_id: 1 });
    await frames(4);
    const at = [...store.get('orbit-one')!.pos];
    const other = angle('orbit-two');
    await frames(20);
    expect(store.get('orbit-one')!.pos).toEqual(at);
    expect(angle('orbit-two')).not.toBe(other);
    expect(store.get('orbit-sun')!.label!.text).toBe('1 grabbed');
    store.emit({ name: 'release', id: 'orbit-one', peer_id: 1 });
    await frames(20);
    expect(store.get('orbit-one')!.pos).not.toEqual(at);
    expect(host.list()[0]).toMatchObject({ state: 'running', vars: { grabs: 1 }, log: [] });
    host.dispose();
  });

  it('09: a player and a puppet take turns, the puppet\'s agent is woken, and three in a row win', async () => {
    const woken: Array<[string, string, string]> = [];
    const { store, host, said, frames } = await room('09-oxo-puppets.json', { wake: (rules, puppet, text) => void woken.push([rules, puppet, text]) });
    const sign = () => store.get('oxo-sign')!.label!.text;
    const at = (col: number, row: number) => [(col - 1) * 0.14, 0.95, 1.2 + (row - 1) * 0.14] as [number, number, number];
    /** Somebody puts a piece somewhere and lets go. */
    const move = async (id: string, pos: [number, number, number], puppet?: string) => {
      store.update(id, { pos });
      store.emit({ name: 'release', id, peer_id: 0, ...(puppet ? { data: { puppet } } : {}) });
      await frames(3);
    };
    // The agent says which puppet plays O, as it would after puppet_list.
    await host.load({ ...examples[names.find((n) => n.endsWith('09-oxo-puppets.json'))!].steps.at(-1)!.args, vars: { x: 'player', o: 'p1', turn: 'x', moves: 0, over: false } });
    await frames(2);
    expect(sign()).toBe('X to move');
    expect(woken).toEqual([]);
    const home = [...store.get('oxo-o1')!.pos];
    // Not O's turn, and not the player's piece to move.
    await move('oxo-o1', at(1, 1), 'p1');
    expect(store.get('oxo-o1')!.pos).toEqual(home);
    expect(said.at(-1)).toMatch(/X's turn/);
    await move('oxo-x1', at(0, 0));
    expect(store.get('oxo-x1')!.pos).toEqual([-0.14, 0.93, 1.06]);
    expect(sign()).toBe('O to move: p1');
    expect(woken).toHaveLength(1);
    expect(woken[0].slice(0, 2)).toEqual(['oxo', 'p1']);
    expect(woken[0][2]).toMatch(/your turn as O[^]*X \. \.\n\. \. \.\n\. \. \.[^]*b2 \[0,0\.93,1\.2\][^]*"entity":"oxo-o1"/);
    expect(woken[0][2].length).toBeLessThan(700);
    // The player may not move for the puppet, nor onto a square that is taken, nor a piece that lies already.
    await move('oxo-o1', at(1, 1));
    expect(said.at(-1)).toMatch(/O is played by p1/);
    await move('oxo-o1', at(0, 0), 'p1');
    expect(said.at(-1)).toMatch(/free square/);
    await move('oxo-o1', at(1, 1), 'p1');
    await move('oxo-x1', at(2, 2));
    expect(store.get('oxo-x1')!.pos).toEqual([-0.14, 0.93, 1.06]);
    await move('oxo-x2', at(1, 0));
    await move('oxo-o2', at(2, 2), 'p1');
    await move('oxo-x3', at(2, 0));
    expect(sign()).toBe('X wins. Move a piece to play again');
    expect(woken).toHaveLength(2);
    expect(host.list()[0]).toMatchObject({ state: 'running', vars: { over: true, moves: 5 }, log: [] });
    // Any move after that sets the pieces up again.
    await move('oxo-o3', at(1, 2), 'p1');
    expect(store.get('oxo-o1')!.pos).toEqual(home);
    expect(sign()).toBe('X to move');
    host.dispose();
  });

  /** Runs a behavior with a puppet that perceives what the test says, and notes what the script has it do. */
  async function withBehavior(name: string, vars: Record<string, string | number | boolean>, sense: () => object) {
    const did: Array<[string, Record<string, unknown>]> = [];
    const store = makeStore();
    let now = 0;
    const host = createRulesHost({
      store,
      drive: () => true,
      players: () => null,
      say: () => undefined,
      createSandbox: createInlineSandbox,
      peerReady: () => false,
      now: () => now,
      puppet: (op, args) => (op === 'puppet_sense' ? Promise.resolve(sense()) : (did.push([op, args]), true)),
    });
    const { script, vars: defaults } = behavior(name);
    const loading = host.load({ name, script, vars: { ...defaults, ...vars } });
    const frames = async (count: number): Promise<void> => {
      for (let i = 0; i < count; i++) {
        host.update((now += FRAME_MS));
        await new Promise((r) => setTimeout(r, 0));
      }
    };
    return { store, host, did, frames, loading };
  }

  it('the behavior "follow" goes after a player, stops short of them and turns to them', async () => {
    let player = { player: 'mine', pos: [3, 1.6, 0], dist: 3, bearing: 0 };
    const { host, did, frames, loading } = await withBehavior('follow', { puppet: 'p1' }, () => ({ pos: [0, 1.4, 0], facing: [1, 0], things: [], players: [player], puppets: [] }));
    await loading;
    await frames(6);
    // 1.2 m short of the player, at its own height.
    expect(did.at(-1)).toMatchObject(['puppet_move', { id: 'p1', speed: 1.5 }]);
    expect((did.at(-1)![1].pos as number[]).map((n) => Math.round(n * 100) / 100)).toEqual([1.8, 1.4, 0]);
    did.length = 0;
    player = { player: 'mine', pos: [1.1, 1.6, 0.4], dist: 1.2, bearing: 40 };
    await frames(6);
    expect(did.every(([op]) => op === 'puppet_look')).toBe(true);
    expect(did.at(-1)).toEqual(['puppet_look', { id: 'p1', at: [1.1, 1.6, 0.4] }]);
    // Facing them, and near: it stands still.
    did.length = 0;
    player = { ...player, bearing: 3 };
    await frames(6);
    expect(did).toEqual([]);
    expect(host.list()[0]).toMatchObject({ state: 'running', log: [] });
    host.dispose();
    // Without a puppet it says what it needs.
    const none = await withBehavior('follow', {}, () => ({}));
    await expect(none.loading).rejects.toThrow(/vars\.puppet/);
    none.host.dispose();
  });

  it('the behavior "keeper" steps along its line to where a thing will pass, and counts what it catches', async () => {
    let things: object[] = [];
    // It faces +Z: its right is -X.
    const { store, host, did, frames, loading } = await withBehavior('keeper', { puppet: 'k', width: 1 }, () => ({ pos: [0, 1.4, 0.5], facing: [0, 1], things, players: [], puppets: [] }));
    await loading;
    expect(did).toEqual([['puppet_catch', { id: 'k', order: { tag: 'ball' } }]]);
    await frames(4);
    expect(did).toHaveLength(1);
    things = [{ id: 'ball', nearest: { at: [0.6, 1.2, 0.9], in_s: 0.4 } }];
    await frames(4);
    // To the side of where the ball will pass, not towards it.
    expect(did.at(-1)![0]).toBe('puppet_move');
    expect((did.at(-1)![1].pos as number[]).map((n) => Math.round(n * 100) / 100)).toEqual([0.6, 1.4, 0.5]);
    things = [{ id: 'ball', nearest: { at: [-4, 1.2, 0.5], in_s: 0.4 } }];
    await frames(4);
    // No further than it may go.
    expect((did.at(-1)![1].pos as number[]).map((n) => Math.round(n * 100) / 100)).toEqual([-1, 1.4, 0.5]);
    store.emit({ name: 'grab', id: 'ball', peer_id: 0, data: { puppet: 'k', caught: true } });
    store.emit({ name: 'grab', id: 'ball', peer_id: 0, data: { puppet: 'other', caught: true } });
    await frames(3);
    expect(host.list()[0]).toMatchObject({ state: 'running', vars: { saves: 1 }, log: [] });
    host.dispose();
  });

  it('are quoted readably in the guide', () => {
    for (const file of ['08-orbit-script.json', '09-oxo-puppets.json']) {
      const { script } = examples[names.find((n) => n.endsWith(file))!].steps.at(-1)!.args as { script: string };
      expect(guide).toContain(`\`\`\`js\n${script}\`\`\``);
    }
  });

  it('those in the description of the MCP tool load', async () => {
    const description = bridgeTools.room.find((t) => t.name === 'rules_load')?.description ?? '';
    const quoted = [...description.matchAll(/^\{"name":.*\}$/gm)].map(([line]) => JSON.parse(line) as Step['args']);
    expect(quoted).toHaveLength(4);
    const store = makeStore();
    for (const id of ['goal', 'score', 'ball', 'button', 'clock', 'lift', 'counter']) store.spawn({ id });
    const host = createRulesHost({
      store, drive: () => true, players: () => null, say: () => undefined, createSandbox: createInlineSandbox, peerReady: () => false,
    });
    for (const args of quoted) expect(await host.load(args)).toMatchObject({ name: args.name, state: 'running' });
    host.dispose();
  });
});
