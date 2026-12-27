import { describe, expect, it } from 'vitest';
import guide from '../../../docs/AGENT-WORLD-GUIDE.md?raw';
import { hashAsset } from './assets/chunkCodec.ts';
import { inspectAsset } from './assets/inspect.ts';
import { assetRefs } from './assets/worldAssets.ts';
import rulesTools from '../../../tools/lobby-bridge/src/rulesTools.js?raw';
import { validateEntitySpec, validatePatch, validatePhysicsConfig } from './messages.ts';
import { listPhysicsEngines } from './physics/registry.ts';
import { createInlineSandbox } from './rules/fakeSandbox.testhelper.ts';
import { createRulesHost } from './rules/rulesHost.ts';
import { checkSetName, parseRules, parseVars } from './rules/tableRules.ts';
import { RULES_MAX_SOURCE_BYTES, type RulesHost } from './rules/types.ts';
import type { EntityPatch, EntitySpec, PhysicsConfig, WorldStore } from './types.ts';
import { createWorldStore } from './worldStore.ts';

// Only this test reads from tools/ and docs/; the page itself must not import from there.
interface Step {
  op: string;
  args: Record<string, unknown>;
  wait_s?: number;
}
const examples = import.meta.glob<{ title: string; steps: Step[] }>('../../../tools/lobby-bridge/examples/*.json', {
  eager: true,
  import: 'default',
});

/** The files `asset_put` steps name, as `data:` addresses. */
const files = import.meta.glob<string>('../../../tools/lobby-bridge/examples/assets/*.{glb,png,wav}', {
  eager: true,
  import: 'default',
  query: '?inline',
});
const fileBytes = (file: string): Uint8Array => {
  const url = files[`../../../tools/lobby-bridge/examples/${file}`];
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

describe('tools/lobby-bridge/examples', () => {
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

describe('the examples with rule sets', () => {
  const FRAME_MS = 1000 / 72;

  /** The room after an example, with a clock of its own and scripts run without their sandbox. */
  async function room(file: string) {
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

  it('are quoted readably in the guide', () => {
    const { script } = examples[names.find((n) => n.endsWith('08-orbit-script.json'))!].steps.at(-1)!.args as { script: string };
    expect(guide).toContain(`\`\`\`js\n${script}\`\`\``);
  });

  it('those in the description of the MCP tool load', async () => {
    // Read from its source, where a backslash stands twice.
    const quoted = [...rulesTools.matchAll(/^\{"name":.*\}$/gm)].map(([line]) => JSON.parse(line.replaceAll('\\\\', '\\')) as Step['args']);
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
