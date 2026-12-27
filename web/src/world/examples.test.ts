import { describe, expect, it } from 'vitest';
import guide from '../../../docs/AGENT-WORLD-GUIDE.md?raw';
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
