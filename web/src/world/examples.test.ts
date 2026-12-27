import { describe, expect, it } from 'vitest';
import guide from '../../../docs/AGENT-WORLD-GUIDE.md?raw';
import { hashAsset } from './assets/chunkCodec.ts';
import { inspectAsset } from './assets/inspect.ts';
import { assetRefs } from './assets/worldAssets.ts';
import { validateEntitySpec, validatePatch, validatePhysicsConfig } from './messages.ts';
import { listPhysicsEngines } from './physics/registry.ts';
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
