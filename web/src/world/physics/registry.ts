import type { PhysicsBackend, PhysicsBackendFactory, PhysicsConfig } from '../types.ts';
import { createNoneBackend } from './noneBackend.ts';
import { createRapierBackend } from './rapierBackend.ts';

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
// Fetched when a room first uses it, like Rapier: the main bundle has no room for it. Only the world waits.
registerPhysicsBackend('simple', async (config) => {
  const { createSimpleBackend } = await import('./simpleBackend.ts').catch((err: unknown) => {
    console.warn('[vr-lobby] the simple physics engine could not be loaded:', err);
    throw err;
  });
  return createSimpleBackend(config);
});
registerPhysicsBackend('rapier', createRapierBackend);
