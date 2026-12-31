import type { PhysicsBackend, PhysicsBackendFactory, PhysicsConfig } from '../types.ts';
import { createNoneBackend } from './noneBackend.ts';
import { createSimpleBackend } from './simpleBackend.ts';

const factories = new Map<string, PhysicsBackendFactory>();

/** Makes an engine available to `PhysicsConfig.engine`. Registering a name again replaces it. */
export function registerPhysicsBackend(engine: string, factory: PhysicsBackendFactory): void {
  factories.set(engine, factory);
}

/** Names of the engines this side can run, for `world_hello`. */
export function listPhysicsEngines(): string[] {
  return [...factories.keys()];
}

/** Rejects when the engine is unknown here or its code fails to load. */
export async function createPhysicsBackend(config: PhysicsConfig): Promise<PhysicsBackend> {
  const factory = factories.get(config.engine);
  if (!factory) throw new Error(`unknown physics engine "${config.engine}"`);
  return factory(config);
}

registerPhysicsBackend('none', async () => createNoneBackend());
registerPhysicsBackend('simple', async (config) => createSimpleBackend(config));
// Its adapter is loaded with the engine, so that neither is part of the page until a room asks for it.
registerPhysicsBackend('rapier', async (config) => (await import('./rapierBackend.ts')).createRapierBackend(config));
// On trial. Loaded in the same way.
registerPhysicsBackend('box3d', async (config) => (await import('./box3dBackend.ts')).createBox3dBackend(config));
