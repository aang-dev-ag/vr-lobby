/**
 * Registry connecting each audio subsystem's output node to the listener's active audio zones.
 * Kept tiny and free of DSP code so `index-*.js` only pays for effects when a room actually has a zone.
 */
export const AUDIO_BUS_CATEGORIES = ['voice', 'agents', 'screens', 'world'] as const;
export type AudioBusCategory = (typeof AUDIO_BUS_CATEGORIES)[number];

export type ZoneOutputResolver = (ctx: BaseAudioContext, category: AudioBusCategory) => AudioNode;

const resolvers = new WeakMap<BaseAudioContext, ZoneOutputResolver>();

/** Registers the zone bus resolver for `ctx`. Pass `null` to clear it on teardown. */
export function registerZoneOutputs(ctx: BaseAudioContext, resolver: ZoneOutputResolver | null): void {
  if (resolver) resolvers.set(ctx, resolver);
  else resolvers.delete(ctx);
}

/**
 * Returns the node that a source in `category` should connect to.
 * Unregistered contexts (including minimal fakes in unit tests) return `ctx.destination` directly.
 */
export function zoneOutput(ctx: BaseAudioContext, category: AudioBusCategory): AudioNode {
  const resolver = resolvers.get(ctx);
  return resolver ? resolver(ctx, category) : ctx.destination;
}
